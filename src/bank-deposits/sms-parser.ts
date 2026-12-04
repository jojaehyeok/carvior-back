/**
 * 은행 입출금 알림 문자를 뜯는다.
 *
 * 농협(1588-2100) 실제 형식 — 2026-12-04 수신본 기준.
 * ⚠ 입금과 출금은 **줄 구조가 다르다.** 이름이 붙는 자리가 서로 반대다.
 *
 *   [출금]                          [입금]
 *   농협 출금4,000원                 농협 입금1원
 *   12/03 16:41                     12/04 10:40
 *   351-****-1061-83                351-****-1061-83 윤기정   ← 계좌 뒤에 이름
 *   메가엠지씨커 잔액3,706,445원       잔액3,635,706원
 *   ↑ 잔액 앞에 이름
 *
 * 그래서 이름은 두 자리를 다 본다 — 한쪽만 보면 입금에서 이름을 통째로 놓친다.
 *
 * ⚠ 이 파서는 줄 순서에 기대지 않는다. 은행이 양식을 조금 바꾸거나 통신사가
 *   줄바꿈을 먹어도 숫자·키워드만 찾으면 되게 짰다. 그래도 못 읽으면 UNPARSED로
 *   원문을 남기고 넘어간다 — 문자를 버리는 것보다 낫다.
 */

export type Direction = 'DEPOSIT' | 'WITHDRAWAL' | 'UNKNOWN';

export interface ParsedSms {
  direction: Direction;
  amount: number | null;
  depositorName: string | null;
  balanceAfter: number | null;
  accountMasked: string | null;
  occurredAt: Date | null;
}

const num = (s: string | undefined | null): number | null => {
  if (!s) return null;
  const n = Number(s.replace(/[,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/**
 * 문자에는 연도가 없다(12/03). 오늘 날짜를 기준으로 연도를 추정한다.
 * 12/31에 받은 1/1 문자처럼 해가 넘어가는 경우가 있어서, 추정한 날짜가
 * 미래로 3일 이상 튀면 작년으로 당긴다.
 */
function guessDate(month: number, day: number, hour: number, minute: number): Date | null {
  const now = new Date();
  // 서버 시간대와 무관하게 한국 시각으로 만든다 — 은행 문자는 항상 KST다.
  const make = (year: number) =>
    new Date(
      `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` +
      `T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+09:00`,
    );
  let d = make(now.getFullYear());
  if (Number.isNaN(d.getTime())) return null;
  const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
  if (d.getTime() - now.getTime() > THREE_DAYS) d = make(now.getFullYear() - 1);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseBankSms(raw: string): ParsedSms {
  const text = (raw ?? '').replace(/ /g, ' ');

  // ① 방향 + 금액 — "입금46,740원" 처럼 붙어 있기도 하고 띄어져 있기도 하다.
  let direction: Direction = 'UNKNOWN';
  let amount: number | null = null;
  const m = text.match(/(입금|출금)\s*([\d,]+)\s*원/);
  if (m) {
    direction = m[1] === '입금' ? 'DEPOSIT' : 'WITHDRAWAL';
    amount = num(m[2]);
  } else if (/입금/.test(text)) {
    direction = 'DEPOSIT';
  } else if (/출금/.test(text)) {
    direction = 'WITHDRAWAL';
  }

  // ② 잔액 — "잔액3,706,445원"
  const bal = text.match(/잔액\s*([\d,]+)\s*원/);
  const balanceAfter = bal ? num(bal[1]) : null;

  // ③ 마스킹 계좌번호 — "351-****-1061-83". 이름 찾기에 먼저 필요해서 앞에 둔다.
  const acc = text.match(/\d{2,4}-[\d*]{2,6}-[\d*]{2,6}(?:-[\d*]{1,4})?/);
  const accountMasked = acc ? acc[0] : null;

  // ④ 상대방 이름 — 입금·출금이 서로 다른 자리에 적는다(위 주석의 표 참고).
  //
  // ⚠ 알림(notification)으로 받으면 줄바꿈이 사라져 전체가 한 줄로 뭉쳐 온다.
  //    그러면 "잔액 앞"이 문자 전체가 돼버려서 날짜·금액까지 이름으로 딸려 들어간다.
  //    그래서 조각에 계좌번호가 섞여 있으면 그 뒤만 남기고, 숫자가 남아 있으면
  //    이름이 아니라고 본다 — 사람 이름·상호에는 숫자가 거의 없다.
  //    쓰레기 이름을 넣느니 null이 낫다(이름은 금액 매칭의 보조일 뿐이다).
  const NOISE = /^(농협|nh농협|알림|\[?web발신\]?)$/i;
  const cleanName = (v: string): string | null => {
    let t = (v ?? '').trim();
    if (accountMasked && t.includes(accountMasked)) {
      t = t.slice(t.indexOf(accountMasked) + accountMasked.length);
    }
    t = t.replace(/잔액.*$/, '').replace(/^[\s,·|]+|[\s,·|]+$/g, '');
    if (!t || t.length > 24) return null;
    if (/\d/.test(t)) return null;   // 날짜·금액이 섞여 들어왔다는 뜻
    if (NOISE.test(t)) return null;
    return t;
  };

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let depositorName: string | null = null;

  // (가) 출금형 — "메가엠지씨커 잔액3,706,445원" : 잔액 앞
  const balLine = lines.find(l => /잔액/.test(l));
  if (balLine) depositorName = cleanName(balLine.split('잔액')[0]);

  // (나) 입금형 — "351-****-1061-83 윤기정" : 계좌번호 뒤
  if (!depositorName && accountMasked) {
    const accLine = lines.find(l => l.includes(accountMasked));
    if (accLine) depositorName = cleanName(accLine);
  }

  // ⑤ 거래 시각 — "12/03 16:41"
  let occurredAt: Date | null = null;
  const dt = text.match(/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (dt) occurredAt = guessDate(+dt[1], +dt[2], +dt[3], +dt[4]);

  return { direction, amount, depositorName, balanceAfter, accountMasked, occurredAt };
}

/**
 * 입금자명 비교용 정규화.
 * 은행이 이름을 자르기 때문에 "같다"가 아니라 "한쪽이 다른 쪽으로 시작한다"로 본다.
 * 법인은 (주)·주식회사가 붙었다 말았다 해서 떼고 비교한다.
 */
export function normalizeName(s: string | null | undefined): string {
  return (s ?? '')
    .replace(/\(주\)|\（주\）|주식회사|㈜/g, '')
    .replace(/[\s.\-_]/g, '')
    .toLowerCase();
}

/** 은행이 자른 이름과 신청자명이 같은 사람으로 보이는가. */
export function namesLookSame(bankName: string | null, bookingName: string | null): boolean {
  const a = normalizeName(bankName);
  const b = normalizeName(bookingName);
  if (!a || !b) return false;
  // 짧은 쪽이 2글자 미만이면 우연히 겹칠 수 있어 판단하지 않는다.
  if (Math.min(a.length, b.length) < 2) return false;
  return a.startsWith(b) || b.startsWith(a);
}
