import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 예약 변경 이력.
 *
 * 전에는 배정·일정·상태가 바뀌어도 아무 기록이 없었다. "왜 이 평가사로 바뀌었지",
 * "일정을 누가 옮겼지"를 되짚을 방법이 없어서 결국 기억에 의존했다.
 *
 * 취소는 driver_cancel_logs 가 따로 쌓고 있다 — 사진·판정까지 붙는 다른 모양이라
 * 여기로 합치지 않는다. 여기는 "어떤 값이 무엇에서 무엇으로 바뀌었나"만 본다.
 *
 * ⚠ 이 표는 지우지 않는다. 이력이 지워지면 애초에 남긴 의미가 없다.
 */
@Entity('booking_change_logs')
export class BookingChangeLog {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: 'int' })
  bookingId: number;

  /** 바뀐 항목 — 'status' | 'assignedDriver' | 'preferredDateTime' | 'unconfirmed' 등 */
  @Column({ type: 'varchar', length: 40 })
  field: string;

  /*
    ⚠ 값은 문자열로 적는다.

    항목마다 자료형이 달라(상태는 글자, 배정은 id+이름, 일정은 시각) 한 칸에 담으려면
    글자가 제일 낫다. 되짚어 읽는 용도지 계산에 쓰지 않는다.
  */
  @Column({ type: 'varchar', length: 255, nullable: true })
  beforeValue: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  afterValue: string | null;

  /**
   * 누가 바꿨나 — 관리자 로그인 아이디, 평가사 id, 또는 'system'(자동배정 등).
   *
   * 지금 들어오는 요청에 로그인 정보가 늘 실려 오지는 않는다. 모르면 비워 두고,
   * 아는 경우부터 채운다 — 모르는 걸 'admin' 으로 적으면 그게 더 나쁜 기록이 된다.
   */
  @Column({ type: 'varchar', length: 80, nullable: true })
  actor: string | null;

  /** 바꾼 이유 — 일정 변경 사유처럼 같이 받은 게 있으면 적는다. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  reason: string | null;

  @CreateDateColumn()
  createdAt: Date;
}
