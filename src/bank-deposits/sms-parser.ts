/**
 * 은행 입출금 알림 문자를 뜯는다.
 *
 * 농협(1588-2100) 실제 형식 — 2026-12-03 수신본 기준:
 *
 *   [Web발신]
 *   농협 출금4,000원
 *   12/03 16:41
 *   351-****-1061-83
 *   메가엠지씨커 잔액3,706,445원
 *
 * 입금도 "출금"이 "입금"으로 바뀔 뿐 같은 모양이다.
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

  // ③ 상대방 이름 — 잔액 바로 앞에 붙는다. 줄 전체를 잡은 뒤 잔액 앞부분만 쓴다.
  //    "메가엠지씨커 잔액3,706,445원" → "메가엠지씨커"
  let depositorName: string | null = null;
  const nameLine = text.split(/\r?\n/).find(l => /잔액/.test(l));
  if (nameLine) {
    const head = nameLine.split('잔액')[0].trim();
    // 계좌번호나 금액만 남은 줄이면 이름으로 보지 않는다.
    depositorName = head && !/^[\d,*\-\s원]+$/.test(head) ? head : null;
  }

  // ④ 마스킹 계좌번호 — "351-****-1061-83"
  const acc = text.match(/\d{2,4}-[\d*]{2,6}-[\d*]{2,6}(?:-[\d*]{1,4})?/);
  const accountMasked = acc ? acc[0] : null;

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
