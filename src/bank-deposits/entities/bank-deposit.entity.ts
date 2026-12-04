import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 은행에서 온 입출금 알림 한 건. 문자 원문을 **무조건** 그대로 남긴다.
 *
 * 파싱이 틀렸거나 매칭을 못 해도 원문만 있으면 나중에 사람이 손으로 맞출 수 있다.
 * 반대로 원문을 안 남기면 "그때 그 입금이 뭐였지"를 영영 복구할 수 없다.
 *
 * 지금은 문자 중계(MacroDroid)로 들어오지만, 나중에 오픈뱅킹 API나 가상계좌로
 * 바꿔도 이 표는 그대로 쓴다 — 들어오는 입구만 바뀐다.
 */
@Entity('bank_deposits')
export class BankDeposit {
  @PrimaryGeneratedColumn()
  id: number;

  /** 문자 원문. 파싱 실패해도 이건 반드시 남는다. */
  @Column({ type: 'text' })
  raw: string;

  /** DEPOSIT(입금) · WITHDRAWAL(출금) · UNKNOWN — 출금은 기록만 하고 매칭하지 않는다. */
  @Column({ type: 'varchar', length: 20, default: 'UNKNOWN' })
  direction: string;

  @Column({ type: 'int', nullable: true })
  amount: number | null;

  /**
   * 입금자명. 은행 문자는 6~7글자에서 자른다("메가엠지씨커" ← 메가엠지씨커피).
   * 그래서 이 값만으로 사람을 특정하면 안 되고, 금액 매칭의 보조로만 쓴다.
   */
  @Column({ type: 'varchar', nullable: true })
  depositorName: string | null;

  @Column({ type: 'int', nullable: true })
  balanceAfter: number | null;

  /** 문자에 찍힌 마스킹 계좌번호 — 여러 계좌를 쓰게 될 때 구분용. */
  @Column({ type: 'varchar', nullable: true })
  accountMasked: string | null;

  /** 문자에 찍힌 거래 시각(연도가 없어서 추정해 넣는다). 파싱 실패 시 null. */
  @Column({ type: 'timestamp', nullable: true })
  occurredAt: Date | null;

  @CreateDateColumn()
  receivedAt: Date;

  /**
   * AUTO_CONFIRMED — 자동으로 입금확인 처리하고 배정까지 돌렸다
   * SIMULATED     — 모의 모드라 "이 건이었을 것"만 기록했다(실제로는 아무것도 안 했다)
   * AMBIGUOUS     — 후보가 여러 건이라 사람이 골라야 한다
   * NO_MATCH      — 맞는 신청 건이 없다(중복 문자·무관한 입금·이미 확인된 건)
   * WITHDRAWAL    — 출금이라 매칭 대상이 아니다
   * UNPARSED      — 문자 형식을 못 읽었다. 원문을 보고 파서를 고쳐야 한다
   * MANUAL        — 사람이 손으로 특정 건에 붙였다
   */
  @Index()
  @Column({ type: 'varchar', length: 20, default: 'NO_MATCH' })
  matchStatus: string;

  @Column({ type: 'int', nullable: true })
  matchedBookingId: number | null;

  /** 왜 그렇게 판단했는지 — 모의 단계에서 정확도를 눈으로 보는 근거가 된다. */
  @Column({ type: 'text', nullable: true })
  matchNote: string | null;
}
