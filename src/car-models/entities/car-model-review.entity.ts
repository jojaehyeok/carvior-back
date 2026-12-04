import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 차종 후기 — "이 차 타보니 어땠나".
 *
 * ⚠ reviews(평가사 평가), trade_reviews(직거래 상대 평가)와 완전히 다른 것이다.
 *   그 둘은 "사람"을 평가하고, 이건 "차"를 평가한다. 섞지 말 것.
 *
 * 로그인한 사람은 누구나 쓸 수 있다(2026-12-04 유저 결정). 그래서:
 *   · 검차 고객이 쓴 후기는 verifiedBookingId가 박혀 "검차 인증" 배지가 붙는다.
 *   · 누구나 쓸 수 있다는 건 광고·비방도 들어온다는 뜻이라 신고·숨김이 필수다.
 *     status='hidden'이면 목록·집계 어디에도 안 나온다(삭제는 하지 않는다 — 분쟁 대비).
 *   · 한 사람이 한 차종에 한 번만 쓴다(아래 unique 인덱스). 도배를 막는 가장 싼 방법이다.
 */
@Entity('car_model_reviews')
@Index(['modelSlug', 'status', 'id'])
@Index(['modelSlug', 'userId'], { unique: true })
export class CarModelReview {
  @PrimaryGeneratedColumn()
  id: number;

  // car-model-catalog.ts의 slug. 예: 'hyundai-grandeur'
  @Column({ type: 'varchar', length: 60 })
  modelSlug: string;

  @Column()
  userId: number;

  // 표시용 이름은 저장 시점에 마스킹해서 넣는다("조재혁" → "조○○").
  // 원본 이름은 users 테이블에 있으니 여기 또 둘 이유가 없다.
  @Column({ type: 'varchar', length: 40, nullable: true })
  displayName: string | null;

  @Column({ type: 'tinyint' })
  rating: number; // 1~5

  // 좋았던 점 / 아쉬웠던 점을 따로 받는다. 한 칸에 몰아 받으면 대부분 칭찬만 쓰고,
  // 정작 차를 고를 때 필요한 단점이 안 모인다.
  @Column({ type: 'varchar', length: 1000, nullable: true })
  goodText: string | null;

  @Column({ type: 'varchar', length: 1000, nullable: true })
  badText: string | null;

  // 아래 셋은 선택 입력 — 후기의 무게를 판단하는 맥락이다.
  // "3개월 탄 사람"과 "5년 탄 사람"의 '연비 좋아요'는 값이 다르다.
  @Column({ type: 'int', nullable: true })
  carYear: number | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  trim: string | null;

  @Column({ type: 'int', nullable: true })
  ownedMonths: number | null;

  // 이 사람이 카비어 검차를 받은 건이면 그 bookingId. 배지 표시용이자 신뢰의 근거다.
  @Column({ type: 'int', nullable: true })
  verifiedBookingId: number | null;

  // visible | hidden — hidden은 운영이 내린 것. 행은 남긴다(분쟁 시 근거가 된다).
  @Column({ type: 'varchar', length: 16, default: 'visible' })
  status: 'visible' | 'hidden';

  @Column({ type: 'int', default: 0 })
  reportCount: number;

  @Column({ type: 'int', default: 0 })
  helpfulCount: number;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
