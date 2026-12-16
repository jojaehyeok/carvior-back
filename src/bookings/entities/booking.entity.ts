import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';

@Entity('bookings')
export class Booking {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ default: 'PENDING' })
  status: string;

  // --- 진단사 배정 관련 컬럼 추가 ---
  @Column({ type: 'varchar', nullable: true })
  assignedDriverId: string | null;

  @Column({ type: 'varchar', nullable: true })
  assignedDriverName: string | null;

  // 이 건에 대해 발주사에게 "더" 받을 금액(VAT포함, 원) — 주차비·톨비 같은 실비 재청구용.
  //
  // companyBillingAmount(단가 덮어쓰기)와는 다르다. 그쪽은 77,000을 통째로 다른 금액으로
  // 바꾸는 칸이라, 4,500원을 더 받으려면 사람이 77,000+4,500을 계산해서 적어야 했다.
  // 이 칸은 그냥 더한다 — 적은 금액이 그 건 청구액에 붙는다.
  // (VAT는 단가와 똑같이 총액에서 역산된다 — 4,500을 적으면 발주사는 4,500원을 더 낸다.)
  @Column({ type: 'int', nullable: true })
  companyExtraCharge: number | null;

  // 무엇에 대한 추가 청구인지 — 발주사가 "이 돈 뭐냐"고 물을 때 답할 근거다.
  @Column({ type: 'varchar', nullable: true })
  companyExtraChargeMemo: string | null;

  // 접수는 받았지만 방문 일정이 확정되지 않은 건.
  //
  // 담당 지역 평가사가 없거나 희망 날짜가 다 찼을 때, 접수를 막고 돌려보내면 손님은
  // 그 자리에서 나간다. 그렇다고 상담(buyer_requests)으로 빼면 발주사 계정에서는
  // 상담 목록 자체가 안 보여서(대시보드 메뉴가 슈퍼관리자 전용) 영영 묻힌다 —
  // 그래서 예약으로 받아 두고 "미확정"으로 표시한다(2026-11-26 유저 지시).
  // status는 PENDING 그대로다. 여기에 새 status를 만들면 상태를 보는 모든 화면이 깨진다.
  @Column({ default: false })
  unconfirmed: boolean;

  // 왜 미확정인지 — "담당 평가사 없는 지역" / "희망 날짜 배정 불가" 등. 화면에 그대로 띄운다.
  @Column({ type: 'varchar', nullable: true })
  unconfirmedReason: string | null;

  // 접수 후 1시간이 지나도록 배정이 안 붙어 신청자(딜러)에게 "지연 중" 문자를 보낸 시각.
  // 값이 있으면 다시 보내지 않는다 — 한 건에 대해 평생 한 번만 나간다.
  // (nullable 컬럼에 type을 안 적으면 TypeORM이 Date|null을 못 읽고 서버가 안 뜬다)
  @Column({ type: 'timestamp', nullable: true })
  unassignedAlertSentAt: Date | null;

  // 에이전트 진단평가사가 이 건을 다른 진단사에게 "지정 배정"했을 때 그 에이전트의 driver.id.
  // null이면 자동배정/일반 수동배정/본인 확정 — 에이전트가 배정한 건만 그 에이전트가
  // assignedDriverId와 무관하게 리포트를 대신 수정할 수 있게 하는 데 사용
  @Column({ type: 'varchar', nullable: true })
  assignedByAgentId: string | null;

  // 일반 평가사가 담당 건에 대해 "라운딩"(진단/에이전트 등급에게 인계) 요청한 상태.
  // 요청 중엔 진단/에이전트 등급 진단사들의 예약 요청 탭에도 노출되고, 수락되면
  // assignedDriverId가 수락한 사람으로 바뀌면서 false로 초기화됨
  @Column({ default: false })
  roundingRequested: boolean;

  @Column({ type: 'timestamp', nullable: true })
  roundingRequestedAt: Date | null;

  // 진단평가사가 현장에서 직접 남기는 메모(특이사항 등) — 앱 더보기 메뉴에서 조회/수정
  @Column({ type: 'text', nullable: true })
  driverMemo: string | null;

  // 관리자가 "긴급·당일배정"으로 수동 브로드캐스트한 건 — 스케줄/활동중 여부와 무관하게
  // 전체 진단사에게 알림이 가고, 앱 예약 요청 탭에 강조 표시됨
  @Column({ default: false })
  isUrgent: boolean;

  // 자동배정 알고리즘이 어떤 후보들을 비교해서 왜 이 진단사를 골랐는지 기록 —
  // 수동 배정 건은 null(대시보드 UI에서 "수동 배정"으로 표시), SUPER_ADMIN 전용 확인용
  @Column({ type: 'simple-json', nullable: true })
  autoAssignLog: Record<string, unknown> | null;

  // 접수 시점에 1회 계산해서 저장하는 거리 진단 정보(대시보드 표시 전용, 배정 로직에는 영향 없음).
  // nearestDriverKm: 승인된 진단사 중 좌표가 있는 가장 가까운 사람까지의 편도 거리(km).
  // remoteTier: 'semi_remote'(편도 25km↑)/'remote'(편도 50km↑) — 관리자가 발주사와 가격협상할지 판단하는 용도.
  // urgentCandidate: 방문예정일이 접수 당일이고, 지역 맞는 진단사는 있는데 그중 활동중인 사람이 없어
  //   자동배정도 일반 브로드캐스트(활동중 대상)도 사실상 아무에게도 안 갔을 가능성이 있는 건 — 관리자가
  //   수동으로 "긴급·당일배정" 브로드캐스트를 눌러야 할 후보임을 알려주는 표시일 뿐, 자동 발송은 하지 않음.
  @Column({ type: 'float', nullable: true })
  nearestDriverKm: number | null;

  @Column({ type: 'varchar', nullable: true })
  remoteTier: 'semi_remote' | 'remote' | null;

  @Column({ default: false })
  urgentCandidate: boolean;

  // 접수 시 지오코딩한 방문지 좌표 — 묶음 진단 판정(반경 비교)에 쓴다. 주소 문자열은
  // "달미로10" / "달미로 10" / "달미로10 지하1층"처럼 제각각이라 문자열로는 같은 장소를
  // 못 알아본다. 지오코딩이 실패하면 null로 남고, 그때는 정규화한 주소 문자열로 비교한다.
  @Column({ type: 'double', nullable: true })
  lat: number | null;

  @Column({ type: 'double', nullable: true })
  lng: number | null;

  // 묶음 진단 — 같은 발주사가 같은 날 같은 장소(반경 500m)에 여러 대를 접수한 건들의 공통 키.
  // 한 평가사가 한 번 이동해서 다 보므로, 오지/긴급 할증은 묶음 대표건(가장 작은 id) 하나에만
  // 붙이고 나머지는 기본 단가로 계산한다(발주사 청구·평가사 추가금 양쪽 동일).
  // 발주사를 넘나들며 묶으면 한쪽만 할인받는 셈이 되어, 같은 source 안에서만 묶는다.
  @Column({ type: 'varchar', nullable: true })
  bundleKey: string | null;

  // 관리자가 대시보드에서 묶음을 해제한 건. 접수 담당자가 실수로 같은 장소에 두 번
  // 신청하는 등 "같은 장소지만 묶으면 안 되는" 경우가 있어서 둔다.
  // 이 표시가 없으면 나중에 같은 장소로 새 접수가 들어올 때 다시 묶여버려서
  // 관리자가 해제한 판단이 조용히 뒤집힌다.
  @Column({ default: false })
  bundleExcluded: boolean;
  // ------------------------------

  // /inspection(검차 신청 결제) 계좌이체 건 전용 — 카드/간편결제는 토스 결제 성공 콜백 이후에만
  // 예약이 생성되니 입금이 이미 확인된 것이지만, 계좌이체는 버튼만 누르면 예약이 생성돼서
  // 실제 입금 여부를 알 수 없다. paymentMethod가 'BANK_TRANSFER'인 건은 depositConfirmed가
  // true가 되기 전까지 자동배정/브로드캐스트를 보류한다(관리자가 입금 확인 후 수동으로 트리거).
  @Column({ type: 'varchar', nullable: true })
  paymentMethod: string | null;

  @Column({ default: true })
  depositConfirmed: boolean;

  // 실제로 입금해달라고 안내한 금액. amount(정가)에 건마다 다른 끝 2자리를 붙인 값이다.
  // 예: 정가 140,000원 → 140,017원.
  //
  // 왜 이렇게 하나:
  //   은행 입금 문자는 입금자명을 6~7글자에서 자른다("메가엠지씨커" ← 메가엠지씨커피).
  //   법인이 입금하면 이름으로 사람을 특정할 수 없고, 같은 금액 두 건이 동시에 떠 있으면
  //   금액으로도 못 가린다. 끝자리를 건별로 다르게 하면 이름을 아예 안 보고도 유일해진다.
  //
  // ⚠ 정가(amount)는 건드리지 않는다. 정산·통계·세금계산서는 계속 amount를 본다.
  //   손님에게 보여주는 입금액과 입금 매칭만 이 값을 쓴다.
  @Column({ type: 'int', nullable: true })
  depositAmount: number | null;

  // 신청 시 선택한 차량 구분 — 요금이 구분마다 다르다.
  // 구매동행(/inspection)은 DOMESTIC·IMPORTED만 쓴다(CAR_TYPE_PRICING과 짝).
  // 딜러 출장검차(/dealer-inspection)는 화물 두 종을 더 쓴다(CAR_PRICING과 짝).
  // 값을 늘릴 땐 varchar라 마이그레이션은 필요 없지만 이 타입을 같이 넓혀야 한다 —
  // 안 넓히면 실제 DB에 든 값이 타입에 없어서 분기 코드가 조용히 틀린다.
  @Column({ type: 'varchar', nullable: true })
  carOrigin: 'DOMESTIC' | 'IMPORTED' | 'CARGO_SMALL' | 'CARGO_3_5T' | null;

  // 실제 결제(또는 계좌이체 신청) 금액 — VAT 포함, 프로모션 할인 적용된 최종 금액(원)
  @Column({ type: 'int', nullable: true })
  amount: number | null;

  @Column()
  carNumber: string;

  // 차량명(모델명) — 접수 시점엔 모르는 경우가 많아, 평가사가 현장에서 진단 시작할 때
  // 차량번호/차주성함과 같은 자리에서 채워넣을 수 있게 함
  @Column({ type: 'varchar', nullable: true })
  carModel: string | null;

  // 진단사가 "상세정보"(제원/시세, EnCarAPI)에서 고른 세부 등급 — 한번 고르면 이 예약에
  // 고정 저장되어 다음에 다시 열어도 재검색 없이 그대로 뜬다. 진단사가 직접 취소(재선택)해야
  // 바뀐다. 관리자 대시보드에서도 어떤 등급으로 잡았는지 확인 가능.
  @Column({ type: 'varchar', nullable: true })
  carSpecManufacturer: string | null;

  @Column({ type: 'varchar', nullable: true })
  carSpecModel: string | null;

  @Column({ type: 'varchar', nullable: true })
  carSpecBadge: string | null;

  // 상세정보 그래프에서 계산된 시세 추정치 — 앱에서 등급 선택/손상체크 시점에 계산해서 저장.
  // 관리자 대시보드(매입 판단용, SUPER_ADMIN 전용)에서 재계산 없이 그대로 보여주는 데 씀.
  @Column({ type: 'int', nullable: true })
  estPriceLow: number | null;

  @Column({ type: 'int', nullable: true })
  estPriceHigh: number | null;

  // 사고감가 반영 추정치 — 손상 체크가 없으면 null(감가 없음이 아니라 "계산 안 됨"과 구분 안 함,
  // 데모 단계라 우선 이 정도로 둠).
  @Column({ type: 'int', nullable: true })
  estPriceDepLow: number | null;

  @Column({ type: 'int', nullable: true })
  estPriceDepHigh: number | null;

  @Column({ type: 'float', nullable: true })
  estPriceDepPct: number | null;

  @Column({ nullable: true })
  carOwner: string;

  @Column({ nullable: true })
  dealerName: string;

  // 구매동행(/inspection) 신청 시 딜러를 통해 거래 중인 매물이면 딜러 연락처만 알고
  // 차량번호/소유주는 모르는 경우가 많아서 별도로 받는다
  @Column({ nullable: true })
  dealerContact: string;

  // 구매동행 신청 시 당근마켓 등 중고거래 매물 링크 — 차량번호를 몰라도 이 링크로
  // 어떤 차량인지 담당 평가사가 확인할 수 있게 한다
  @Column({ type: 'text', nullable: true })
  listingUrl: string;

  // 위 매물 링크에서 긁어온 참고자료(성능점검기록부·엔카진단) — 평가사가 검차 가기 전에
  // 보는 용도. 접수 시점에 한 번 받아서 그대로 저장한다.
  //
  // ⚠ 저장해두는 이유: 매물은 팔리면 내려간다. 검차 가는 날엔 링크가 죽어 있는 경우가 많아서
  // 그때 다시 부르면 아무것도 안 나온다.
  // ⚠ 이건 남이 적어둔 기록이지 우리 진단 결과가 아니다 — 리포트에 그대로 옮기면 안 된다.
  @Column({ type: 'json', nullable: true })
  listingData: any | null;

  @Column()
  contact: string;

  @Column()
  address: string;

  @Column({ nullable: true })
  detailAddress: string;

  @Column()
  preferredDateTime: string;

  @Column({ nullable: true })
  desiredPrice: string;

  @Column({ default: false })
  privacyAgreed: boolean;

  @Column({ type: 'text', nullable: true })
  additionalMemo: string;

  @Column({ default: 'SNS_PROMOTION' })
  source: string;

  // 상품 구분 — source(접수 경로)와 별개로 "어떤 서비스로 판 건인지"를 나타낸다.
  // 리포트 알림톡 수신자가 이 값으로 갈린다:
  //   PURCHASE_ESCORT(구매동행)  → 고객(차주)에게 발송 — 기존 동작
  //   REMOTE_INSPECTION(비대면검차) → 딜러에게만 발송, 고객에게는 안 나감
  // null인 기존 건은 전부 예전 동작(source 기준)을 그대로 따른다.
  @Column({ type: 'varchar', nullable: true })
  requestType: 'PURCHASE_ESCORT' | 'REMOTE_INSPECTION' | null;

  // --- 오더 기록 필드 ---
  @Column({ nullable: true })
  contractWriter: string; // 계약서 작성자

  @Column({ default: false })
  vehicleTransferred: boolean; // 차량 이전 여부

  @Column({ default: false })
  contractConfirmed: boolean; // 계약 상태 확인 여부(계약완료 확인/미확인)

  @Column({ type: 'int', nullable: true })
  purchasePrice: number | null; // 매입가 (만원) — contractDeposit + contractBalance 합계로 자동 계산됨

  @Column({ type: 'int', nullable: true })
  contractDeposit: number | null; // 계약금 (만원)

  @Column({ type: 'int', nullable: true })
  contractBalance: number | null; // 잔금 (만원)

  // 매입가 처리 완료 여부 — 값이 새로 적히면(바뀌면) false(미완료)로 초기화되고,
  // 관리자가 목록에서 "미완료" 태그를 클릭하면 true(완료)로 토글됨
  @Column({ default: true })
  purchasePriceSeen: boolean;

  // purchasePriceSeen과 동일한 용도, 계약금(contractDeposit) 확인 전용 — 매입가 옆에
  // 별도 열로 노출해서 계약금만 따로 확인 처리할 수 있게 한다.
  @Column({ default: true })
  contractDepositSeen: boolean;

  @Column({ default: false })
  isOldDealerPurchase: boolean; // (구) 구전 매입 여부 — oldDealerFee(금액 입력)로 대체, 컬럼은 하위호환용으로 유지

  @Column({ type: 'int', nullable: true })
  oldDealerFee: number | null; // 구전 금액 (만원) — 예/아니오 대신 실제 지급액을 기록

  // purchasePriceSeen과 동일한 용도, 구전 금액용
  @Column({ default: true })
  oldDealerFeeSeen: boolean;

  // 진단사 정산 관련 — 슈퍼관리자만 입력(대시보드 booking-list.tsx). 앱 정산내역(settlement-history)에서
  // 기본 진단비(등급별)에 더하거나 뺄 때 사용한다.
  // 오지/준오지/긴급건 등에 대한 추가 수당(원) — 준오지 +1만원/오지 +2만원/긴급 +1만원을
  // 대시보드에서 기본값으로 제안하되, 최종 금액은 관리자가 직접 입력해 저장한다.
  @Column({ type: 'int', nullable: true })
  remoteBonus: number | null;

  // 기타 비용/인센티브(원) — 유류비, 톨비, 고생한 건에 대한 성과급 등 케이스별로
  // 관리자가 자유롭게 지급하는 금액. 무엇에 대한 금액인지 알 수 있게 메모를 같이 남긴다.
  @Column({ type: 'int', nullable: true })
  extraFee: number | null;

  @Column({ type: 'varchar', nullable: true })
  extraFeeMemo: string | null;

  // 안심케어 클레임이 확정되어 해당 건 정산에서 차감할 금액(원)
  @Column({ type: 'int', nullable: true })
  claimDeduction: number | null;

  // 발주사 청구액(원, VAT포함) — 기본/준오지/긴급은 고정 단가(77,000/97,000)로 자동
  // 계산되지만, 오지(117,000~127,000원 협의) · 수입차/특수차(별도 협의) 등 단가표에
  // 고정값이 없는 예외 건은 관리자가 여기에 직접 입력한 값이 자동계산 대신 사용된다
  // (대시보드 발주사 정산서 엑셀 다운로드 — settlement.tsx 참고).
  @Column({ type: 'int', nullable: true })
  companyBillingAmount: number | null;

  // 에이전트 관리수당(원) — 에이전트가 다른 평가사에게 지정 배정(assignedByAgentId)한 건에
  // 배정/관리 책임에 대한 대가로 붙는 금액. 실제 진단비(baseFee)와 달리 이 값은 배정한
  // 에이전트 본인의 정산에 "관리수당" 항목으로 잡히고, 실제 진단한 평가사 정산과는 무관하다.
  // 대시보드에서 배정 대상 평가사 등급 기준 기본값(일반 +1만원/진단평가사 +5천원)을 제안하되
  // 최종 금액은 관리자가 직접 입력한다. 라운딩 이관 등 등급으로 자동 판단이 안 되는 경우는
  // 관리자가 직접 금액(예: 6천원)과 메모를 입력.
  @Column({ type: 'int', nullable: true })
  agentBonus: number | null;

  @Column({ type: 'varchar', nullable: true })
  agentBonusMemo: string | null;

  // 계약팀이 오더 진행 중 직접 확인·기록하는 고객(차주) 연락처 — 접수 시 받는
  // contact는 신청자(딜러/고객) 번호라 실제 차주 번호와 다를 수 있어 별도 필드로 관리
  @Column({ type: 'varchar', nullable: true })
  customerContact: string | null;
  // ----------------------

  // 진단사가 "확정문자"(방문 일정/준비사항 안내)를 고객 또는 딜러 중 한쪽에라도 보낸 시각.
  // 진단 시작 게이트(앱에서 이 값이 있어야 "진단 시작" 버튼 활성화)로 사용 — 어느 쪽으로
  // 보냈는지는 confirmMessageSentTo로 구분(둘 다 만족시키면 됨, 굳이 둘 다 보낼 필요는 없음).
  @Column({ type: 'timestamp', nullable: true })
  confirmMessageSentAt: Date | null;

  @Column({ type: 'varchar', nullable: true })
  confirmMessageSentTo: 'customer' | 'dealer' | null;

  // 명의이전 완료 후 발주사(대시보드)가 직접 업로드하는 "이전된 자동차등록증" 사진 —
  // 진단사가 방문 당시 찍는 등록증 사진(기존 리포트 사진)과는 별개로 보관한다.
  @Column({ type: 'varchar', nullable: true })
  transferredRegistrationUrl: string | null;

  // 딜러/고객 각각 등록증 SMS를 보냈는지 — 대상별로 건당 1회만 전송 가능하도록 개별 추적
  @Column({ type: 'timestamp', nullable: true })
  registrationSentToDealerAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  registrationSentToCustomerAt: Date | null;

  // 계약서 미작성 건 가격 재안내 문자를 보낸 시각 — 등록증 전송과 같이 대상별 1회만 보낸다
  @Column({ type: 'timestamp', nullable: true })
  priceFollowupSentToDealerAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  priceFollowupSentToCustomerAt: Date | null;

  @Column({ type: 'text', nullable: true })
  adminMemo: string;

  // 진단사 취소로 재대기 전환된 시각 (null이면 일반 PENDING)
  @Column({ type: 'timestamp', nullable: true })
  cancelledByDriverAt: Date | null;

  // 배정된 진단사가 앱에서 이 건의 상세화면을 처음 연 시각 — 자동배정은 앱 푸시를
  // 놓칠 수 있어서, 관리자가 대시보드에서 "평가사가 실제로 확인했는지"를 볼 수 있게
  // 최초 1회만 기록한다(재조회해도 갱신 안 함, 재배정되면 markSeen()에서 null로 초기화).
  @Column({ type: 'timestamp', nullable: true })
  driverSeenAt: Date | null;

  // 현재 배정 건이 언제/어떤 경로로 배정됐는지 — assign() 호출 시마다 갱신됨.
  // 수동배정(manual)은 관리자가 진단사에게 이미 직접 안내했다고 보고, driverSeenAt과
  // 무관하게 assignedAt을 "확인" 시각으로 대시보드에 표시한다(대시보드 booking-list.tsx 참고).
  @Column({ type: 'timestamp', nullable: true })
  assignedAt: Date | null;

  // 'self' = 진단사 본인이 앱 "예약 요청" 탭에서 미배정 건을 직접 잡은 셀프클레임 —
  // 자동배정 로드밸런싱 배정건수 집계에서는 제외한다(countFor 참고)
  @Column({ type: 'varchar', nullable: true })
  assignSource: 'auto' | 'manual' | 'agent' | 'self' | null;

  // 리뷰 요청 SMS 중복 발송 방지용 — 한 건당 1회만 보낼 수 있게 최초 발송 시각을 기록
  @Column({ type: 'timestamp', nullable: true })
  reviewRequestedAt: Date | null;

  // 고객이 예약번호+연락처로 직접 취소한 건인지 여부(관리자 취소와 구분용)
  @Column({ default: false })
  cancelledBySelf: boolean;

  // 셀프취소 시점에 환불 규정에 따라 계산된 환불 예정 금액(원) — 실제 환불은 관리자가
  // 토스/계좌이체로 수동 처리하며, 이 값은 그 처리를 위한 참고값일 뿐 자동 환불은 하지 않음.
  @Column({ type: 'int', nullable: true })
  refundAmount: number | null;

  // 검차 신청은 대부분 "남의 차를 사려고" 신청하는 경우라, 구매자 본인이 마이페이지에서
  // 셀프로 표시하는 구매완료 여부 — StoreItem의 판매완료 셀프토글과 같은 패턴.
  // 검증 수단이 없어서 100% 신뢰 가능한 값은 아니고, 어디까지나 자기 신고임.
  @Column({ default: false })
  buyerPurchaseCompleted: boolean;

  // 완전히 구매해서 본인 상사(딜러)에서 따로 팔 예정이라 카비어 스마트옥션에 낼 의사가 없는
  // 건 — 마이페이지 목록에서 완전히 숨김. buyerPurchaseCompleted와 별개(구매완료는 했지만
  // 카비어에는 안 낼 거라는 뜻).
  @Column({ default: false })
  buyerHidden: boolean;

  // 이전 등록증 사진을 처음 올린 시각 — 올려놓고 전송을 깜빡하는 일이 잦아서,
  // 24시간이 지나도 딜러에게 안 갔으면 자동으로 보내는 기준점으로 쓴다.
  @Column({ type: 'timestamp', nullable: true })
  registrationUploadedAt: Date | null;

  // 탁송 가능 여부 — 진단 현장에서 평가사가 직접 표시한다. 진단은 끝났는데 배터리가 방전돼
  // 있거나 시동이 안 걸려서 탁송 기사가 헛걸음하는 일을 줄이려는 값이라, 리포트가 아니라
  // 예약(배차가 보는 쪽)에 둔다. null은 "평가사가 아직 표시 안 함"이고 "탁송 가능"이 아니다.
  @Column({ type: 'varchar', nullable: true })
  transportStatus: 'AVAILABLE' | 'CONDITIONAL' | 'UNAVAILABLE' | null;

  // 조건부 가능일 때 고른 사유들(배터리 방전/경고등 점등/시동 불량/브레이크 이상)
  @Column({ type: 'simple-array', nullable: true })
  transportReasons: string[] | null;

  // 위 목록에 없는 사유를 직접 적은 것
  @Column({ type: 'varchar', nullable: true })
  transportNote: string | null;

  @Column({ type: 'timestamp', nullable: true })
  transportCheckedAt: Date | null;

  /*
    조합임원 신청 여부.

    선착순 무료 자리를 세는 근거다. 이 표시가 없으면 "몇 자리 남았는지"를 알 수 없어
    화면에 멈춘 숫자를 띄우게 되는데, 그건 거짓말이 된다.

    ⚠ 신청자가 스스로 체크하는 값이라 증빙이 아니다. 실제 조합임원인지는 사람이
      확인한다 — 여기서 막지 않는 이유는, 막으려면 조합원 명부가 필요한데 없기 때문이다.
  */
  @Column({ type: 'boolean', default: false })
  unionMember: boolean;

  /*
    무료 검차를 쓰신 상사의 사업자등록번호(숫자만).

    무료는 "상사별 1건 · 전체 5개 상사"라 상사를 가릴 값이 필요하다. 이 값은
    **접수 폼에서 받지 않는다** — 손으로 치면 아무 번호나 적고 상사별 1건을
    우회할 수 있어서 검증이 안 된다. 로그인한 계정의 **승인된 소속**에서 읽는다
    (users.shopStatus='approved' 인 shopBizNumber). 사무장이 확인한 값이다.

    ⚠ type 을 꼭 적는다. nullable 컬럼에 string|null 만 쓰면 서버가 안 뜬다.
  */
  @Column({ type: 'varchar', length: 20, nullable: true })
  unionBizNumber: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}