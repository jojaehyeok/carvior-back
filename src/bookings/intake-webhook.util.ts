/**
 * 신규 접수 알림을 사내 메신저(웹훅)로 쏜다.
 *
 * 왜 필요한가
 * -----------
 * 지금 접수 알림은 두 가지뿐이다.
 *   1) 슈퍼관리자 브라우저 웹푸시 — 브라우저를 닫아두면 서비스워커도 안 살아 있어서 안 온다.
 *   2) 알림톡 01022856017 — 번호 한 사람에게만 간다. 건당 돈이 들어서 미등록 발주사 건은 뺀다.
 * 둘 다 "팀 전체가 같은 걸 본다"를 못 한다. 웹훅은 공짜고, 채팅방 하나에 전부 쌓인다.
 *
 * 메일플러그에 대하여 (2026-12-04 확인)
 * -------------------------------------
 * 메일플러그 그룹웨어의 "환경설정 > 외부 연동 > Webhook"은 **나가는 방향**이다.
 * (메일·일정·결재에 새 정보가 오면 잔디/슬랙 같은 외부 서비스로 알림을 쏴주는 기능)
 * 우리 서버가 메일플러그로 POST를 보내 메신저에 띄우는 **인커밍 웹훅은 공식 문서에 없다.**
 * 그래서 이 함수는 특정 서비스에 묶지 않았다 — URL만 주면 어디로든 간다.
 *   · 잔디·슬랙·디스코드·구글챗: 지금 바로 된다.
 *   · 메일플러그: 고객센터(1544-9140)에서 인커밍 웹훅 주소를 받으면 그 URL을 넣으면 된다.
 *
 * 페이로드를 겹쳐 담는 이유
 * -------------------------
 * 서비스마다 본문 필드 이름이 다르다(슬랙 text / 디스코드 content / 잔디 body).
 * 받는 쪽은 모르는 필드를 무시하므로, 세 이름에 같은 문자열을 넣어 한 번에 보낸다.
 * 이렇게 해야 URL만 바꿔 끼워도 포맷을 다시 짤 필요가 없다.
 *
 * ⚠ 이 웹훅 URL은 비밀이다. URL을 아는 사람은 누구나 그 채팅방에 글을 쓸 수 있고,
 *   본문에는 고객 연락처가 들어간다. 반드시 .env에만 두고 코드·깃에 넣지 않는다.
 */

export interface IntakeWebhookInput {
  id: number | string;
  carNumber: string;
  carModel?: string | null;
  contact?: string | null;
  address?: string | null;
  preferredDateTime?: string | null;
  source?: string | null;
  amount?: number | null;
  assignedDriverName?: string | null;
  /** 미등록 발주사 코드로 들어온 건 — 담당자가 직접 확인해야 한다 */
  restricted?: boolean;
  /** 일정이 안 잡힌 채로 받은 건 */
  unconfirmed?: boolean;
  dashboardUrl?: string;
}

function line(label: string, value?: string | null): string | null {
  const v = (value ?? '').toString().trim();
  return v ? `${label}: ${v}` : null;
}

export function buildIntakeMessage(b: IntakeWebhookInput): string {
  // 맨 윗줄이 푸시 미리보기에 뜬다 — 여기서 "봐야 하는 건"인지 바로 갈리게 한다.
  const head = b.restricted
    ? '⚠️ 신규 접수 (미등록 발주사 — 확인 필요)'
    : b.unconfirmed
      ? '🕒 신규 접수 (일정 미확정)'
      : '🚗 신규 검차 접수';

  const car = [b.carModel, b.carNumber && b.carNumber !== '미정' ? `(${b.carNumber})` : null]
    .filter(Boolean)
    .join(' ');

  return [
    head,
    line('차량', car || b.carNumber),
    line('희망일시', b.preferredDateTime),
    line('장소', b.address),
    line('연락처', b.contact),
    line('접수처', b.source),
    b.amount ? `금액: ${b.amount.toLocaleString()}원` : null,
    line('배정', b.assignedDriverName) ?? '배정: 미배정',
    b.dashboardUrl ?? null,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * 절대 throw 하지 않는다. 알림이 실패했다고 접수가 실패하면 본말이 전도된다.
 * 호출부에서 await 해도 되고 안 해도 되지만, 타임아웃이 있으니 await 해도 5초를 넘기지 않는다.
 */
/**
 * 메신저로 한 덩어리 글을 보낸다. 접수 알림과 입금 알림이 같은 채팅방을 쓴다.
 * 절대 throw 하지 않는다 — 알림이 실패했다고 본 작업이 실패하면 본말이 전도된다.
 *
 * @param label 로그에만 쓰는 짧은 꼬리표(무엇을 보내려다 실패했는지 알기 위해)
 */
/**
 * 받는 쪽이 아는 모양으로 담는다.
 *
 * 메신저마다 본문 필드 이름이 다르다(슬랙 text / 디스코드 content / 잔디 body).
 * 모르는 메신저에는 세 이름에 같은 본문을 담아 한 번에 보내면 대개 통하지만,
 * 슬랙·디스코드처럼 페이로드를 검사하는 곳은 모르는 필드 때문에 거절할 수 있다.
 * 주소를 보고 아는 곳이면 그곳 형식만 보낸다 — 추측으로 거절당하는 일이 없게.
 */
function buildPayload(
  url: string,
  text: string,
  event: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { /* 주소가 이상하면 아래 기본형으로 */ }

  // 슬랙 Incoming Webhook — text만 받는다.
  if (host.endsWith('hooks.slack.com')) return { text };
  // 디스코드 — content만 받는다.
  if (host.endsWith('discord.com') || host.endsWith('discordapp.com')) return { content: text };

  // 그 밖(잔디·구글챗·우리 수신기 등)은 겹쳐 담는다. 모르는 필드는 무시된다.
  return {
    text,          // 구글챗
    content: text, // 디스코드 호환 주소
    body: text,    // 잔디
    // 메신저가 아니라 우리 쪽 수신기를 붙일 때를 위해 구조화 데이터도 같이 보낸다.
    event,
    ...(extra ?? {}),
  };
}

export async function postWebhookText(
  text: string,
  event: string,
  extra?: Record<string, unknown>,
  label = '',
): Promise<void> {
  const url = (process.env.INTAKE_WEBHOOK_URL ?? '').trim();

  if (!url) {
    // URL이 없으면 조용히 넘어가지 않고 로그를 남긴다 — 설정을 깜빡한 건지
    // 일부러 꺼둔 건지 로그만 보고 알 수 있어야 한다.
    console.log(`[웹훅·미설정] INTAKE_WEBHOOK_URL 없음\n${text}`);
    return;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(url, text, event, extra)),
      // 메신저가 느려도 본 작업의 응답이 같이 늦어지면 안 된다.
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.error(`❌ [웹훅 실패${label ? ' ' + label : ''}] HTTP ${res.status} ${detail.slice(0, 200)}`);
      return;
    }
    console.log(`✅ [웹훅] 전송${label ? ' ' + label : ''}`);
  } catch (e) {
    console.error(`❌ [웹훅 실패${label ? ' ' + label : ''}]`, e instanceof Error ? e.message : e);
  }
}

export async function sendIntakeWebhook(b: IntakeWebhookInput): Promise<void> {
  await postWebhookText(
    buildIntakeMessage(b),
    'booking.created',
    {
      booking: {
        id: b.id,
        carNumber: b.carNumber,
        carModel: b.carModel ?? null,
        contact: b.contact ?? null,
        address: b.address ?? null,
        preferredDateTime: b.preferredDateTime ?? null,
        source: b.source ?? null,
        amount: b.amount ?? null,
        assignedDriverName: b.assignedDriverName ?? null,
        restricted: !!b.restricted,
        unconfirmed: !!b.unconfirmed,
      },
    },
    `접수 ${b.carNumber}`,
  );
}
