/**
 * 신규 접수를 **그 발주사의 카비어 비즈 화면**에 바로 띄운다.
 *
 * 왜 따로 만들었나
 * ----------------
 * 접수 알림은 지금까지 전부 "카비어 쪽 사람"을 향했다 — 운영 채팅방 웹훅,
 * 슈퍼관리자 웹푸시, 담당자 알림톡. 정작 차를 맡긴 상사는 자기 건이 들어갔는지
 * 보려면 비즈 검차 목록을 새로고침하는 수밖에 없었다.
 *
 * biz 에 소켓이 이미 깔려 있고 상사별 방(t<id>:all)도 나뉘어 있어서, 접수 한 줄만
 * 넘겨 주면 저쪽이 알아서 그 상사에게만 띄운다.
 *
 * 왜 BizService 를 안 쓰나
 * ------------------------
 * BizService 는 닿지 못하면 BadGatewayException 을 던진다 — 상사 개설처럼 사람이
 * 기다리고 있는 자리에 맞춘 설계다. 여기는 **접수를 처리하는 도중**이라, biz 가
 * 꺼져 있다고 접수가 실패하면 안 된다. 그래서 조용히 삼키는 길을 따로 둔다.
 * (sendIntakeWebhook 과 같은 성격이라 같은 폴더에 같은 모양으로 둔다.)
 *
 * ⚠ 열쇠(BIZ_INTERNAL_KEY)는 .env 에만 둔다. 이 열쇠를 아는 쪽은 아무 상사 화면에나
 *   가짜 접수를 띄울 수 있다 — 브라우저로 내려보내면 안 된다.
 */

export interface BizIntakeInput {
  id: number | string;
  /** 발주사 코드 — biz 의 Tenant.code 와 같은 값이다. 이걸로 어느 상사인지 가른다. */
  source?: string | null;
  carNumber?: string | null;
  carModel?: string | null;
  preferredDateTime?: string | null;
  address?: string | null;
  unconfirmed?: boolean;
}

/** 접수를 붙잡아 두면 안 되는 자리다 — 저쪽이 느리면 그냥 포기한다. */
const TIMEOUT_MS = 2500;

export async function notifyBizIntake(b: BizIntakeInput): Promise<void> {
  const key = (process.env.BIZ_INTERNAL_KEY ?? '').trim();
  if (!key) return; // 안 깔린 환경(로컬·스테이징)에서 매번 경고를 찍을 이유가 없다.

  /*
    발주사 코드가 없으면 부르지도 않는다.

    biz 쪽에서도 막지만, 여기서 거르면 비즈를 안 쓰는 B2C 접수(carvior.store 홈에서
    들어오는 건)마다 쓸데없이 한 번씩 왕복하지 않는다. 그쪽이 건수로는 더 많다.
  */
  const source = (b.source ?? '').trim();
  if (!source) return;

  const base = (process.env.BIZ_BASE_URL || 'https://biz.carvior.store').replace(/\/+$/, '');

  try {
    const res = await fetch(`${base}/api/internal/intake`, {
      method: 'POST',
      headers: { 'x-internal-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: typeof b.id === 'number' ? b.id : Number(b.id) || undefined,
        source,
        carNumber: b.carNumber ?? '',
        carModel: b.carModel ?? '',
        preferredDateTime: b.preferredDateTime ?? '',
        address: b.address ?? '',
        unconfirmed: !!b.unconfirmed,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`[비즈 알림] ${source} 상사에 띄우지 못했습니다 (HTTP ${res.status}).`);
    }
  } catch (e) {
    // 접수는 이미 저장됐다. 알림이 못 간 것은 다음 새로고침에 목록으로 보이므로 여기서 끝낸다.
    console.warn(`[비즈 알림] ${source} 상사에 닿지 못했습니다 — ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 이미 접수된 건이 바뀌었다 — 그 상사에게만 알린다.
 *
 * 평가사가 차주와 시간을 조율하거나, 담당이 바뀌거나, 취소되는 일이 접수 뒤에 생긴다.
 * 상사 입장에서는 이게 접수 자체보다 더 봐야 하는 소식이다 — 맡겨 둔 차가 언제
 * 가는지가 바뀌는 것이라, 모르고 있으면 차주에게 다른 시간을 말하게 된다.
 *
 * 무엇이 바뀌었는지까지 적어 보낸다. "변경되었습니다" 한 줄만 가면 목록을 열어
 * 전후를 외워 두지 않은 채로 비교해야 한다 — 그러느니 안 보는 게 낫다.
 *
 * 바뀐 게 없으면 보내지 않는다. 대시보드는 메모 한 줄만 고쳐도 저장을 부르는데,
 * 그때마다 상사 화면에 알림이 뜨면 금세 아무도 안 본다.
 */
export async function notifyBizChange(
  before: BizChangeSnapshot | null,
  after: BizChangeSnapshot,
): Promise<void> {
  if (!before) return;

  const changed: string[] = [];
  if (norm(before.preferredDateTime) !== norm(after.preferredDateTime)) changed.push('일정');
  if (norm(before.assignedDriverName) !== norm(after.assignedDriverName)) changed.push('담당 평가사');
  if (norm(before.status) !== norm(after.status)) changed.push('진행 상태');
  if (norm(before.address) !== norm(after.address)) changed.push('방문 장소');
  if (changed.length === 0) return;

  const key = (process.env.BIZ_INTERNAL_KEY ?? '').trim();
  if (!key) return;
  const source = (after.source ?? '').trim();
  if (!source) return;

  const base = (process.env.BIZ_BASE_URL || 'https://biz.carvior.store').replace(/\/+$/, '');

  try {
    const res = await fetch(`${base}/api/internal/intake/change`, {
      method: 'POST',
      headers: { 'x-internal-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: typeof after.id === 'number' ? after.id : Number(after.id) || undefined,
        source,
        carNumber: after.carNumber ?? '',
        carModel: after.carModel ?? '',
        changed,
        preferredDateTime: after.preferredDateTime ?? '',
        driverName: after.assignedDriverName ?? '',
        status: after.status ?? '',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`[비즈 알림] ${source} 상사에 변경을 띄우지 못했습니다 (HTTP ${res.status}).`);
    }
  } catch (e) {
    console.warn(`[비즈 알림] ${source} 상사에 닿지 못했습니다 — ${e instanceof Error ? e.message : String(e)}`);
  }
}

export interface BizChangeSnapshot {
  id: number | string;
  source?: string | null;
  carNumber?: string | null;
  carModel?: string | null;
  preferredDateTime?: string | null;
  assignedDriverName?: string | null;
  status?: string | null;
  address?: string | null;
}

/** null·undefined·빈칸을 한 가지로 본다 — 안 그러면 null→'' 이 '바뀐 것'이 된다. */
function norm(v: unknown): string {
  return (v ?? '').toString().trim();
}
