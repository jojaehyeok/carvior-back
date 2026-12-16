import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ unique: true, nullable: true })
  email: string;

  @Column({ nullable: true, select: false })
  password: string;

  @Column({ nullable: true })
  name: string;

  @Column({ nullable: true })
  phone: string;

  @Column({ nullable: true })
  provider: string; // 'local' | 'kakao' | 'naver'

  @Column({ nullable: true })
  providerId: string;

  @Column({ type: 'varchar', nullable: true })
  profileImage: string | null;

  // 본인 것으로 인증한 추가 휴대폰 번호들.
  //
  // 검차 예약(bookings)에는 userId가 없고 접수할 때 적은 번호(contact)만 있어서,
  // 마이페이지는 번호로 내 신청을 찾는다. 가입 번호와 다른 번호로 접수한 건을 보려면
  // 그 번호가 본인 것임을 문자 인증으로 확인한 뒤 여기 쌓는다.
  // ⚠ 가입 번호(phone)는 건드리지 않는다 — 로그인·알림이 전부 그걸 기준으로 돈다.
  @Column({ type: 'json', nullable: true })
  altPhones: string[] | null;

  @Column({ default: 'user' })
  role: string; // 'user' | 'dealer' | 'admin'

  // role='admin'인 경우: null이면 SUPER_ADMIN(전체 조회), 값이 있으면 COMPANY_ADMIN
  // (chavata-dashboard 로그인 시 그 발주사 소속 의뢰만 보임 — booking.source와 매칭)
  @Column({ type: 'varchar', nullable: true })
  company: string | null;

  // 발주사 관리자 계정 전용 — 대시보드 로그인 시 사이드바 로고를 자사 로고로 대체(화이트라벨)
  @Column({ type: 'varchar', nullable: true })
  logoUrl: string | null;

  // 발주사 관리자 계정 전용 — datrade처럼 수출용 차량만 다루는 발주사인지 표시.
  // true면 그 발주사(company) source로 들어오는 예약은 진단사 앱에 "수출건"으로 표시되고,
  // 진단 화면에 수출용 영상 촬영 슬롯이 노출된다.
  @Column({ default: false })
  isExportOnly: boolean;

  // 발주사 관리자 계정 전용 — 같은 회사(company) 소속 관리자가 여러 명일 때, 매입가/구전
  // 확인·미확인 토글을 이 계정만 할 수 있게 제한한다(예: 사무장 전담). false면 조회만 가능.
  @Column({ default: false })
  canConfirmBilling: boolean;

  // 매입팀 전용 계정 — 대시보드 진단 목록에서 매입 판단에 필요한 컬럼만 남기고 나머지를 숨긴다.
  // (배정/계약서/등록증 같은 운영 컬럼은 매입팀 업무와 무관해서 화면만 복잡해짐)
  @Column({ default: false })
  isPurchaseTeam: boolean;

  // 딜러 전용 서류
  @Column({ nullable: true })
  dealerLicenseUrl: string; // 자동차 매매종사원증

  @Column({ nullable: true })
  businessRegUrl: string; // 사업자등록증

  @Column({ nullable: true })
  businessNumber: string; // 사업자번호

  @Column({ nullable: true })
  companyName: string; // 상호명

  @Column({ default: 'none' })
  dealerStatus: string; // 'none' | 'pending' | 'approved' | 'rejected'

  /*
    ──────────────── 소속 상사 ────────────────

    "이 사람이 이 상사 사람이다"를 **누가 확인했는지** 남기는 자리다.

    전에는 이런 상태가 아예 없었다. 그래서 상호나 사업자번호가 같으면 같은 상사로
    보고 매물을 열어 줬는데, 그러면 남의 상사 번호를 계정에 적은 사람에게도 열린다 —
    확인한 사람이 아무도 없기 때문이다. 값이 같은 것과 그 상사 사람인 것은 다르다.

    사무장이 승인한다. 딜러는 상사에 소속된 경우가 많고 사무장은 사무실에 상주하니,
    누가 우리 상사 사람인지는 사무장이 가장 잘 안다. 사무장 자격 자체는 카비어
    운영자가 사업자등록증을 보고 한 번 승인한다(officeStatus) — 안 그러면 아무나
    사무장으로 가입해서 남의 사업자번호의 주인이 된다.
  */

  /**
   * 상사를 여는 신청(대표님) 상태.
   *
   * **대표님이 상사를 열고, 직원은 그 상사에 들어온다** — 카비어 비즈와 같은 뼈대다.
   * 'approved' 인 대표님의 shopBizNumber 가 **그 상사의 주인**이고, 주인이 있어야
   * 그 번호로 들어온 소속 신청을 승인할 사람이 생긴다.
   *
   * 사무장은 이 칸을 쓰지 않는다. 직원으로 들어온 뒤 대표님이 shopRole 을 올려 준다 —
   * 사무장이 스스로 상사를 열 수 있게 두면 대표님 모르게 상사가 하나 더 생긴다.
   */
  @Column({ type: 'varchar', default: 'none' })
  shopOpenStatus: string; // 'none' | 'pending' | 'approved' | 'rejected'

  /**
   * 상사 안에서의 자리.
   *
   * 'owner'(대표)·'manager'(사무장)만 소속 신청을 승인할 수 있다. 비즈가 대표·사무장·
   * 본부장에게 장부를 여는 것과 같은 결이다(auth/office-manager.ts 의 LEDGER_POSITIONS).
   *
   * 사무장을 두는 이유 — 대표님이 늘 화면을 보고 계시지는 않는다. 사무실에 상주하는
   * 분이 승인해야 신청이 하루씩 묵지 않는다.
   */
  @Column({ type: 'varchar', default: 'none' })
  shopRole: string; // 'none' | 'owner' | 'manager'

  /** 소속 상사 승인 상태. 'approved' 전에는 같은 상사 자료가 아무것도 안 열린다. */
  @Column({ type: 'varchar', default: 'none' })
  shopStatus: string; // 'none' | 'pending' | 'approved' | 'rejected'

  /**
   * 소속 상사를 가리는 사업자등록번호(숫자만, 하이픈 없이).
   *
   * ⚠ businessNumber 와 **따로 둔다.** 그쪽은 딜러 신청 때 받은 세금계산서용 값이고
   *   이미 다른 데서 쓰이고 있다. 한 칸을 둘로 쓰면 둘 중 하나를 고치는 날 다른 쪽이
   *   조용히 틀어진다 — 소속은 돈이 걸린 자리라 그 조용함이 제일 위험하다.
   */
  @Column({ type: 'varchar', length: 20, nullable: true })
  shopBizNumber: string | null;

  /** 소속을 승인한 사람(사무장 또는 카비어 운영자)의 회원번호. */
  @Column({ type: 'int', nullable: true })
  shopApprovedBy: number | null;

  @Column({ type: 'timestamp', nullable: true })
  shopApprovedAt: Date | null;

  // 광고성 정보 수신 동의 — 정보통신망법상 별도 opt-in, 가입 시 기본 미동의
  @Column({ default: false })
  marketingConsent: boolean;

  // 딜바타(딜러 앱) 푸쉬 알림용 — drivers.pushToken과 동일 패턴(Expo/FCM 토큰 그대로 저장)
  @Column({ type: 'varchar', nullable: true })
  pushToken: string | null;

  // 관리자 대시보드(웹 브라우저) 푸시용 FCM 토큰. 위 pushToken(앱)과는 발송 규격이 달라서
  // (앱은 android 채널/소리, 웹은 webpush 아이콘/클릭 링크) 컬럼을 분리한다.
  // 브라우저·기기마다 토큰이 달라서 마지막에 권한을 허용한 곳 하나만 유지된다 —
  // 여러 기기에서 동시에 받아야 하면 별도 테이블로 빼야 한다.
  @Column({ type: 'varchar', length: 512, nullable: true })
  webPushToken: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
