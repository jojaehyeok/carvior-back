/* eslint-disable @typescript-eslint/no-unused-vars */
import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Like, MoreThanOrEqual, Not, Repository } from 'typeorm';
import { Booking } from './entities/booking.entity';
import { BookingChangeLog } from './entities/booking-change-log.entity';
import { SolapiService } from '../solapi/solapi.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CarSpecService } from '../car-spec/car-spec.service';
import { Driver } from '../drivers/entities/driver.entity';
import { DriverCancelLog } from '../driver-cancel-logs/driver-cancel-log.entity';
import { Inspection } from '../inspection/entities/inspection.entity';
import { User } from '../users/entities/user.entity';
import { SmsBillingLog } from '../sms-billing-logs/sms-billing-log.entity';
import { DriverAssignmentPenalty } from '../driver-assignment-penalties/driver-assignment-penalty.entity';
import { ReviewsService } from '../reviews/reviews.service';
import { distanceKm, geocodeAddress, isDriverActiveNow, isLocationFresh, regionMatchDrivers } from './auto-assign.util';
import { sendIntakeWebhook } from './intake-webhook.util';
import { notifyBizChange, notifyBizIntake } from './biz-intake-notify.util';

// cavior 내에서 source 값을 고정 문자열로 보내는 B2C 신청 경로들 — 이 값들은
// 발주사 코드가 아니라서 관리자 등록 여부 체크 대상에서 제외한다.
// 판매자 노쇼 증빙 판정 기준.
// 노쇼는 보통 "기다리다가" 확정되므로 촬영이 예약시각보다 한참 뒤일 수 있다 — 예약 직전
// 15분부터 이후 90분까지를 정상으로 본다. 거리는 GPS 오차(건물 안·지하에서 수백 m)를
// 감안해 넉넉히 5km.
const NOSHOW_PROOF_MIN_MINUTES = -15;
const NOSHOW_PROOF_MAX_MINUTES = 90;
const NOSHOW_PROOF_MAX_KM = 5;

// 매입확정 알림을 클릭했을 때 열 대시보드 주소
const DASHBOARD_BASE_URL = 'https://carvior.store/admin';

const KNOWN_B2C_SOURCES = new Set([
  'SNS_PROMOTION',
  'EXPORT_SCRAP_QUOTE',
  'EVALUATOR_RECRUIT',
  'CARVIOR_INSPECTION',
  'INSPECTION',
  'SIMPLE_FORM',
  'PRIVATE_DEAL_FORM',
  // 딜바타(딜러 앱) "제휴검차" 탭 — 딜러 본인이 개인적으로 사려는 차량을 검차 신청
  'DEALER_PARTNER_INSPECTION',
]);

// 배정·예약변경 알림톡을 "신청자 본인"에게 먼저 보내야 하는 출처.
//
// contact 컬럼은 신청자 번호라 출처마다 주인이 다르다 — 발주사 접수면 딜러가 신청자지만,
// 고객 직접신청(구매동행)에서는 고객 본인이다. 반면 customerContact는 계약팀이 오더를
// 진행하면서 채워 넣는 "차주" 번호라, 구매동행 건에서는 차를 파는 쪽 번호가 들어간다.
// 그래서 직접신청 계열까지 customerContact를 우선하면 신청한 고객이 아니라 판매자에게
// "진단사가 배정되었습니다"가 날아간다(실제 발생: booking #134 — 신청 01059342588인데
// customerContact 01088975992로 발송됨). 이 출처들만 신청자(contact)를 먼저 쓴다.
const APPLICANT_FIRST_SOURCES = new Set([
  ...KNOWN_B2C_SOURCES,
  // 상담 접수(buyer_requests)에서 전환된 건 — 신청자가 곧 구매 고객
  'KARROT_FORM',
  'META',
  'YOUTUBE',
]);

// 묶음 진단 — 같은 발주사가 같은 날 같은 장소에 여러 대를 접수한 건들을 하나로 묶어
// 한 평가사가 한 번 이동해서 다 보게 한다. 500m는 같은 전시장/주차장 안에서 지오코딩
// 결과가 건물 출입구 기준으로 조금씩 흔들리는 걸 흡수하는 값이다(너무 넓히면 옆 상사
// 차까지 묶여버린다).
const BUNDLE_RADIUS_KM = 0.5;

// 계약서 미작성 건 가격 재안내 문자(발주사별 원문). 발주사 대표가 확정한 문구를 서버에
// 고정해 둔다 — 화면에서 문구를 받으면 대표 명의 문자를 누구나 고쳐 보낼 수 있게 된다.
// 대시보드 booking-list.tsx의 미리보기 문구와 같아야 한다(실제 발송은 이쪽 문구).
const PRICE_FOLLOWUP_MESSAGES: Record<string, { subject: string; text: string }> = {
  'anyone-motors': {
    subject: '애니원모터스 안내',
    text: `안녕하세요, 고객님. 애니원모터스 대표 유진욱입니다. (010-7370-9569)

지난번 검차 진행했던 차량 관련해서 편하게 의견 여쭙고자 연락드렸습니다.

혹시 제가 제시해 드린 금액이 기대에 못 미치셨거나 조금 아쉬우셨을까요?

검차량이 많다 보니 사고 이력이나 누유, 예상 수리비 산정 과정에서 시각 차이가 있었을 수 있습니다. 말씀해 주시는 부분은 꼼꼼히 다시 검토해 보고, 가격적인 부분도 조금이라도 더 올려서 차주님 기준에 최대한 맞춰보겠습니다.

부담 갖지 마시고 편하게 의견 남겨주시면 감사하겠습니다.`,
  },
};

// 솔라피 SMS의 90byte 제한은 EUC-KR 기준이라 한글 한 글자가 2byte다.
// Buffer.byteLength(utf-8)는 한글을 3byte로 세서 실제보다 1.5배 크게 나온다 —
// 그 값으로 자르면 충분히 들어가는 문장도 초과로 판정된다.
function euckrBytes(text: string): number {
  let n = 0;
  for (const ch of text) n += ch.charCodeAt(0) > 127 ? 2 : 1;
  return n;
}

// 묶음 하나를 1건으로 세는 집계용 헬퍼. 묶이지 않은 건은 각자 1건이다.
function countBundles(rows: { id: number; bundleKey?: string | null }[]): number {
  return new Set(rows.map(r => r.bundleKey || `single-${r.id}`)).size;
}

// 자동배정은 "지금 이 순간 활성 상태인 진단사"만 보고 판단하는 즉시배정 로직이라,
// 방문일이 접수 시점보다 한참 뒤인 예약건에 적용하면 실제 방문일의 스케줄과 무관하게
// 배정되거나 반대로 충분히 가능한 진단사가 제외될 수 있다 — 이 기간을 넘는 예약은
// 자동배정·전체 브로드캐스트를 건너뛰고 관리자가 대시보드에서 직접 배정하게 둔다.
const AUTO_ASSIGN_DAYS_THRESHOLD = 7;

// 배정 관련 알림(자동/수동/에이전트 배정)은 NotificationsService.sendPush의 기본음
// ("배정되었습니다")을 그대로 씀. 미배정 신규요청 브로드캐스트만 예외로 다른 채널/음을 씀
// (ChavatarApp app/(tabs)/index.tsx의 채널 정의와 매칭).
const PUSH_CHANNEL_NEW_REQUEST = { channelId: 'cavior-new-request', sound: 'carvior_new_request' };

// 관리자가 이미 배정된 건의 정보(고객번호/관리자메모 등)를 나중에 수정했을 때, 담당
// 진단사에게 "확인해주세요" 알림을 보내는 전용 채널 — 배정 알림과는 성격이 달라서
// (급한 신규건 알림이 아니라 참고용 정보 갱신) 차분한 별도음으로 구분한다.
const PUSH_CHANNEL_BOOKING_UPDATED = { channelId: 'cavior-booking-updated', sound: 'carvior_booking_updated' };

@Injectable()
export class BookingsService {
  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    @InjectRepository(Driver)
    private readonly driverRepository: Repository<Driver>,
    @InjectRepository(DriverCancelLog)
    private readonly cancelLogRepository: Repository<DriverCancelLog>,
    @InjectRepository(BookingChangeLog)
    private readonly changeLogRepository: Repository<BookingChangeLog>,
    @InjectRepository(Inspection)
    private readonly inspectionRepository: Repository<Inspection>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(SmsBillingLog)
    private readonly smsBillingLogRepository: Repository<SmsBillingLog>,
    @InjectRepository(DriverAssignmentPenalty)
    private readonly assignmentPenaltyRepository: Repository<DriverAssignmentPenalty>,
    private readonly solapiService: SolapiService,
    private readonly notificationsService: NotificationsService,
    private readonly reviewsService: ReviewsService,
    private readonly carSpecService: CarSpecService,
  ) {}

  async checkOngoingBooking(carNumber: string): Promise<boolean> {
    const cleanCarNumber = carNumber.replace(/\s/g, '');
    // 간편신청에서 차량번호를 모를 때 "미정"으로 자동 접수되는데, 이건 실제 차량번호가
    // 아니라서 여러 건이 같은 값을 가져도 중복이 아니다 — 중복체크 자체를 건너뛴다.
    if (cleanCarNumber === '미정') return false;
    const existing = await this.bookingRepository.findOne({
      where: {
        carNumber: cleanCarNumber,
        status: Not(In(['COMPLETED', 'CANCELLED'])),
      },
    });
    return !!existing;
  }

  // B2B 간편신청(/marketing/simple-request/[company])은 URL의 company 값을 그대로 source로
  // 받아서 QR·링크로 공개 배포되므로, 등록된 발주사 관리자 계정이 없는 임의 코드로도 접수 자체는
  // 막지 않되(관리자가 신규 발주사인지 스팸인지 육안 확인 가능해야 함) 진단사 자동배정·전체 브로드캐스트는
  // 하지 않는다 — 검증 안 된 출처의 건이 실제 진단사에게 바로 배차되는 것을 막기 위함.
  private async isRestrictedSource(source?: string): Promise<boolean> {
    if (!source || KNOWN_B2C_SOURCES.has(source)) return false;
    // "self-{company}"(발주사 자체 보유 차량 접수)는 등록된 발주사 계정이 있으면
    // 정상 출처로 인정 — 접두사를 떼고 원래 회사코드로 재확인
    const company = source.startsWith('self-') ? source.slice(5) : source;
    if (KNOWN_B2C_SOURCES.has(company)) return false;
    const admin = await this.userRepository.findOne({ where: { role: 'admin', company } });
    return !admin;
  }

  // 여러 후보 중 실제로 값이 있는 첫 번호를 고른다. 접수 데이터에 " 01012345678"처럼
  // 앞뒤 공백이 섞여 들어오는 경우가 있어 반드시 trim 후 판단한다.
  private pickPhone(...candidates: (string | null | undefined)[]): string | null {
    return candidates.map(v => v?.trim()).find(Boolean) || null;
  }

  // 발주사 대표 연락처 — "관리자 계정 관리"에 등록된 그 발주사 관리자 계정의 번호를 쓴다.
  // 같은 회사코드로 계정이 여러 개(사무장·매입팀 등)일 수 있어 항상 가장 먼저 만든 계정으로
  // 고정한다(order 없이 findOne만 쓰면 계정을 추가하는 순간 수신 번호가 바뀌어버린다) —
  // 진단완료 알림톡(inspection.service.ts)이 쓰는 규칙과 동일하게 맞춘 것.
  // 고객 직접신청(구매동행) 출처에는 발주사 관리자 계정이 없으므로 자연히 null이 된다.
  private async findPartnerAdminPhone(source?: string | null): Promise<string | null> {
    if (!source) return null;
    const admin = await this.userRepository.findOne({
      where: { role: 'admin', company: source },
      order: { id: 'ASC' },
    });
    return this.pickPhone(admin?.phone);
  }

  // 배정 알림톡 수신자 — 출처마다 contact의 주인이 달라서 우선순위가 다르다
  // (APPLICANT_FIRST_SOURCES 주석 참고).
  private async resolveAssignNotifyTarget(booking: Booking): Promise<string | null> {
    const applicantFirst = APPLICANT_FIRST_SOURCES.has(booking.source || '');
    const direct = applicantFirst
      ? this.pickPhone(booking.contact, booking.customerContact)
      : this.pickPhone(booking.customerContact, booking.contact);
    if (direct) return direct;
    // 딜러 연락처 없이 접수되는 건이 꽤 있다 — 그냥 두면 배정 사실이 발주사 쪽
    // 누구에게도 안 가므로, 마지막 수단으로 발주사 대표에게 보낸다.
    const partner = await this.findPartnerAdminPhone(booking.source);
    if (partner) {
      console.log('ℹ️ [배정 알림톡 대체수신] ' + booking.carNumber + ' — 신청자 연락처가 없어 발주사(' + booking.source + ') 대표에게 발송');
    }
    return partner;
  }

  // 예약변경 알림톡 수신자 — 시간 조율 자체는 보통 차주와 하지만, 바뀐 일정을 딜러도
  // 알고 싶어하는 경우가 많아서 신청자(발주사 접수면 딜러, 직접신청이면 고객 본인)에게
  // 먼저 보낸다. 딜러 연락처가 없으면 발주사 대표에게.
  private async resolveScheduleNotifyTarget(booking: Booking): Promise<string | null> {
    const direct = this.pickPhone(booking.contact, booking.customerContact);
    if (direct) return direct;
    const partner = await this.findPartnerAdminPhone(booking.source);
    if (partner) {
      console.log('ℹ️ [예약변경 알림톡 대체수신] ' + booking.carNumber + ' — 딜러 연락처가 없어 발주사(' + booking.source + ') 대표에게 발송');
    }
    return partner;
  }

  // 방문지 좌표를 한 번 지오코딩해서 저장한다 — 묶음 판정과 거리 진단이 같은 좌표를 쓰게 해서
  // 지오코딩 호출을 아끼고, 나중에 같은 장소인지 다시 물어볼 때도 재호출하지 않게 한다.
  private async attachCoords(booking: Booking): Promise<void> {
    if (booking.lat != null && booking.lng != null) return;
    try {
      const coords = await geocodeAddress(booking.address);
      if (!coords) return;
      await this.bookingRepository.update(booking.id, { lat: coords.lat, lng: coords.lng });
      booking.lat = coords.lat;
      booking.lng = coords.lng;
    } catch (e) {
      console.error('❌ [좌표 저장 실패]', (e as Error).message);
    }
  }

  // 주소 문자열 비교용 정규화 — 지오코딩이 실패한 건끼리 같은 장소인지 볼 때만 쓴다.
  // 공백·하이픈·괄호와 층/호 표기를 걷어내 "달미로10", "달미로 10", "달미로10 지하1층"을 같게 본다.
  private normalizeAddress(v?: string | null): string {
    return (v || '')
      .replace(/\(.*?\)/g, '')
      .replace(/(지하\s*)?[0-9]+\s*(층|호)/g, '')
      .replace(/[\s-]/g, '')
      .toLowerCase();
  }

  // 같은 발주사·같은 날·같은 장소(반경 500m)에 이미 잡혀 있는 건이 있으면 같은 묶음으로 잇는다.
  // 발주사를 넘나들며 묶으면 대표건이 남의 발주사 것이 되어 한쪽만 할증을 면제받으므로
  // source가 같은 건끼리만 묶는다. 취소·완료된 건은 묶어봐야 같이 갈 일이 없어 제외.
  private async linkBundle(booking: Booking): Promise<Booking> {
    const datePart = booking.preferredDateTime?.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    if (!datePart || !booking.source) return booking;
    // 관리자가 이미 "이 건은 묶지 말라"고 해제한 건은 다시 묶지 않는다.
    if (booking.bundleExcluded) return booking;

    const siblings = await this.bookingRepository.find({
      where: {
        source: booking.source,
        preferredDateTime: Like(`${datePart}%`),
        status: In(['PENDING', 'ASSIGNED', 'CONFIRMED']),
      },
    });

    const sameSpot = siblings.filter(s => {
      if (s.id === booking.id) return false;
      if (s.bundleExcluded) return false;
      if (booking.lat != null && booking.lng != null && s.lat != null && s.lng != null) {
        return distanceKm(booking.lat, booking.lng, s.lat, s.lng) <= BUNDLE_RADIUS_KM;
      }
      // 좌표가 없는 쪽이 있으면 주소 문자열로 판단 — 지오코딩 실패건까지 놓치지 않게.
      const a = this.normalizeAddress(booking.address);
      return !!a && a === this.normalizeAddress(s.address);
    });
    if (sameSpot.length === 0) return booking;

    // 이미 묶여 있으면 그 키를 따라가고, 아니면 가장 오래된 건의 id로 새 키를 만든다.
    const existingKey = sameSpot.find(s => s.bundleKey)?.bundleKey;
    const oldest = sameSpot.reduce((a, b) => (a.id < b.id ? a : b));
    const key = existingKey ?? `B${Math.min(oldest.id, booking.id)}`;

    const toTag = [booking, ...sameSpot].filter(b => b.bundleKey !== key);
    await this.bookingRepository.update({ id: In(toTag.map(b => b.id)) }, { bundleKey: key });
    toTag.forEach(b => { b.bundleKey = key; });

    console.log(`🔗 [묶음 진단] ${key} — ${[booking, ...sameSpot].map(b => b.carNumber).join(', ')} (${datePart}, ${booking.source})`);
    return booking;
  }

  // 관리자가 대시보드에서 묶음을 푼다. 접수 담당자가 실수로 같은 장소에 두 번 신청한
  // 경우처럼 자동 판정이 틀린 건을 되돌리는 용도라, 다시 묶이지 않게 표시까지 남긴다.
  // 배정은 건드리지 않는다 — 담당자를 바꾸는 건 별개 판단이다.
  async unbundle(id: number): Promise<{ success: true; carNumber: string; dissolved: boolean }> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    if (!booking.bundleKey) throw new BadRequestException('묶여 있지 않은 건입니다.');

    const key = booking.bundleKey;
    await this.bookingRepository.update(id, { bundleKey: null, bundleExcluded: true });

    // 혼자 남은 묶음은 묶음이 아니다 — 키를 지워서 화면에 "묶음 1건"이 뜨지 않게 한다.
    const rest = await this.bookingRepository.find({ where: { bundleKey: key } });
    const alive = rest.filter(r => r.status !== 'CANCELLED');
    const dissolved = alive.length <= 1;
    if (dissolved && rest.length > 0) {
      await this.bookingRepository.update({ id: In(rest.map(r => r.id)) }, { bundleKey: null });
    }

    const tail = dissolved ? ' (남은 건이 없어 묶음 해산)' : `, 남은 ${alive.length}건 유지`;
    console.log(`🔓 [묶음 해제] ${key} — ${booking.carNumber} 제외${tail}`);
    return { success: true, carNumber: booking.carNumber, dissolved };
  }

  // 같은 묶음에 이미 담당자가 있으면 그대로 물려받는다. 물려받을 사람이 없으면 null을
  // 돌려줘서 호출부가 평소대로 자동배정을 돌리게 한다.
  private async inheritBundleAssignment(booking: Booking): Promise<Booking | null> {
    if (!booking.bundleKey || booking.assignedDriverId) return null;

    const assignedSibling = await this.bookingRepository.findOne({
      where: {
        bundleKey: booking.bundleKey,
        status: In(['ASSIGNED', 'CONFIRMED', 'COMPLETED']),
      },
      order: { id: 'ASC' },
    });
    if (!assignedSibling?.assignedDriverId) return null;

    await this.bookingRepository.update(booking.id, {
      assignedDriverId: assignedSibling.assignedDriverId,
      assignedDriverName: assignedSibling.assignedDriverName,
      status: 'ASSIGNED',
    });
    Object.assign(booking, {
      assignedDriverId: assignedSibling.assignedDriverId,
      assignedDriverName: assignedSibling.assignedDriverName,
      status: 'ASSIGNED',
    });

    console.log(`🔗 [묶음 배정 승계] ${booking.carNumber} → ${assignedSibling.assignedDriverName} (${booking.bundleKey})`);
    void this.notifyBundleAdded(booking).catch(e =>
      console.error('[묶음 추가 알림 실패]', e instanceof Error ? e.message : e));
    return booking;
  }

  // 담당자가 정해진 건과 같은 묶음의 미배정 건들을 같은 사람에게 몰아준다.
  // 배정 경로가 여럿(자동배정/관리자 수동배정/평가사 셀프클레임)이라 배정이 확정되는
  // 지점에서 한 번만 부르면 되도록 따로 뺐다.
  private async propagateBundleAssignment(booking: Booking): Promise<void> {
    if (!booking.bundleKey || !booking.assignedDriverId) return;
    const siblings = await this.bookingRepository.find({
      where: { bundleKey: booking.bundleKey, status: 'PENDING' },
    });
    const targets = siblings.filter(s => s.id !== booking.id && !s.assignedDriverId);
    if (targets.length === 0) return;

    await this.bookingRepository.update(
      { id: In(targets.map(t => t.id)) },
      {
        assignedDriverId: booking.assignedDriverId,
        assignedDriverName: booking.assignedDriverName,
        status: 'ASSIGNED',
      },
    );
    console.log(`🔗 [묶음 동시배정] ${booking.bundleKey} — ${targets.map(t => t.carNumber).join(', ')} → ${booking.assignedDriverName}`);
  }

  // 이미 배정이 끝난 평가사에게 "같은 장소에 한 대 더 붙었다"고 알린다.
  private async notifyBundleAdded(booking: Booking): Promise<void> {
    if (!booking.assignedDriverId) return;
    const driver = await this.driverRepository.findOne({ where: { id: Number(booking.assignedDriverId) } });
    if (!driver?.pushToken) return;
    await this.notificationsService.sendPush(
      driver.pushToken,
      '묶음 진단 추가',
      `${booking.address || ''} · ${booking.carNumber} 한 대가 같은 일정에 추가되었습니다.`,
      { bookingId: booking.id },
      PUSH_CHANNEL_BOOKING_UPDATED,
    );
  }

  // 평가사가 현장에서 "같은 장소에 한 대 더 있다"고 앱에서 추가하는 경로.
  // 접수(create)를 다시 타지 않는다 — 자동배정을 새로 돌리거나 관리자 알림톡을 다시 쏘면
  // 안 되고, 방문지·일시·발주사·딜러는 원래 건과 같아야 하기 때문이다. 원본을 복사하고
  // 담당자와 묶음키만 이어붙인다.
  async addBundleVehicle(
    id: number,
    driverId: string,
    data: { carNumber: string; carOwner?: string; carModel?: string },
  ): Promise<Booking> {
    const origin = await this.bookingRepository.findOne({ where: { id } });
    if (!origin) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');

    // 남의 건에 차를 붙이지 못하게 담당자 본인인지 확인한다.
    if (String(origin.assignedDriverId) !== String(driverId)) {
      throw new ForbiddenException('담당 진단사만 차량을 추가할 수 있습니다.');
    }
    const carNumber = (data.carNumber || '').trim();
    if (!carNumber) throw new BadRequestException('차량번호를 입력해주세요.');

    // 이미 같은 묶음(또는 같은 원본)에 같은 차량번호가 있으면 중복 추가를 막는다 —
    // 현장에서 버튼을 두 번 누르는 일이 잦다.
    const bundleKey = origin.bundleKey ?? `B${origin.id}`;
    const dup = await this.bookingRepository.findOne({ where: { bundleKey, carNumber } });
    if (dup) throw new ConflictException(`${carNumber}는 이미 이 묶음에 있습니다.`);

    if (!origin.bundleKey) {
      await this.bookingRepository.update(origin.id, { bundleKey });
      origin.bundleKey = bundleKey;
    }

    const added = this.bookingRepository.create({
      source: origin.source,
      carNumber,
      carOwner: data.carOwner?.trim() || origin.carOwner,
      carModel: data.carModel?.trim() || null,
      dealerName: origin.dealerName,
      contact: origin.contact,
      customerContact: origin.customerContact,
      dealerContact: origin.dealerContact,
      address: origin.address,
      detailAddress: origin.detailAddress,
      lat: origin.lat,
      lng: origin.lng,
      preferredDateTime: origin.preferredDateTime,
      bundleKey,
      assignedDriverId: origin.assignedDriverId,
      assignedDriverName: origin.assignedDriverName,
      assignSource: origin.assignSource,
      assignedAt: new Date(),
      status: 'ASSIGNED',
      depositConfirmed: true,
      adminMemo: `묶음 진단 현장 추가 (원본 #${origin.id} ${origin.carNumber})`,
    });
    const saved = await this.bookingRepository.save(added);

    console.log(`➕ [묶음 차량 추가] ${bundleKey} — ${carNumber} (원본 #${origin.id}, 담당 ${origin.assignedDriverName})`);

    // 현장에서 건이 늘어난 걸 관리자가 바로 알아야 청구·정산이 맞는다.
    this.notifySuperAdmins(
      `묶음 차량 추가 · ${saved.carNumber}`,
      `${origin.assignedDriverName || '평가사'}가 ${origin.carNumber} 현장에서 추가 · ${saved.preferredDateTime || ''}`,
      `${DASHBOARD_BASE_URL}/diagnosis/bookings?searchType=carNumber&searchText=${encodeURIComponent(saved.carNumber)}`,
    ).catch(e => console.error('[슈퍼관리자 알림] 묶음 차량 추가 실패', e instanceof Error ? e.message : e));

    return saved;
  }

  // preferredDateTime("YYYY-MM-DD HH:mm")의 날짜가 오늘(KST) 기준 AUTO_ASSIGN_DAYS_THRESHOLD일
  // 이내인지 확인 — 날짜 파싱이 안 되면(형식이 다르거나 미입력) 기존처럼 즉시배정 대상으로 취급
  private isWithinAutoAssignWindow(preferredDateTime?: string): boolean {
    const datePart = preferredDateTime?.split(' ')[0];
    const match = datePart?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return true;
    const targetMidnight = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));

    const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const todayKstMidnight = Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate());

    const diffDays = Math.round((targetMidnight - todayKstMidnight) / 86400000);
    return diffDays <= AUTO_ASSIGN_DAYS_THRESHOLD;
  }

  /**
   * 입금 식별용 금액을 고른다 — 정가에 0~99원을 더해 "지금 열려 있는 건들 사이에서" 유일하게 만든다.
   *
   * 아직 입금되지 않은 계좌이체 건들만 피하면 된다. 이미 입금 확인된 건은 후보에서
   * 빠지므로 끝자리를 재사용해도 안전하다 — 그래서 100건이 넘게 쌓이지 않는 한 항상 자리가 있다.
   *
   * 다 찼으면(이론상 같은 정가의 미입금 건이 100건) 그냥 정가를 쓴다. 그 경우엔 금액으로
   * 못 가리고 사람이 고르게 되는데, 끝자리를 억지로 돌려써서 **엉뚱한 건에 입금을 붙이는 것**보다
   * 훨씬 낫다.
   */
  private async pickDepositAmount(base: number, selfId: number): Promise<number> {
    const floor = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const open = await this.bookingRepository.find({
      where: {
        paymentMethod: 'BANK_TRANSFER',
        depositConfirmed: false,
        createdAt: MoreThanOrEqual(floor),
      },
      select: ['id', 'depositAmount', 'status'],
    });
    const taken = new Set(
      open
        .filter(b => b.id !== selfId && b.status !== 'CANCELLED' && b.depositAmount != null)
        .map(b => b.depositAmount as number),
    );
    // id에서 출발해 비어 있는 자리를 찾는다 — 0부터 훑으면 모든 건이 ...00, ...01로 몰린다.
    for (let i = 0; i < 100; i++) {
      const candidate = base + ((selfId + i) % 100);
      if (!taken.has(candidate)) return candidate;
    }
    console.warn(`[입금 끝자리] ${base}원 자리가 꽉 찼습니다 — 정가 그대로 안내합니다(수동 확인 필요).`);
    return base;
  }

/*
    무료 검차 자리 — **상사별 1건, 전체 5개 상사**.

    이 수가 여기 한 곳에만 있고 화면은 서버가 준 값을 그대로 쓴다. 양쪽에 적어 두면
    한쪽만 고치는 날이 오고, 그러면 "남았다"는 화면과 "끝났다"는 서버가 싸운다.

    왜 '선착순 5분'이 아니라 '상사별 1건'인가 — 5분으로 두면 천장이 사람 다섯이라
    한 상사가 다섯 대를 넣고 끝날 수 있다. 그러면 써 보신 상사가 하나뿐이다.
  */
  static readonly UNION_FREE_LIMIT = 5;

  /** 상사 하나가 쓸 수 있는 무료 건수. */
  static readonly UNION_FREE_PER_SHOP = 1;

  /** 사업자등록번호에서 숫자만 — 세는 쪽과 저장하는 쪽이 같은 글자여야 한다. */
  private static bizDigits(value: unknown): string {
    return String(value ?? '').replace(/[^0-9]/g, '');
  }

  /**
   * 이 계정이 무료를 쓸 자격이 있는지 — **승인된 소속의 사업자등록번호**를 돌려준다.
   *
   * 번호를 화면에서 받지 않는 이유: 손으로 치면 아무 번호나 적고 상사별 1건을
   * 우회할 수 있어서 검증이 안 된다. 사무장이 승인한 값만 쓴다.
   */
  private async approvedShopBizNumber(userId?: number | null): Promise<string> {
    if (!userId || !Number.isFinite(Number(userId))) return '';
    const user = await this.userRepository.findOne({
      where: { id: Number(userId) },
      select: { id: true, shopStatus: true, shopBizNumber: true },
    });
    if (user?.shopStatus !== 'approved') return '';
    const digits = BookingsService.bizDigits(user.shopBizNumber);
    return digits.length >= 10 ? digits : '';
  }

  /**
   * 무료 자리가 몇 개 남았는지, 그리고 이 분이 쓸 수 있는지.
   *
   * 취소된 건은 빼고 센다 — 넣고 바로 취소해서 자리를 막는 걸 막는다.
   *
   * ⚠ `amount: 0` 까지 보고 센다. unionMember 만 보면 **특가 99,000원으로 내신 건도**
   *   무료 자리를 먹어서, 화면의 "몇 자리 남음"이 실제보다 적게 나온다.
   */
  async countUnionFree(userId?: number | null): Promise<{
    used: number;
    limit: number;
    remaining: number;
    /** 승인된 소속이 있는가 — 없으면 무료 대상이 아니다(로그인 전 포함). */
    eligible: boolean;
    /** 이 상사가 이미 무료를 쓰셨는가. */
    shopUsed: boolean;
  }> {
    const limit = BookingsService.UNION_FREE_LIMIT;
    const used = await this.bookingRepository.count({
      where: { unionMember: true, amount: 0, status: Not('CANCELLED') },
    });

    const biz = await this.approvedShopBizNumber(userId);
    const shopUsed =
      !!biz &&
      (await this.bookingRepository.count({
        where: { unionMember: true, amount: 0, unionBizNumber: biz, status: Not('CANCELLED') },
      })) >= BookingsService.UNION_FREE_PER_SHOP;

    return { used, limit, remaining: Math.max(0, limit - used), eligible: !!biz, shopUsed };
  }

  /**
   * 무료로 받아도 되는 건인지 서버가 다시 본다.
   *
   * 화면이 "0자리 남음"을 띄워도 요청을 직접 보내면 그만이라, 여기서 막지 않으면
   * 무료 자리가 몇 개든 뚫린다. 금액을 조용히 특가로 바꾸지는 않는다 — 화면에
   * 0원이라고 적어 놓고 99,000원짜리로 접수하면 그 차이를 청구서에서 처음 만난다.
   *
   * @returns 막아야 하면 사유, 괜찮으면 그 상사의 사업자등록번호
   */
  private async checkUnionFree(userId?: number | null): Promise<{ biz?: string; refused?: string }> {
    const biz = await this.approvedShopBizNumber(userId);
    if (!biz) {
      return {
        refused:
          '무료 검차는 소속 상사가 승인된 계정만 신청하실 수 있습니다. 로그인 후 마이페이지에서 소속을 신청해 주세요.',
      };
    }
    const { remaining, shopUsed } = await this.countUnionFree(userId);
    if (shopUsed) {
      return { refused: '이 상사는 무료 검차를 이미 쓰셨습니다. 화면을 새로고침한 뒤 조합임원 특가로 접수해 주세요.' };
    }
    if (remaining <= 0) {
      return { refused: '무료 자리가 모두 찼습니다. 화면을 새로고침한 뒤 조합임원 특가로 접수해 주세요.' };
    }
    return { biz };
  }

  async create(data: Partial<Booking>): Promise<Booking & { restricted?: boolean }> {
    /*
      무료 건은 서버가 다시 본다.

      금액을 화면이 계산해서 보내기 때문에, 여기서 안 보면 자리가 몇 개든 뚫린다 —
      0원짜리 요청을 그냥 보내면 그대로 0원으로 접수된다. 접수를 만들기 **전에**
      막는다. 저장한 뒤에 되돌리면 그사이 자동배정이 평가사에게 나가 있다.

      상사 번호는 접수에 실린 번호가 아니라 **그 계정의 승인된 소속**에서 읽는다.
      unionUserId 는 저장하지 않는다 — 가리는 값은 번호 하나면 된다.
    */
    if (data.unionMember && !data.amount) {
      const { biz, refused } = await this.checkUnionFree((data as { unionUserId?: number }).unionUserId);
      if (refused) throw new BadRequestException(refused);
      data = { ...data, unionBizNumber: biz ?? null };
    }
    // 엔티티에 없는 칸이라 저장은 안 되지만, 응답에 실려 나가지 않게 여기서 턴다.
    if ('unionUserId' in data) {
      const trimmed: Record<string, unknown> = { ...data };
      delete trimmed.unionUserId;
      data = trimmed as Partial<Booking>;
    }
    // 계좌이체 신청은 버튼만 누르면 여기로 들어와서 실제 입금 여부를 알 수 없다 —
    // depositConfirmed를 false로 강제해두고, 관리자가 confirmDeposit()을 호출하기 전까지
    // 자동배정/브로드캐스트를 보류한다. 그 외(카드 결제 성공 콜백, 일반 접수 등)는 그대로 true.
    /*
      ⚠ 0원 건은 입금 대기로 두지 않는다.

      계좌이체 건은 입금을 확인할 때까지 자동배정·브로드캐스트를 보류하는데, 무료 건은
      입금할 사람이 없어서 영영 보류 상태로 멈춘다 — 접수는 됐는데 아무도 안 가는,
      제일 알아채기 어려운 실패다. (조합임원 선착순 무료가 이 경우다.)
    */
    const pendingDeposit = data.paymentMethod === 'BANK_TRANSFER' && !!data.amount;
    const booking = this.bookingRepository.create({ ...data, depositConfirmed: !pendingDeposit });
    // 상품 구분이 안 실려 들어온 접수는 출처로 기본값을 잡아준다(명시적으로 온 값은 건드리지 않음).
    // 딜바타 제휴검차는 딜러 본인이 의뢰한 건이라 리포트가 딜러에게 가야 하므로 비대면검차.
    if (!booking.requestType) {
      if (booking.source === 'DEALER_PARTNER_INSPECTION') booking.requestType = 'REMOTE_INSPECTION';
      else if (booking.source === 'CARVIOR_INSPECTION') booking.requestType = 'PURCHASE_ESCORT';
    }
    // 딜러 접수폼(간편신청/당근/검차 등)은 전부 요청사항을 additionalMemo로 보내는데, 대시보드는
    // adminMemo만 표시·검색해서 접수 시점에 적은 요청사항이 관리자 눈에 안 띄는 문제가 있었다 —
    // adminMemo가 따로 없으면 접수 시 additionalMemo를 그대로 넣어 대시보드에 바로 보이게 한다.
    if (!booking.adminMemo && data.additionalMemo) {
      booking.adminMemo = data.additionalMemo;
    }
    let saved = await this.bookingRepository.save(booking);

    // 계좌이체 건은 입금을 자동으로 찾아내려고 금액 끝 2자리를 건마다 다르게 한다.
    // (왜 필요한지는 booking.entity.ts의 depositAmount 주석 참고)
    // id가 있어야 겹치지 않는 끝자리를 고를 수 있어서 저장 뒤에 채운다.
    if (pendingDeposit && saved.amount && !saved.depositAmount) {
      saved.depositAmount = await this.pickDepositAmount(saved.amount, saved.id);
      saved = await this.bookingRepository.save(saved);
    }

    // 배정보다 먼저 좌표를 잡고 묶음을 이어야 한다 — 순서가 뒤바뀌면 같은 장소 2번째 건이
    // 자동배정으로 엉뚱한 평가사에게 가버린 뒤에 묶이게 된다.
    await this.attachCoords(saved);
    saved = await this.linkBundle(saved);
    // 매물 링크가 있으면 기록부·진단을 지금 받아둔다 — 매물은 팔리면 내려가서,
    // 검차 가는 날 다시 부르면 아무것도 안 나온다. 실패해도 접수는 그대로 진행한다.
    void this.attachListingData(saved.id, saved.listingUrl);

    const restricted = await this.isRestrictedSource(saved.source);
    // "self-{company}"는 발주사가 자기 소유 차량을 자체적으로 처리하는 건 —
    // 진단사가 실제로 방문할 필요가 없으니 자동배정도, 전체 브로드캐스트 알림도 하지 않는다.
    // (미등록 출처라서 막는 "restricted"와는 다른 개념 — 정상 등록된 발주사의 의도적 셀프 처리)
    const selfSource = !!saved.source?.startsWith('self-');

    if (restricted) {
      console.log(`⛔ [배정제한] 등록되지 않은 발주사 코드(source=${saved.source}) — 자동배정·진단사 브로드캐스트 건너뜀 (건: ${saved.carNumber})`);
    } else if (selfSource) {
      console.log(`ℹ️ [자체 진단] ${saved.carNumber} — 자체 신청 건이라 진단사 자동배정/알림 없이 접수만 처리`);
    } else if (pendingDeposit) {
      console.log(`💰 [입금 확인 대기] ${saved.carNumber} — 계좌이체 신청, 관리자 입금 확인 전까지 배정 보류`);
    } else {
      // 같은 묶음에 이미 담당자가 있으면 자동배정을 돌리지 않고 그 사람이 이어서 본다 —
      // 한 장소를 두 평가사가 나눠 가면 묶음의 의미가 없다.
      const inherited = await this.inheritBundleAssignment(saved);
      saved = inherited ?? await this.runAssignmentFlow(saved);
    }

    // 오지/준오지·긴급후보 뱃지용 거리 진단 — 미등록 발주사 건은 어차피 관리자가 별도로
    // 확인해야 하니 제외, 그 외엔 자동배정 성공 여부와 무관하게 항상 계산해둔다.
    if (!restricted) {
      await this.refreshDistanceFlags(saved);
    }

    // 사내 메신저 웹훅 — 알림톡·웹푸시와 달리 공짜고 팀 전체가 같은 걸 본다.
    // ⚠ 알림톡과 달리 미등록 발주사 건도 보낸다. 돈이 안 드는 채널이고, 오히려 그런 건이
    //   사람이 직접 봐야 하는 건이다(메시지 머리글에 "확인 필요"로 뜬다).
    // 발송 실패가 접수를 막으면 안 되므로 await 하지 않는다.
    sendIntakeWebhook({
      id: saved.id,
      carNumber: saved.carNumber,
      carModel: saved.carModel,
      contact: saved.contact,
      address: saved.address,
      preferredDateTime: saved.preferredDateTime,
      source: saved.source,
      amount: saved.amount,
      assignedDriverName: saved.assignedDriverName,
      restricted: !!restricted,
      unconfirmed: !!saved.unconfirmed,
      dashboardUrl: `${DASHBOARD_BASE_URL}/diagnosis/bookings?searchType=carNumber&searchText=${encodeURIComponent(saved.carNumber)}`,
    }).catch(() => undefined);

    // 그 발주사가 카비어 비즈를 쓰고 있으면, 그 상사 화면에도 바로 띄운다.
    // 웹훅과 같은 이유로 await 하지 않는다 — 알림이 접수를 막으면 안 된다.
    // 발주사 코드로 상사를 못 찾으면 저쪽이 조용히 아무 데도 안 보낸다.
    notifyBizIntake({
      id: saved.id,
      source: saved.source,
      carNumber: saved.carNumber,
      carModel: saved.carModel,
      preferredDateTime: saved.preferredDateTime,
      address: saved.address,
      unconfirmed: !!saved.unconfirmed,
    }).catch(() => undefined);

    // 관리자(01022856017)에게 새 예약 접수 알림톡 발송 — 건당 비용이 드는 유료 채널이라
    // 미등록 발주사(스팸/테스트 가능성 있는 건)는 여기서 제외하고 무료 로그로만 남긴다.
    // 실제 문의가 오면 대시보드 전체 목록에서 source 값으로 확인 가능(레코드는 정상 저장됨).
    if (restricted) {
      console.log(`🔕 [관리자 알림톡 생략] 미등록 발주사(source=${saved.source}) — 대시보드에서 확인 필요 (건: ${saved.carNumber})`);
      return { ...saved, restricted: true };
    }
    // 슈퍼관리자 브라우저 알림 — 알림톡과 같은 시점(정상 접수 건만). 발송 실패가 접수를
    // 막으면 안 되므로 await 하지 않는다.
    this.notifySuperAdmins(
      `신규 접수 · ${saved.carNumber}`,
      `${saved.carModel || '차량'} · ${saved.preferredDateTime || '일시 미정'} · ${saved.address || ''}`,
      `${DASHBOARD_BASE_URL}/diagnosis/bookings?searchType=carNumber&searchText=${encodeURIComponent(saved.carNumber)}`,
    ).catch(e => console.error('[슈퍼관리자 알림] 신규접수 실패', e instanceof Error ? e.message : e));

    try {
      const now = new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
      await this.solapiService.sendReservationAlimTalk('01022856017', {
        '#{dealerName}': '관리자',
        '#{carNumber}': saved.carNumber,
        '#{carOwner}': saved.contact || '미입력',
        '#{preferredDate}': saved.preferredDateTime || '미입력',
        '#{createdAt}': now,
      });
      console.log(`✅ [관리자 알림톡] 새 예약 접수 → 01022856017 (${saved.carNumber})`);
    } catch (e) {
      console.error('❌ [관리자 알림톡 실패]', (e as Error).message);
    }

    return { ...saved, restricted: false };
  }

  // create()와 confirmDeposit() 양쪽에서 쓰는 공용 배정 로직 — 방문일이 너무 먼 건 관리자
  // 수동배정 대기로 넘기고, 아니면 지역·가용시간 맞는 진단사에게 즉시 자동배정, 없으면 전체
  // 진단사 브로드캐스트로 폴백한다. saved(최신 상태 반영된 booking)를 반환한다.
  private async runAssignmentFlow(saved: Booking): Promise<Booking> {
    if (!this.isWithinAutoAssignWindow(saved.preferredDateTime)) {
      console.log(`📅 [자동배정 보류] ${saved.carNumber} — 방문일(${saved.preferredDateTime})이 ${AUTO_ASSIGN_DAYS_THRESHOLD}일 이후라 자동배정/브로드캐스트 없이 관리자 수동배정 대기`);
      return saved;
    }

    // 지역·가용시간 맞는 활성 진단사가 있으면 즉시 자동배정, 없으면 기존처럼 전체 브로드캐스트로 폴백
    let assignedDriver: Driver | null = null;
    let assignLog: Record<string, unknown> | null = null;
    try {
      const result = await this.tryAutoAssign(saved);
      assignedDriver = result.driver;
      assignLog = result.log;
      if (!assignedDriver) {
        console.log(`ℹ️ [자동배정 대상 없음] ${saved.carNumber} (${saved.address}) — 전체 브로드캐스트로 폴백`);
      }
    } catch (e) {
      // 자동배정 실패는 접수 자체를 막으면 안 됨 — 아래 폴백(전체 브로드캐스트)으로 처리하되,
      // 원인 파악 가능하도록 에러는 반드시 로그로 남긴다(예전엔 조용히 삼켜서 디버깅이 불가능했음)
      console.error(`❌ [자동배정 실패] ${saved.carNumber}`, (e as Error).message);
      assignLog = { stage: 'error', reason: `자동배정 중 오류: ${(e as Error).message}`, at: new Date().toISOString() };
    }

    // 배정근거 로그는 성공했을 때만 저장했었는데, 정작 "왜 이 사람한테 자동배정이 안 됐냐"는
    // 질문은 실패했을 때 나온다 — 실패 사유도 똑같이 남겨야 나중에 원인을 볼 수 있다.
    if (assignLog) {
      await this.bookingRepository.update(saved.id, { autoAssignLog: assignLog } as any);
      saved.autoAssignLog = assignLog;
    }

    if (assignedDriver) {
      saved = await this.assign(saved.id, { id: String(assignedDriver.id), name: assignedDriver.name }, 'auto');
      if (assignLog) saved.autoAssignLog = assignLog;
      console.log(`🤖 [자동배정] ${saved.carNumber} → ${assignedDriver.name}(${assignedDriver.id})`);
    } else {
      // 자동배정 대상이 없으면 승인된 진단사 전원에게 새 접수 푸시 발송(기존 동작) —
      // 활동중지로 꺼둔 진단사는 굳이 알림도 안 감
      try {
        const drivers = await this.driverRepository.find({
          where: { status: 'APPROVED', isActive: true },
        });
        // 위치가 30분 이상 오래된(사실상 이탈한) 진단사에게는 알림도 굳이 안 보냄
        const pushTargets = drivers.filter(d => d.pushToken && isLocationFresh(d));
        await Promise.all(
          pushTargets.map(d =>
            this.notificationsService.sendPush(
              d.pushToken,
              '새로운 진단 요청이 있습니다 📋',
              `접수 장소: ${saved.address}`,
              { bookingId: saved.id },
              PUSH_CHANNEL_NEW_REQUEST,
            ),
          ),
        );
      } catch (e) {
        // 푸시 실패해도 예약 저장은 정상 처리
      }
    }

    return saved;
  }

  // 관리자가 대시보드에서 "입금 확인" 버튼을 눌렀을 때 호출 — 계좌이체 신청 건(depositConfirmed=false)만
  // 대상이며, 확인 처리 후 그제서야 자동배정/브로드캐스트를 진행한다.
  async confirmDeposit(id: number): Promise<Booking> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    if (booking.paymentMethod !== 'BANK_TRANSFER') {
      throw new BadRequestException('계좌이체 신청 건이 아닙니다.');
    }
    if (booking.depositConfirmed) return booking; // 이미 확인 처리된 건 — 중복 클릭 방지

    booking.depositConfirmed = true;
    let saved = await this.bookingRepository.save(booking);
    saved = await this.runAssignmentFlow(saved);
    return saved;
  }

  // 슈퍼관리자가 대시보드에서 주소·희망일시를 수정한 뒤 "자동배정 재시도"를 눌렀을 때 호출.
  // 배정을 먼저 초기화(assignedDriverId: null)한 뒤 runAssignmentFlow()를 다시 태우므로,
  // assign() 내부의 "auto→manual 재배정 페널티" 조건(현재 assignedDriverId가 남아있어야 발동)이
  // 걸리지 않는다 — 관리자가 사유 있는 조건 변경으로 재배정하는 것이지 기존 담당자 잘못이 아니기 때문.
  async retryAutoAssign(id: number, updates: { address?: string; preferredDateTime?: string }): Promise<Booking> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');

    if (updates.address?.trim()) booking.address = updates.address.trim();
    if (updates.preferredDateTime?.trim()) booking.preferredDateTime = updates.preferredDateTime.trim();
    booking.status = 'PENDING';
    booking.assignedDriverId = null;
    booking.assignedDriverName = null;
    booking.cancelledByDriverAt = null;

    let saved = await this.bookingRepository.save(booking);
    await this.refreshDistanceFlags(saved);
    saved = await this.runAssignmentFlow(saved);
    return saved;
  }

  // 평가사 앱이 배정된 건의 상세화면을 열 때 호출 — 최초 1회만 기록(이미 확인한 건 재호출돼도
  // 시각을 덮어쓰지 않음). driverId를 함께 받아 실제 배정된 담당자가 맞는지 확인하고,
  // 배정 해제·재배정 등으로 이미 다른 사람 건이 됐으면 조용히 무시한다.
  async findOne(id: number): Promise<Booking> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    return booking;
  }

  // 진단사가 확정문자를 고객 또는 딜러에게 보냈을 때 호출 — "진단 시작" 게이트 해제용.
  // 이미 보낸 적 있어도 다시 보내면 최신 시각/대상으로 갱신한다.
  async markConfirmMessageSent(id: number, target: 'customer' | 'dealer'): Promise<Booking> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    booking.confirmMessageSentAt = new Date();
    booking.confirmMessageSentTo = target;
    return this.bookingRepository.save(booking);
  }

  async markSeen(id: number, driverId?: string): Promise<Booking> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    if (driverId && String(booking.assignedDriverId) !== String(driverId)) return booking;
    if (booking.driverSeenAt) return booking; // 이미 확인 기록됨
    booking.driverSeenAt = new Date();
    return this.bookingRepository.save(booking);
  }

  // 진단사가 "상세정보(제원/시세)"에서 등급을 고르거나 취소(재선택)할 때 호출.
  // spec이 null이면 세 컬럼 모두 비워서 재검색 상태로 되돌린다.
  // estimate는 그 시점에 앱이 계산한 시세 추정치(+사고감가 반영치) — 관리자 대시보드가
  // 재계산 없이 그대로 보여주는 용도. spec이 null이면 같이 비운다.
  async setCarSpec(
    id: number,
    spec: { manufacturer: string; model: string; badge: string } | null,
    estimate?: {
      rangeLow?: number; rangeHigh?: number;
      depLow?: number; depHigh?: number; depPct?: number;
    } | null,
  ): Promise<Booking> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    booking.carSpecManufacturer = spec?.manufacturer ?? null;
    booking.carSpecModel = spec?.model ?? null;
    booking.carSpecBadge = spec?.badge ?? null;
    booking.estPriceLow = spec ? estimate?.rangeLow ?? null : null;
    booking.estPriceHigh = spec ? estimate?.rangeHigh ?? null : null;
    booking.estPriceDepLow = spec ? estimate?.depLow ?? null : null;
    booking.estPriceDepHigh = spec ? estimate?.depHigh ?? null : null;
    booking.estPriceDepPct = spec ? estimate?.depPct ?? null : null;
    return this.bookingRepository.save(booking);
  }

  // 특히 당일 접수(긴급) 건들이 30분 간격으로 다닥다닥 들어올 때, 같은 진단사가 물리적으로
  // 이동·진단을 마칠 시간도 없이 겹쳐서 자동배정되는 걸 막기 위한 최소 간격
  private readonly MIN_SLOT_GAP_MINUTES = 60;

  // driverId가 이미 배정/확정/완료된 건 중 같은 날짜(preferredDateTime 기준)에 이 방문시각과
  // MIN_SLOT_GAP_MINUTES보다 가까운 게 있으면 true — 물리적으로 겹치는 시간대라 후보에서 제외해야 함
  private async hasScheduleConflict(driverId: number, preferredDateTime?: string | null): Promise<boolean> {
    // 소스마다 구분자가 달라("YYYY-MM-DD HH:mm" vs "YYYY-MM-DDTHH:mm:ss") 공백만 받으면
    // T구분자 건(예: /inspection 직접신청)의 충돌 체크가 항상 조용히 스킵되던 버그 — [ T] 둘 다 허용
    const match = preferredDateTime?.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/);
    if (!match) return false; // 시간 형식 파싱 안 되면(미입력 등) 충돌 체크 없이 기존처럼 진행
    const [, datePart, hh, mm] = match;
    const targetMinutes = Number(hh) * 60 + Number(mm);

    const sameDayBookings = await this.bookingRepository.find({
      where: {
        assignedDriverId: String(driverId),
        status: In(['ASSIGNED', 'CONFIRMED', 'COMPLETED']),
        preferredDateTime: Like(`${datePart}%`),
      },
      select: ['preferredDateTime'],
    });

    return sameDayBookings.some(b => {
      const m = b.preferredDateTime?.match(/(\d{2}):(\d{2})/);
      if (!m) return false;
      const otherMinutes = Number(m[1]) * 60 + Number(m[2]);
      return Math.abs(otherMinutes - targetMinutes) < this.MIN_SLOT_GAP_MINUTES;
    });
  }

  // 진단 배정 알림톡의 "오늘 총 진단건수" — 이 건의 방문일(preferredDateTime 날짜) 기준으로
  // 해당 진단사에게 배정/확정/완료된 건수를 센다(취소된 건 제외, 이 건 본인도 포함해서 카운트).
  private async countBookingsOnSameDay(driverId: string, preferredDateTime?: string | null): Promise<number> {
    const datePart = preferredDateTime?.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    if (!datePart) return 1; // 날짜 파싱 안 되면 이 건 하나만 있는 것으로 표시
    // 묶음은 한 장소에서 이어 보는 거라 "오늘 3건"이 아니라 "오늘 1곳"으로 세야 평가사가
    // 일정을 가늠할 수 있다 — 자동배정 로드밸런싱과 같은 기준.
    const rows = await this.bookingRepository.find({
      where: {
        assignedDriverId: driverId,
        status: In(['ASSIGNED', 'CONFIRMED', 'COMPLETED']),
        preferredDateTime: Like(`${datePart}%`),
      },
      select: ['id', 'bundleKey'],
    });
    return countBundles(rows);
  }

  // 접수 폼들의 방문시간 슬롯과 같은 목록이어야 한다(30분 단위, 09:00~20:00).
  // 폼이 더 길면 그 뒤 시간대는 가능 여부를 검증하지 않고 접수된다.
  // 같이 고칠 곳: cavior의 app/inspection · app/dealer-inspection ·
  // app/marketing/karrot · app/marketing/simple-request(+[id]).
  private readonly PUBLIC_BOOKING_TIME_SLOTS = [
    '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30',
    '13:00', '13:30', '14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00',
    '17:30', '18:00', '18:30', '19:00', '19:30', '20:00',
  ];

  // 고객용 방문시간 미리보기(헤이딜러 스타일) — /inspection 폼에서 방문 주소+날짜를 고르면
  // 그 지역을 커버하는 활성 평가사가 실제로 그 시간대에 뛸 수 있는지(지역매칭+스케줄+같은
  // 60분 충돌버퍼) 확인해서 "예약 가능한 시간대"만 노출한다. tryAutoAssign()과 동일한 기준을
  // 그대로 재사용해 "미리보기엔 가능했는데 실제 접수 후 자동배정은 실패"하는 불일치를 막는다.
  // (isLocationFresh는 "지금 이 순간" GPS 활동 여부라 며칠 뒤 방문예정 슬롯엔 의미가 없어 제외)
  async getAvailableSlots(
    address: string,
    date: string,
  ): Promise<{
    regionCovered: boolean;
    slots: { time: string; available: boolean }[];
    activeDrivers: { name: string; rating: number; reviewCount: number; highlight: string | null; photoUrl: string | null; completedCount: number }[];
  }> {
    const drivers = await this.driverRepository.find({ where: { status: 'APPROVED', isActive: true } });
    // isActive(활동중지) 여부와 무관하게 "이 지역을 담당하는 평가사가 존재하는가"만 먼저 판단 —
    // 전부 활동중지 상태여도 (2)는 true로 남겨서 "서비스 미제공 지역"과 "오늘은 다 쉬는 중"을 구분한다
    const allApprovedDrivers = drivers.concat(await this.driverRepository.find({ where: { status: 'APPROVED', isActive: false } }));

    let regionMatched = regionMatchDrivers(drivers, address);
    let anyDriverCoversRegion = regionMatchDrivers(allApprovedDrivers, address).length > 0;
    // 텍스트 매칭으로 아무도 못 찾으면(시/도 없이 등록된 주소) 지오코딩 폴백으로 한 번 더 —
    // tryAutoAssign()과 동일한 기준이어야 "미리보기엔 안 됐는데 실제 접수는 자동배정됨" 같은
    // 불일치가 안 생긴다.
    if (!anyDriverCoversRegion) {
      const geocoded = await geocodeAddress(address);
      if (geocoded) {
        regionMatched = regionMatchDrivers(drivers, address, geocoded);
        anyDriverCoversRegion = regionMatchDrivers(allApprovedDrivers, address, geocoded).length > 0;
      }
    }
    if (regionMatched.length === 0) {
      return {
        regionCovered: anyDriverCoversRegion,
        slots: this.PUBLIC_BOOKING_TIME_SLOTS.map(time => ({ time, available: false })),
        activeDrivers: [],
      };
    }

    const slots = await Promise.all(
      this.PUBLIC_BOOKING_TIME_SLOTS.map(async time => {
        const preferredDateTime = `${date} ${time}`;
        const scheduleOk = regionMatched.filter(d => isDriverActiveNow(d, preferredDateTime));
        if (scheduleOk.length === 0) return { time, available: false };

        const conflictChecks = await Promise.all(
          scheduleOk.map(d => this.hasScheduleConflict(d.id, preferredDateTime)),
        );
        return { time, available: conflictChecks.some(conflict => !conflict) };
      }),
    );
    // 신청 페이지에 "이 지역에 활동 중인 평가사님이 있어요" 후킹 카드용 — 실제 리뷰 평점(리뷰
    // 없으면 5점 기본)과 축약 후기 한 줄, 프로필 사진(미등록 시 null → 프론트에서 로고로 대체),
    // 누적 진단 완료 건수(전체 기간)를 붙인다(getDriverStats/getDriverHighlight 참고).
    const activeDrivers = await Promise.all(
      regionMatched.map(async d => {
        const stats = await this.reviewsService.getDriverStats(String(d.id));
        const highlight = await this.reviewsService.getDriverHighlight(String(d.id));
        const completedCount = await this.bookingRepository.count({
          where: { assignedDriverId: String(d.id), status: 'COMPLETED' },
        });
        return { name: d.name, rating: stats.average, reviewCount: stats.total, highlight, photoUrl: d.photoUrl || null, completedCount };
      }),
    );
    return { regionCovered: true, slots, activeDrivers };
  }

  // 편도 거리 기준 [준오지/오지] 분류 임계값 — 준오지는 발주사 가격협상 검토 대상,
  // 오지는 왕복 거리가 커서 사실상 항상 가격협상이 필요한 수준
  private readonly SEMI_REMOTE_KM = 25;
  private readonly REMOTE_KM = 50;

  // 접수 시점에 1회 계산해서 저장하는 거리 진단 — 배정 로직에는 전혀 관여하지 않고,
  // 대시보드에 "오지/준오지"·"긴급후보" 뱃지를 표시해 관리자가 수동으로 판단(가격협상, 긴급브로드캐스트)하도록
  // 돕는 참고 정보일 뿐이다. 자동으로 관리자메모를 쓰거나 브로드캐스트를 트리거하지 않는다.
  private async computeDistanceFlags(booking: Booking): Promise<{
    nearestDriverKm: number | null;
    remoteTier: 'semi_remote' | 'remote' | null;
    urgentCandidate: boolean;
  }> {
    const drivers = await this.driverRepository.find({ where: { status: 'APPROVED' } });
    if (drivers.length === 0) {
      return { nearestDriverKm: null, remoteTier: null, urgentCandidate: false };
    }

    let nearestDriverKm: number | null = null;
    // attachCoords()가 접수 때 지오코딩해 저장해둔 좌표를 그대로 쓴다(없을 때만 재호출).
    const coords =
      booking.lat != null && booking.lng != null
        ? { lat: booking.lat, lng: booking.lng }
        : await geocodeAddress(booking.address);
    if (coords) {
      // 배정된 진단사가 있으면(ASSIGNED/CONFIRMED/COMPLETED) "가장 가까운 진단사" 일반 스냅샷 대신
      // 실제로 방문할 그 사람 기준 거리를 쓴다 — 배정 시점 이후 다른 사람이 배정되거나 위치가
      // 바뀌면 스냅샷이 낡아져서, 실제로는 먼 진단사가 배정됐는데도 "안 멂"으로 남는 문제가 있었다.
      const assignedDriver = booking.assignedDriverId
        ? await this.driverRepository.findOne({ where: { id: Number(booking.assignedDriverId) } })
        : null;

      if (assignedDriver?.lat != null && assignedDriver?.lng != null) {
        nearestDriverKm = Math.round(distanceKm(coords.lat, coords.lng, assignedDriver.lat, assignedDriver.lng) * 10) / 10;
      } else if (!booking.assignedDriverId) {
        // 아직 배정 전(PENDING)인 건은 기존처럼 "지금 가장 가까운 활성 진단사" 추정치를 참고용으로 쓴다.
        // isActive=false거나 위치 갱신이 오래 멈춘(오래된 자리에 고정된) 진단사까지 포함되면 실제로는
        // 아무도 근처에 없는데 거리가 가짜로 가깝게 나와 오지/준오지 판정이 빠지는 문제가 있었다 —
        // 실제 배정 로직(tryAutoAssign)과 동일하게 걸러준다.
        const withLocation = drivers.filter(d => d.lat != null && d.lng != null && d.isActive && isLocationFresh(d));
        if (withLocation.length > 0) {
          const nearest = Math.min(
            ...withLocation.map(d => distanceKm(coords.lat, coords.lng, d.lat!, d.lng!)),
          );
          nearestDriverKm = Math.round(nearest * 10) / 10;
        }
      }
    }

    const remoteTier: 'semi_remote' | 'remote' | null =
      nearestDriverKm == null
        ? null
        : nearestDriverKm >= this.REMOTE_KM
          ? 'remote'
          : nearestDriverKm >= this.SEMI_REMOTE_KM
            ? 'semi_remote'
            : null;

    // 긴급후보: 방문예정일이 접수 당일(KST 기준)인데, 지역이 맞는 진단사는 있지만
    // 그중 지금 활동중(스케줄+isActive+위치신선도)인 사람이 아무도 없는 경우 —
    // 자동배정도 실패하고 일반 브로드캐스트(활동중 대상만)도 아무에게도 안 갈 수 있는 상황
    const kstToday = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const visitYmd = booking.preferredDateTime?.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    const isToday = !!visitYmd && visitYmd === kstToday;

    const regionMatched = drivers.filter(d => (d.regions ?? []).some(r => r && booking.address?.includes(r)));
    const activeMatched = regionMatched
      .filter(d => isDriverActiveNow(d, booking.preferredDateTime))
      .filter(isLocationFresh);
    const urgentCandidate = isToday && regionMatched.length > 0 && activeMatched.length === 0;

    return { nearestDriverKm, remoteTier, urgentCandidate };
  }

  // computeDistanceFlags()는 접수 시점에만 계산되던 1회성 스냅샷이라, 그 뒤로 진단사 위치가
  // 바뀌면 저장된 오지/준오지 뱃지가 낡은 값이 됐다. 배정이 다시 정해지는 시점(취소 후 재대기,
  // 관리자 재배정 등)마다 이걸 다시 불러서 그 시점 기준 최신 위치로 갱신한다.
  private async refreshDistanceFlags(booking: Booking): Promise<void> {
    try {
      const flags = await this.computeDistanceFlags(booking);
      if (flags.nearestDriverKm != null || flags.urgentCandidate) {
        await this.bookingRepository.update(booking.id, flags);
        Object.assign(booking, flags);
      }
    } catch (e) {
      console.error('❌ [거리진단 계산 실패]', (e as Error).message);
    }
  }

  // 신청 주소·가용시간에 맞는 활성 진단사를 찾아 자동배정 대상을 고른다.
  // 지역이 맞는 진단사가 아무도 없으면 null을 반환해 기존 수동배정(전체 브로드캐스트) 흐름으로 넘긴다 —
  // 엉뚱한 지역 진단사에게 억지로 배정하는 것보다 관리자가 판단하게 두는 게 안전하기 때문.
  private async tryAutoAssign(booking: Booking): Promise<{ driver: Driver | null; log: Record<string, unknown> }> {
    // isActive: false — 진단사 본인이 앱에서 "활동중지"로 꺼둔 경우(원거리 이동 중 등)
    // 근무시간(스케줄)에 걸려도 자동배정 대상에서 아예 제외
    const drivers = await this.driverRepository.find({ where: { status: 'APPROVED', isActive: true } });
    if (drivers.length === 0) {
      return { driver: null, log: { stage: 'no-active-driver', reason: '승인+활동중 상태인 진단사가 한 명도 없음', at: new Date().toISOString() } };
    }

    // 진단사가 설정한 지역(구/시 단위) 중 하나라도 신청 주소 문자열에 포함되면 매칭으로 간주.
    // 텍스트 매칭이 아무도 못 찾으면(예: "그대로 등록하기"로 시/도 없이 저장된 주소) 지오코딩
    // 폴백으로 한 번 더 시도 — 아래 거리 계산용 geocodeAddress 호출과 결과를 공유해 중복 호출 방지.
    let regionMatched = regionMatchDrivers(drivers, booking.address);
    let geocodedForRegion: Awaited<ReturnType<typeof geocodeAddress>> = null;
    if (regionMatched.length === 0) {
      geocodedForRegion = await geocodeAddress(booking.address);
      if (geocodedForRegion) regionMatched = regionMatchDrivers(drivers, booking.address, geocodedForRegion);
    }
    if (regionMatched.length === 0) {
      return {
        driver: null,
        log: {
          stage: 'no-region-match',
          reason: '담당지역이 신청 주소와 맞는 진단사가 없음',
          bookingAddress: booking.address,
          geocoded: geocodedForRegion ? { region1: geocodedForRegion.region1, region2: geocodedForRegion.region2 } : null,
          activeDriverRegions: drivers.map(d => ({ driverId: d.id, driverName: d.name, regions: d.regions ?? [] })),
          at: new Date().toISOString(),
        },
      };
    }

    // 지역은 맞는데 뒤 단계에서 조용히 걸러진 진단사 — "왜 이 사람은 후보에 없냐"는 문의가
    // 나올 때 배정근거 로그만 보고 원인을 바로 알 수 있게 기록해둔다(candidates에는 최종
    // 후보만 남으므로, 여긴 별도로 excluded에 담아 로그에 함께 저장).
    const excluded: Array<{ driverId: number; driverName: string; reason: string }> = [];

    // 근무시간·isActive를 통과해도 최근 30분간 위치 갱신이 없으면(앱 강제종료·백그라운드
    // 스로틀링 등으로 실제로 이탈했을 가능성) 자동배정 후보에서 제외
    const activeMatched = regionMatched.filter(d => {
      if (!isDriverActiveNow(d, booking.preferredDateTime)) {
        excluded.push({ driverId: d.id, driverName: d.name, reason: '방문예정시각이 근무 스케줄(요일/시간) 밖' });
        return false;
      }
      if (!isLocationFresh(d)) {
        excluded.push({ driverId: d.id, driverName: d.name, reason: '위치정보 갱신이 24시간 이상 오래됨' });
        return false;
      }
      return true;
    });
    if (activeMatched.length === 0) {
      return {
        driver: null,
        log: {
          stage: 'no-active-in-schedule',
          reason: '담당지역은 맞지만 방문예정시각에 근무 중인 진단사가 없음',
          bookingAddress: booking.address,
          excluded,
          at: new Date().toISOString(),
        },
      };
    }

    // 같은 진단사가 같은 날 방문예정시각이 너무 가까운(MIN_SLOT_GAP_MINUTES 이내) 건을 동시에
    // 뛸 수 없으므로, 이미 그 시간대 근처에 배정된 건이 있는 진단사는 이 슬롯 후보에서 제외
    const conflictChecks = await Promise.all(
      activeMatched.map(async d => ({
        driver: d,
        conflict: await this.hasScheduleConflict(d.id, booking.preferredDateTime),
      })),
    );
    conflictChecks.forEach(c => {
      if (c.conflict) {
        excluded.push({
          driverId: c.driver.id,
          driverName: c.driver.name,
          reason: `같은 날 다른 배정건과 방문시각이 ${this.MIN_SLOT_GAP_MINUTES}분 이내로 겹침(스케줄 충돌)`,
        });
      }
    });
    const slotFree = conflictChecks.filter(c => !c.conflict).map(c => c.driver);
    if (slotFree.length === 0) {
      return {
        driver: null,
        log: {
          stage: 'all-slot-conflict',
          reason: '후보 전원이 같은 날 다른 배정건과 방문시각이 겹침',
          bookingAddress: booking.address,
          excluded,
          at: new Date().toISOString(),
        },
      };
    }

    // 로드밸런싱 기준 배정건수는 "접수(생성)된 날짜"가 아니라 "방문예정일" 기준으로 셈 —
    // 접수일 기준이면 오늘 접수됐지만 방문일이 제각각인 예약들이 뒤섞여서, 실제로 그 방문일에
    // 얼마나 바쁜지가 아니라 "오늘 접수량"으로 분산시키는 꼴이 됨. setHours(0,0,0,0)도 서버
    // 로컬 타임존(UTC) 자정 기준이라 한국 자정과 9시간 어긋나서, KST 자정을 UTC로 환산해 사용.
    const visitDatePart = booking.preferredDateTime?.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const kstMidnight = new Date(Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate()));
    const todayStart = new Date(kstMidnight.getTime() - 9 * 60 * 60 * 1000);
    // 진단사가 미배정 건을 앱에서 직접 셀프클레임(assignSource: 'self')한 건은 로드밸런싱
    // 집계에서 제외한다 — 자동배정 몫을 나눠 갖는 게 아니라 본인이 직접 더 잡은 것이므로,
    // 이걸 카운트에 넣으면 적극적으로 잡은 진단사가 오히려 다음 자동배정에서 불리해진다.
    // 자동배정 건을 관리자가 다른 진단사에게 수동으로 넘긴 경우, 원래 받았던 진단사에게
    // 7일간 +1 가상 건수 페널티가 붙어있을 수 있다(assign() 참고) — 실제 건수에 더해서 비교한다.
    const countFor = async (driverId: number) => {
      const rows = visitDatePart
        ? await this.bookingRepository.find({
            where: {
              assignedDriverId: String(driverId),
              status: In(['ASSIGNED', 'CONFIRMED', 'COMPLETED']),
              preferredDateTime: Like(`${visitDatePart}%`),
            },
            select: ['id', 'assignSource', 'bundleKey'],
          })
        // 방문예정일 파싱 실패 시(형식 이상·미입력) 접수일 기준으로 폴백
        : await this.bookingRepository.find({
            where: { assignedDriverId: String(driverId), createdAt: MoreThanOrEqual(todayStart) },
            select: ['id', 'assignSource', 'bundleKey'],
          });
      // 묶음 진단은 한 장소에서 이어서 보는 거라 이동 부담이 1건분이다 — 3대를 3건으로 세면
      // 묶음을 받은 평가사가 그날 다른 건을 못 받게 되므로 묶음 하나를 1건으로 센다.
      const real = countBundles(rows.filter(r => r.assignSource !== 'self'));
      const penalty = await this.assignmentPenaltyRepository.count({
        where: { driverId: String(driverId), type: 'penalty', expiresAt: MoreThanOrEqual(new Date()) },
      });
      // 슈퍼관리자가 수동으로 부여하는 우대 — 로드밸런싱 집계에서 가상 건수를 빼줘서 우선순위를 높인다
      const advantage = await this.assignmentPenaltyRepository.count({
        where: { driverId: String(driverId), type: 'advantage', expiresAt: MoreThanOrEqual(new Date()) },
      });
      return { real, penalty, advantage, total: real + penalty - advantage };
    };

    // 거리 계산 가능하면: 제일 가까운 사람 기준 +15km(왕복 30km, 준오지 기준의 절반) 이내에 있는
    // "가까운 편" 진단사들끼리는 거리보다 해당 방문예정일 배정건수가 적은 사람을 우선 — 한 명한테 쏠리는 것 방지.
    // 그 반경 밖은 굳이 균등 배정 명목으로 멀리 보낼 이유가 없으니 그냥 거리순.
    const NEARBY_RADIUS_KM = 15;
    const coords = geocodedForRegion ?? await geocodeAddress(booking.address);
    const withLocation = slotFree.filter(d => d.lat != null && d.lng != null);
    if (coords && withLocation.length > 0) {
      const ranked = withLocation
        .map(d => ({ driver: d, km: distanceKm(coords.lat, coords.lng, d.lat!, d.lng!) }))
        .sort((a, b) => a.km - b.km);

      const nearestKm = ranked[0].km;
      const nearbyCandidates = ranked.filter(r => r.km <= nearestKm + NEARBY_RADIUS_KM);
      const withCounts = await Promise.all(
        nearbyCandidates.map(async r => ({ ...r, count: await countFor(r.driver.id) })),
      );
      withCounts.sort((a, b) => a.count.total - b.count.total || a.km - b.km);

      const candidateLog = withCounts.map(({ driver, km, count }) => ({
        driverId: driver.id,
        driverName: driver.name,
        km: Math.round(km * 10) / 10,
        todayCount: count.total,
        rawCount: count.real,
        penaltyCount: count.penalty,
        advantageCount: count.advantage,
        maxDailyBookings: driver.maxDailyBookings ?? 5,
        atCap: count.total >= (driver.maxDailyBookings ?? 5),
      }));

      for (const { driver, count } of withCounts) {
        if (count.total < (driver.maxDailyBookings ?? 5)) {
          return {
            driver,
            log: {
              bookingAddress: booking.address,
              bookingCoords: coords,
              nearestKm: Math.round(nearestKm * 10) / 10,
              radiusKm: NEARBY_RADIUS_KM,
              candidates: candidateLog,
              excluded,
              chosenDriverId: driver.id,
              chosenDriverName: driver.name,
              reason: '반경 내 후보 중 방문예정일 배정건수가 가장 적음(동률 시 거리순)',
              assignedAt: new Date().toISOString(),
            },
          };
        }
      }
      // 인근 후보 전원 마감이어도 그중 제일 가까운 사람에게 배정
      return {
        driver: ranked[0].driver,
        log: {
          bookingAddress: booking.address,
          bookingCoords: coords,
          nearestKm: Math.round(nearestKm * 10) / 10,
          radiusKm: NEARBY_RADIUS_KM,
          candidates: candidateLog,
          excluded,
          chosenDriverId: ranked[0].driver.id,
          chosenDriverName: ranked[0].driver.name,
          reason: '반경 내 후보 전원이 해당 방문예정일 최대 배정건수 도달 — 그중 가장 가까운 사람에게 배정',
          assignedAt: new Date().toISOString(),
        },
      };
    }

    // 거리 계산이 안 되면(지오코딩 실패·위치정보 없음) 방문예정일 배정건수가 가장 적은 사람 우선
    const counts = await Promise.all(
      slotFree.map(async d => ({ driver: d, count: await countFor(d.id) })),
    );
    counts.sort((a, b) => a.count.total - b.count.total);
    const picked = counts[0];
    if (!picked) {
      return {
        driver: null,
        log: { stage: 'no-candidate', reason: '최종 후보 계산 결과가 비어 있음', bookingAddress: booking.address, excluded, at: new Date().toISOString() },
      };
    }
    return {
      driver: picked.driver,
      log: {
        bookingAddress: booking.address,
        bookingCoords: null,
        candidates: counts.map(({ driver, count }) => ({
          driverId: driver.id,
          driverName: driver.name,
          km: null,
          todayCount: count.total,
          rawCount: count.real,
          penaltyCount: count.penalty,
        })),
        excluded,
        chosenDriverId: picked.driver.id,
        chosenDriverName: picked.driver.name,
        reason: '주소 좌표 변환 실패 또는 위치정보 있는 후보 없음 — 방문예정일 배정건수만으로 비교',
        assignedAt: new Date().toISOString(),
      },
    };
  }

  async findByDriver(driverId: string) {
    const bookings = await this.bookingRepository.find({
      where: { assignedDriverId: driverId },
      order: { createdAt: 'DESC' },
    });
    return this.attachExportBadge(bookings);
  }

  // datrade처럼 "수출전용"으로 표시해둔 발주사(source) 건은 진단사 앱에 "수출건" 뱃지를
  // 붙이고 진단 화면에 수출용 영상 촬영 슬롯을 노출한다 — source의 company를 뽑아서
  // 수출전용 관리자 계정 목록과 대조. findAll()/findByDriver() 양쪽에서 공용으로 씀.
  private async attachExportBadge<T extends { source?: string | null }>(bookings: T[]): Promise<(T & { isExportBooking: boolean })[]> {
    const exportAdmins = await this.userRepository.find({ where: { role: 'admin', isExportOnly: true } });
    const exportCompanies = new Set(exportAdmins.map((a) => a.company).filter(Boolean));

    return bookings.map((b) => {
      const company = b.source?.startsWith('self-') ? b.source.slice(5) : b.source;
      return { ...b, isExportBooking: !!company && exportCompanies.has(company) };
    });
  }

  // 발주사 관리 탭에서 씀 — 실제로 접수가 들어오고 있는 source(발주사 코드) 중에
  // 아직 관리자 계정(User role='admin', company=X)이 없어서 그 발주사가 대시보드에
  // 로그인해도 볼 수 없는 상태인 것들만 골라서 보여준다. KNOWN_B2C_SOURCES(SNS 등
  // 발주사 코드가 아닌 값)는 애초에 대상이 아니라 제외하고, self-{company} 접두사는
  // 원래 회사코드로 합쳐서 집계한다.
  async findUnregisteredSources(): Promise<{ source: string; count: number }[]> {
    const rows = await this.bookingRepository
      .createQueryBuilder('b')
      .select('b.source', 'source')
      .addSelect('COUNT(*)', 'count')
      .groupBy('b.source')
      .getRawMany<{ source: string | null; count: string }>();

    const counted = new Map<string, number>();
    for (const row of rows) {
      if (!row.source || KNOWN_B2C_SOURCES.has(row.source)) continue;
      const company = row.source.startsWith('self-') ? row.source.slice(5) : row.source;
      if (KNOWN_B2C_SOURCES.has(company)) continue;
      counted.set(company, (counted.get(company) ?? 0) + Number(row.count));
    }

    const admins = await this.userRepository.find({ where: { role: 'admin' } });
    const registered = new Set(admins.map((a) => a.company).filter(Boolean));

    return [...counted.entries()]
      .filter(([company]) => !registered.has(company))
      .map(([source, count]) => ({ source, count }))
      .sort((a, b) => b.count - a.count);
  }

  // 파트너패널(발주사 전용 관리페이지) 제안 자격 확인용 — 발주사를 거치지 않고
  // 개별(B2C)로 신청해서 완료까지 간 건수만 센다. 전화번호는 접수자(contact) 또는
  // 실소유주(customerContact) 어느 쪽으로 남았어도 매칭되게 둘 다 확인.
  async countIndividualCompletedByPhone(phone: string): Promise<number> {
    const clean = phone.replace(/[^0-9]/g, '');
    if (!clean) return 0;

    // 파트너패널 QA 테스트 계정 — 실제 개별건수와 무관하게 항상 자격 충족으로 보이게(요청에 의함)
    if (clean === '01022856017') return 10;

    return this.bookingRepository.count({
      where: [
        { contact: clean, status: 'COMPLETED', source: In([...KNOWN_B2C_SOURCES]) },
        { customerContact: clean, status: 'COMPLETED', source: In([...KNOWN_B2C_SOURCES]) },
      ],
    });
  }

  // 간편신청 폼에서 딜러 이름을 치면 지난 접수에서 쓰던 연락처를 찾아준다.
  // 같은 딜러가 반복해서 접수하는데 매번 번호를 찾아 입력해야 해서 만든 기능이라,
  // 별도 딜러 명부를 두지 않고 이미 쌓인 접수 기록(dealerName+contact)을 그대로 쓴다.
  // 발주사별로 분리해서 다른 발주사 딜러 연락처가 섞이지 않게 한다.
  async suggestDealers(source: string, q: string): Promise<{ dealerName: string; contact: string; count: number }[]> {
    const keyword = (q || '').trim();
    if (!source || keyword.length < 1) return [];

    const rows = await this.bookingRepository.find({
      where: { source, dealerName: Like(`%${keyword}%`) },
      select: ['dealerName', 'contact', 'createdAt'],
      order: { createdAt: 'DESC' },
      take: 500,
    });

    // 같은 딜러가 여러 번 접수했으면 하나로 묶고, 자주 쓴 순 → 최근 순으로 정렬한다.
    //
    // 폼에서 딜러 연락처가 선택 항목이라 번호 없이 들어온 접수가 적지 않다. 그런 이름도
    // 후보에는 올리고(화면엔 "번호 없음"으로 보인다), 나중에 같은 이름으로 번호가 한 번이라도
    // 들어오면 그때부터 번호 있는 항목이 대신 뜨고 번호 없이 접수했던 횟수도 거기에 합산된다 —
    // 별도 등록 절차 없이 접수 기록만으로 저절로 채워진다.
    type Entry = { dealerName: string; contact: string; count: number; last: Date };
    const byName = new Map<
      string,
      { withContact: Map<string, Entry>; blank: { count: number; last: Date } | null }
    >();
    for (const r of rows) {
      const name = (r.dealerName || '').trim();
      if (!name) continue;
      const contact = (r.contact || '').replace(/[^0-9]/g, '');
      let g = byName.get(name);
      if (!g) {
        g = { withContact: new Map(), blank: null };
        byName.set(name, g);
      }
      if (contact) {
        const prev = g.withContact.get(contact);
        if (prev) {
          prev.count += 1;
          if (r.createdAt > prev.last) prev.last = r.createdAt;
        } else {
          g.withContact.set(contact, { dealerName: name, contact, count: 1, last: r.createdAt });
        }
      } else if (g.blank) {
        g.blank.count += 1;
        if (r.createdAt > g.blank.last) g.blank.last = r.createdAt;
      } else {
        g.blank = { count: 1, last: r.createdAt };
      }
    }

    const entries: Entry[] = [];
    for (const [name, g] of byName) {
      if (g.withContact.size === 0) {
        // 번호가 한 번도 안 들어온 딜러 — 이름만 채워주고 번호는 직접 입력하게 둔다.
        entries.push({
          dealerName: name,
          contact: '',
          count: g.blank?.count ?? 0,
          last: g.blank?.last ?? new Date(0),
        });
        continue;
      }
      const list = [...g.withContact.values()];
      // 번호가 하나뿐이면 번호 없이 들어왔던 접수도 같은 딜러로 보고 횟수에 더한다.
      if (list.length === 1 && g.blank) {
        list[0].count += g.blank.count;
        if (g.blank.last > list[0].last) list[0].last = g.blank.last;
      }
      entries.push(...list);
    }

    return entries
      .sort(
        (a, b) =>
          // 번호가 있는 후보가 먼저 — 번호를 찾는 게 이 기능의 목적이다.
          Number(!!b.contact) - Number(!!a.contact) ||
          b.count - a.count ||
          b.last.getTime() - a.last.getTime(),
      )
      .slice(0, 8)
      .map(({ dealerName, contact, count }) => ({ dealerName, contact, count }));
  }

  // 애니원모터스 "등록증 전송 대기" 메뉴 옆 숫자 — 등록증 사진은 저장했는데 딜러·고객 누구에게도
  // 아직 안 보낸 건 수. 대시보드 예약목록의 registrationPending 필터·초록 버튼과 같은 기준이어야
  // 숫자와 목록 건수가 어긋나지 않는다. 메뉴가 화면 이동 때마다 부르므로 개수만 센다.
  async countRegistrationPending(source: string): Promise<{ count: number }> {
    if (!source) return { count: 0 };
    const count = await this.bookingRepository
      .createQueryBuilder('b')
      .where('b.source = :source', { source })
      .andWhere('b.transferredRegistrationUrl IS NOT NULL')
      .andWhere("b.transferredRegistrationUrl != ''")
      .andWhere('b.registrationSentToDealerAt IS NULL')
      .andWhere('b.registrationSentToCustomerAt IS NULL')
      .andWhere('b.status != :cancelled', { cancelled: 'CANCELLED' })
      .getCount();
    return { count };
  }

  // 진단사 앱이 "예약 요청" 탭을 열어둔 동안 짧은 주기로 부르는 초경량 폴링용 —
  // 대기건 목록의 지문(개수·최대 id·최근 수정시각)만 돌려준다. 앱은 이 값이 직전과
  // 달라졌을 때만 무거운 /list를 다시 부르므로, 새 접수가 뜨는 데 새로고침이 필요 없으면서도
  // 데이터 사용량은 거의 늘지 않는다. 라운딩 요청 건도 같은 탭에 뜨므로 함께 센다.
  async getRequestPulse(): Promise<{ count: number; maxId: number; maxUpdatedAt: string | null }> {
    const raw = await this.bookingRepository
      .createQueryBuilder('b')
      .select('COUNT(b.id)', 'cnt')
      .addSelect('MAX(b.id)', 'maxId')
      .addSelect('MAX(b.updatedAt)', 'maxUpdatedAt')
      .where('b.status = :pending', { pending: 'PENDING' })
      .orWhere('b.roundingRequested = :yes', { yes: true })
      .getRawOne<{ cnt: string; maxId: string | null; maxUpdatedAt: Date | string | null }>();

    return {
      count: Number(raw?.cnt ?? 0),
      maxId: Number(raw?.maxId ?? 0),
      maxUpdatedAt: raw?.maxUpdatedAt ? new Date(raw.maxUpdatedAt).toISOString() : null,
    };
  }

  // includeSelf 없이 source 미지정으로 조회하면(ChavatarApp의 전체 목록 조회가 바로 이 경우)
  // 자체 신청(self-{company}) 건은 기본적으로 제외됨 — 진단사가 방문할 필요 없는 건이
  // 앱 어느 화면에도 노출되지 않게 하기 위함(구버전 앱도 소급 적용됨). source를 명시하면
  // 정확히 일치하는 것만 가져오므로 이 필터와 무관 — "자체 진단 목록" 탭은 source에
  // "self-{company}"를 그대로 넘겨서 조회하니 영향 없음.
  // 묶음 크기를 목록에 붙인다. 대시보드 정산·예약목록, 앱 목록·정산내역이 각자 묶음을
  // 다시 세면 기준이 어긋나므로(=평가사에게 보이는 금액과 실지급액이 달라진다) 서버가
  // 한 번만 세서 내려준다. 크기가 2 이상이면 오지/긴급 할증을 적용하지 않는다.
  //
  // 목록이 발주사·연락처로 걸러져 있어도 값이 흔들리지 않게, 화면에 보이는 행이 아니라
  // DB의 묶음 전체를 다시 읽어서 센다. 취소된 건은 같이 갈 일이 없으니 크기에서 뺀다.
  private async attachBundleInfo<T extends Booking>(
    rows: T[],
  ): Promise<(T & { bundleSize?: number })[]> {
    const keys = [...new Set(rows.map(r => r.bundleKey).filter((k): k is string => !!k))];
    if (keys.length === 0) return rows.map(r => ({ ...r, bundleSize: 1 }));

    const members = await this.bookingRepository.find({
      where: { bundleKey: In(keys) },
      select: ['id', 'bundleKey', 'status'],
    });
    const sizeByKey = new Map<string, number>();
    for (const m of members) {
      if (m.status === 'CANCELLED') continue;
      const key = m.bundleKey as string;
      sizeByKey.set(key, (sizeByKey.get(key) ?? 0) + 1);
    }

    return rows.map(r => ({
      ...r,
      bundleSize: r.bundleKey ? sizeByKey.get(r.bundleKey) ?? 1 : 1,
    }));
  }

  async findAll(source?: string, includeSelf = false, contact?: string): Promise<(Booking & { carHash?: string | null; firstCompletedAt?: Date | null; bundleSize?: number })[]> {
    const bookings = await this.bookingRepository.find({
      where: {
        ...(source ? { source } : {}),
        ...(contact ? { contact } : {}),
      },
      order: { createdAt: 'DESC' },
    });
    const visible = (!source && !includeSelf)
      ? bookings.filter(b => !b.source?.startsWith('self-'))
      : bookings;

    const completedIds = visible.filter(b => b.status === 'COMPLETED').map(b => b.id);
    if (completedIds.length === 0) return this.attachBundleInfo(await this.attachExportBadge(visible));

    const inspections = await this.inspectionRepository.find({
      where: { bookingId: In(completedIds) },
      select: ['bookingId', 'carHash', 'firstCompletedAt'],
    });
    const hashMap = new Map(inspections.map(i => [i.bookingId, i.carHash]));
    const firstCompletedMap = new Map(inspections.map(i => [i.bookingId, i.firstCompletedAt]));

    return this.attachBundleInfo(await this.attachExportBadge(visible.map(b => ({
      ...b,
      carHash: hashMap.get(b.id) ?? null,
      firstCompletedAt: firstCompletedMap.get(b.id) ?? null,
    }))));
  }

  /*
    이력에 남길 항목.

    전부 남기지 않는다 — 메모 한 글자까지 쌓으면 정작 중요한 배정·일정 변경이 묻힌다.
    "나중에 왜 그랬는지 되짚게 되는 것"만 고른다.
  */
  private static readonly TRACKED_FIELDS: { key: keyof Booking; label: string }[] = [
    { key: 'status', label: 'status' },
    { key: 'assignedDriverName', label: 'assignedDriver' },
    { key: 'preferredDateTime', label: 'preferredDateTime' },
    { key: 'unconfirmed', label: 'unconfirmed' },
  ];

  private snapshot(booking: Booking): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const f of BookingsService.TRACKED_FIELDS) {
      const v = booking[f.key] as unknown;
      out[f.label] = v === null || v === undefined || v === '' ? null : String(v);
    }
    return out;
  }

  /**
   * 바뀐 항목만 골라 이력에 적는다.
   *
   * ⚠ 실패해도 던지지 않는다. 이력을 못 남겼다고 배정·일정 변경 자체가 실패하면
   *   본말이 뒤집힌다 — 기록은 거들 뿐이다.
   */
  private async recordChanges(
    bookingId: number,
    before: Record<string, string | null>,
    after: Record<string, string | null>,
    actor?: string | null,
    reason?: string | null,
  ): Promise<void> {
    try {
      const rows = BookingsService.TRACKED_FIELDS
        .filter((f) => before[f.label] !== after[f.label])
        .map((f) => ({
          bookingId,
          field: f.label,
          beforeValue: before[f.label]?.slice(0, 255) ?? null,
          afterValue: after[f.label]?.slice(0, 255) ?? null,
          actor: actor?.slice(0, 80) ?? null,
          reason: reason?.slice(0, 255) ?? null,
        }));
      if (rows.length > 0) await this.changeLogRepository.save(rows);
    } catch (e) {
      // 이 클래스엔 Logger 가 없다 — 콘솔로 남긴다. 조용히 삼키면 기록이 안 쌓이는 걸 영영 모른다.
      console.warn(`변경 이력 기록 실패 (예약 ${bookingId}) — ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 예약의 변경 이력 — 최근 것이 위로. */
  async findChangeLogs(bookingId: number): Promise<BookingChangeLog[]> {
    return this.changeLogRepository.find({
      where: { bookingId },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 100,
    });
  }

  /**
   * 접수 건을 고친다.
   *
   * 몸통은 updateInner 에 있다. 여기서 껍데기를 한 겹 두른 이유 —
   * 몸통에 돌아가는 자리(return)가 다섯 군데(취소 네 갈래 + 일반)라, 바뀐 내용을
   * 알리는 코드를 그 안에 넣으면 다섯 번 적어야 하고 한 군데는 반드시 빠진다.
   * 앞뒤를 여기서 한 번만 견주면 어느 길로 나가도 같이 걸린다.
   *
   * 평가사가 차주와 시간을 조율하는 일이 접수 뒤에 생긴다. 상사는 맡겨 둔 차가
   * 언제 가는지 모른 채로 차주에게 다른 시간을 말하게 되는데, 그게 제일 나쁘다.
   */
  async update(
    id: number,
    updateData: Parameters<BookingsService['updateInner']>[1],
  ): Promise<Booking> {
    // 고치기 전 모습. 기본키 한 번 더 읽는 값이다 — 앞뒤를 견주려면 어차피 필요하다.
    const before = await this.bookingRepository.findOneBy({ id });
    const after = await this.updateInner(id, updateData);
    // 알림이 저장을 막으면 안 된다. 바뀐 게 없으면 저쪽에서 알아서 안 보낸다.
    notifyBizChange(before, after).catch(() => undefined);
    return after;
  }

  private async updateInner(
    id: number,
    updateData: Partial<Booking> & {
      cancelReason?: string;
      cancelledByDriver?: boolean;
      // 앱 취소 화면에서 "판매자가 요청한 시간"을 고른 경우에만 들어온다.
      requestedDateTime?: string;
      // 판매자 노쇼일 때 앱이 즉석 촬영한 증빙 사진(URL + 촬영 시각·좌표).
      noshowProof?: { url: string; takenAt: string; lat?: number | null; lng?: number | null }[];
      // 대시보드에서 취소했을 때 그 관리자 로그인 아이디 — 취소 로그에 누가 했는지 남긴다.
      adminLogin?: string;
    },
  ): Promise<Booking> {
    const booking = await this.bookingRepository.findOneBy({ id });

    if (!booking) {
      throw new NotFoundException(`ID ${id}번에 해당하는 내역을 찾을 수 없습니다.`);
    }

    // ── 진단사가 예약 취소한 경우: 로그 기록 + 사유별 분기 ──
    // 고객 사유("판매자의 예약 취소")는 고객이 서비스 자체를 원하지 않는 것이므로
    // 다른 진단사에게 넘길 필요 없이 그대로 취소 종료. 진단사 사정/노쇼는 다른
    // 진단사가 대신 가야 하므로 기존대로 PENDING 복원해서 재배정 대상이 되게 한다.
    // ── 관리자가 대시보드에서 취소한 경우: 누가 취소했는지 로그로 남긴다 ──
    // 전엔 진단사 취소만 로그가 남아서, 관리자가 취소한 건은 나중에 "왜 취소됐지?"를
    // 되짚을 방법이 없었다. 이미 취소된 건을 다시 저장하는 경우는 중복으로 안 쌓는다.
    if (
      updateData.status === 'CANCELLED' &&
      !updateData.cancelledByDriver &&
      booking.status !== 'CANCELLED'
    ) {
      try {
        await this.cancelLogRepository.save({
          cancelledBy: 'admin',
          adminLogin: updateData.adminLogin || null,
          // 배정돼 있던 건이면 그때 담당이던 평가사도 참고용으로 남긴다
          driverId: booking.assignedDriverId || null,
          driverName: booking.assignedDriverName || null,
          bookingId: booking.id,
          carNumber: booking.carNumber,
          carOwner: booking.carOwner,
          cancelReason: updateData.cancelReason || '',
        });
      } catch (e) {
        // 로그 저장이 실패해도 취소 처리 자체는 막지 않는다
        console.error('[관리자 취소 로그 저장 실패]', e instanceof Error ? e.message : e);
      }

      // 배정돼 있던 평가사에게 취소를 알린다 — 이게 없으면 평가사는 모르고 현장에 간다.
      // 사유를 본문에 같이 넣는다(앱을 열어보지 않고도 왜 취소됐는지 알 수 있게).
      // 채널은 "예약 정보 수정"을 쓴다 — 배정 알림음("배정되었습니다")이 나면 안 된다.
      if (booking.assignedDriverId) {
        try {
          const driver = await this.driverRepository.findOne({
            where: { id: Number(booking.assignedDriverId) },
          });
          if (driver?.pushToken) {
            const reason = (updateData.cancelReason || '').trim();
            await this.notificationsService.sendPush(
              driver.pushToken,
              '배정된 진단건이 취소되었습니다',
              `${booking.carOwner ?? ''} · ${booking.carNumber ?? ''}` +
                (reason ? `\n사유: ${reason}` : ''),
              { bookingId: booking.id, type: 'cancelled' },
              PUSH_CHANNEL_BOOKING_UPDATED,
            );
          }
        } catch (e) {
          // 알림 실패로 취소 처리를 막지 않는다
          console.error('[관리자 취소 알림 실패]', e instanceof Error ? e.message : e);
        }
      }
    }

    if (updateData.status === 'CANCELLED' && updateData.cancelledByDriver) {
      const prevDriverId = booking.assignedDriverId;
      const prevDriverName = booking.assignedDriverName;
      const cancelReason = updateData.cancelReason || '';

      // 취소 로그 저장 — 노쇼 증빙이 함께 왔으면 예약 시각·주소와 대조한 결과도 같이 남긴다.
      // 판정은 관리자가 헛걸음 보상을 결정할 때 보는 참고자료이고, 여기서 보상을 막지는 않는다.
      if (prevDriverId) {
        const proof = updateData.noshowProof?.length ? updateData.noshowProof : null;
        const judged = proof ? await this.judgeNoshowProof(booking, proof) : null;
        if (judged) {
          console.log(
            `📷 [노쇼 증빙] ${booking.carNumber} ${prevDriverName} → ${judged.verdict} ` +
              `(예약시각 ${judged.minutesDiff ?? '?'}분, 방문지 ${judged.distanceKm ?? '?'}km)`,
          );
        }
        await this.cancelLogRepository.save({
          driverId: prevDriverId,
          driverName: prevDriverName || '',
          bookingId: booking.id,
          carNumber: booking.carNumber,
          carOwner: booking.carOwner,
          cancelReason,
          noshowProof: proof,
          proofVerdict: judged?.verdict ?? null,
          proofMinutesDiff: judged?.minutesDiff ?? null,
          proofDistanceKm: judged?.distanceKm ?? null,
        });
      }

      const isCustomerReason = cancelReason === '판매자의 예약 취소';
      if (isCustomerReason) {
        // "판매자의 예약 취소"는 진단사 잘못이 아닌 정당한 취소가 많아서(고객 변심 등),
        // 본인 활성시간 안이었다는 이유만으로 매번 바로 페널티를 주지 않는다 — 같은 사유로
        // CANCEL_PENALTY_THRESHOLD회(3회) 누적됐을 때만 페널티를 부과한다(악용 방지 최소선은 유지).
        // 활성시간 밖(=정말 못 갔을 시간)이면 누적 횟수와 무관하게 항상 페널티 없이 재배정.
        const driver = prevDriverId
          ? await this.driverRepository.findOne({ where: { id: Number(prevDriverId) } })
          : null;
        // 판매자가 새 시간을 요청했다면 그 시간 기준으로 판정한다.
        // 원래 예약시간으로 판정하면 의미가 없다 — 자동배정은 애초에 진단사 활동시간 안인
        // 건만 배정하므로 항상 "갈 수 있었다"가 나와서, 면제 조항이 발동할 수가 없었다.
        const judgeDateTime = updateData.requestedDateTime || booking.preferredDateTime;
        const wasWithinOwnSchedule = driver ? isDriverActiveNow(driver, judgeDateTime) : false;
        // 요청 시간이 있으면 예약도 그 시간으로 옮긴다 — 재배정될 때 다음 진단사가
        // 판매자가 원하는 시간으로 보게 된다.
        if (updateData.requestedDateTime) booking.preferredDateTime = updateData.requestedDateTime;

        if (wasWithinOwnSchedule && prevDriverId) {
          const CANCEL_PENALTY_THRESHOLD = 3;
          const reasonCancelCount = await this.cancelLogRepository.count({
            where: { driverId: prevDriverId, cancelReason },
          });
          if (reasonCancelCount >= CANCEL_PENALTY_THRESHOLD) {
            await this.assignmentPenaltyRepository.save({
              driverId: prevDriverId,
              bookingId: booking.id,
              reason: `${cancelReason} (${reasonCancelCount}회 누적)`,
              expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            });
          }
          // 재배정 없이 취소 종료
          booking.status = 'CANCELLED';
          booking.assignedDriverId = null;
          booking.assignedDriverName = null;
          booking.cancelledByDriverAt = new Date();
          const savedCancelled = await this.bookingRepository.save(booking);
          this.notifyBookingCancelled(savedCancelled, prevDriverName, cancelReason);
          return savedCancelled;
        }

        // 본인 활성시간 밖이라 정말 못 가는 경우 — 페널티 없이 재배정 대상(PENDING)으로만 돌리고,
        // 나머지 사유들과 동일하게 관리자가 대시보드에서 수동배정/브로드캐스트로 처리하게 둔다.
        booking.status = 'PENDING';
        booking.assignedDriverId = null;
        booking.assignedDriverName = null;
        booking.cancelledByDriverAt = new Date();
        const savedCustomerCancel = await this.bookingRepository.save(booking);
        await this.refreshDistanceFlags(savedCustomerCancel);
        this.notifyBookingUnassigned(savedCustomerCancel, prevDriverName, cancelReason);
        return savedCustomerCancel;
      }

      // 페널티는 "진단사 사정"(순수 진단사 귀책)만 대상 — 판매자가 현장에 없었던 경우(노쇼)는
      // 진단사 잘못이 아니므로 페널티 없이 재배정 대상으로만 돌린다.
      const isDriverFaultReason = cancelReason === '진단사 사정';
      if (isDriverFaultReason && prevDriverId) {
        await this.assignmentPenaltyRepository.save({
          driverId: prevDriverId,
          bookingId: booking.id,
          reason: cancelReason || null,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
      }

      // PENDING 복원 + 진단사 정보 초기화 (관리자 수동배정/브로드캐스트 대상)
      booking.status = 'PENDING';
      booking.assignedDriverId = null;
      booking.assignedDriverName = null;
      booking.cancelledByDriverAt = new Date();
      const savedCancel = await this.bookingRepository.save(booking);
      await this.refreshDistanceFlags(savedCancel);
      this.notifyBookingUnassigned(savedCancel, prevDriverName, cancelReason);
      return savedCancel;
    }

    // ── 관리자가 배정 초기화 (unassign) ──
    if (updateData.status === 'PENDING' && 'assignedDriverId' in updateData && !updateData.assignedDriverId) {
      booking.status = 'PENDING';
      booking.assignedDriverId = null;
      booking.assignedDriverName = null;
      booking.cancelledByDriverAt = null;
      const savedUnassign = await this.bookingRepository.save(booking);
      await this.refreshDistanceFlags(savedUnassign);
      return savedUnassign;
    }

    // ── 진단사 앱 "예약 요청" 탭 "내 담당으로 확정하기"(셀프클레임) ──
    // handleClaim()이 보내는 시그니처(PENDING → status:CONFIRMED + assignedDriverId)만 여기 해당.
    // 반드시 원자적 UPDATE로 처리해야 함 — 예전엔 위 823행에서 findOneBy로 읽은 뒤 메모리에서
    // 상태를 바꿔 save()하는 read-then-write였는데, 두 진단사가 거의 동시에 눌렀을 때 두 요청
    // 모두 "아직 미배정"으로 읽어버리고 나중에 커밋되는 쪽이 이기는(last-write-wins) 레이스
    // 컨디션이 있었다(실제 발생: 먼저 누른 진단사 배정이 나중에 누른 진단사로 뒤바뀜). 선착순이
    // 진단사 책임(현장 방문 의무) 소재를 가르는 구조라 이 순서는 정확해야 한다 — WHERE절에
    // "아직 미배정" 조건을 걸어서 DB 행 잠금으로 동시성을 보장한다(둘 중 먼저 커밋된 UPDATE만
    // affected=1, 나머지는 0으로 자동 실패).
    if (updateData.status === 'CONFIRMED' && updateData.assignedDriverId) {
      const claimResult = await this.bookingRepository
        .createQueryBuilder()
        .update(Booking)
        .set({
          status: 'ASSIGNED',
          assignedDriverId: updateData.assignedDriverId,
          assignedDriverName: updateData.assignedDriverName,
          assignSource: 'self',
          assignedAt: new Date(),
          cancelledByDriverAt: null,
        })
        .where('id = :id', { id })
        .andWhere('status = :pending', { pending: 'PENDING' })
        .andWhere('assignedDriverId IS NULL')
        .execute();

      if (claimResult.affected === 0) {
        // 진 쪽에게는 "누가 먼저 가져갔는지"까지 알려줘야 앱에서 그냥 실패로 보이지 않고
        // 책임 소재(선착순)가 납득이 된다 — 실패 원인을 다시 읽어서 문구를 만든다.
        const current = await this.bookingRepository.findOneBy({ id });
        if (!current) throw new NotFoundException(`ID ${id}번에 해당하는 내역을 찾을 수 없습니다.`);
        if (String(current.assignedDriverId) === String(updateData.assignedDriverId)) {
          // 같은 진단사가 두 번 눌렀거나(더블탭) 응답이 늦어 재시도한 경우 — 실패가 아니다
          return current;
        }
        const owner = current.assignedDriverName || '다른 진단사';
        console.warn(
          `⚔️ [셀프클레임 경합] #${id} ${current.carNumber} — 요청자 ${updateData.assignedDriverName}(${updateData.assignedDriverId}) 실패, 선점자 ${owner}(${current.assignedDriverId}) status=${current.status}`,
        );
        throw new ConflictException(
          current.assignedDriverId
            ? `이미 ${owner} 평가사님이 먼저 확정한 건입니다.`
            : '지금은 확정할 수 없는 상태의 예약입니다. 목록을 새로고침해주세요.',
        );
      }

      const claimed = await this.bookingRepository.findOneBy({ id });
      if (!claimed) throw new NotFoundException(`ID ${id}번에 해당하는 내역을 찾을 수 없습니다.`);
      await this.refreshDistanceFlags(claimed);
      // 묶음 건을 확정하면 같은 장소의 나머지도 함께 가져간다 — 해제가 안 되는 구조라
      // 확정 버튼을 누르는 순간 그 장소 전체를 맡는 것으로 본다(앱에서 "묶음 N건"으로 안내).
      await this.propagateBundleAssignment(claimed);
      try {
        const driver = await this.driverRepository.findOne({ where: { id: Number(updateData.assignedDriverId) } });
        if (driver?.pushToken) {
          await this.notificationsService.sendPush(
            driver.pushToken,
            '(수동배정) 진단건이 확정되었습니다.',
            `${claimed.carOwner}님 · ${claimed.carNumber} · ${claimed.preferredDateTime}`,
            { bookingId: claimed.id },
          );
        }
      } catch (e) {}
      return claimed;
    }

    // 매입가는 계약금+잔금 합계로 자동 계산 — 둘 중 하나라도 들어오면 매입가를 다시 계산한다
    // 매입가를 명시적으로 같이 보내면 그 값을 존중한다 — 매입팀 화면에서 계약금만 인라인으로
    // 고칠 때 직접 입력해둔 매입가가 계약금+잔금으로 덮어써지는 걸 막기 위함.
    // (수정 모달은 계약금+잔금 합계를 purchasePrice로 같이 보내므로 기존 동작과 동일)
    if (('contractDeposit' in updateData || 'contractBalance' in updateData) && !('purchasePrice' in updateData)) {
      const deposit = 'contractDeposit' in updateData ? updateData.contractDeposit : booking.contractDeposit;
      const balance = 'contractBalance' in updateData ? updateData.contractBalance : booking.contractBalance;
      updateData.purchasePrice = (deposit || 0) + (balance || 0);
    }

    // 매입가/구전은 값이 바뀌어 새로 적힌 건 목록에서 빨간색(안 봄)으로 강조했다가, 관리자가
    // 목록에서 숫자를 한 번 클릭하면(별도 PATCH로 xxxSeen만 true) 파란색(확인함)으로 바뀐다 —
    // 여기서는 값이 실제로 달라질 때만 "새로 적힘" 상태로 되돌린다(같은 값 재저장은 무시).
    if ('purchasePrice' in updateData && updateData.purchasePrice !== booking.purchasePrice) {
      booking.purchasePriceSeen = false;
    }
    if ('contractDeposit' in updateData && updateData.contractDeposit !== booking.contractDeposit) {
      booking.contractDepositSeen = false;
    }
    if ('oldDealerFee' in updateData && updateData.oldDealerFee !== booking.oldDealerFee) {
      booking.oldDealerFeeSeen = false;
    }

    // 담당 진단사에게 "예약 정보가 바뀌었어요" 알림을 보내기 위해, 덮어쓰기 전 값을 남겨둔다.
    const prevCustomerContact = booking.customerContact;
    const prevAdminMemo = booking.adminMemo;
    // 방문 일시가 실제로 바뀐 경우만 슈퍼관리자에게 알린다(같은 값 재저장은 무시).
    const prevPreferredDateTime = booking.preferredDateTime;
    const scheduleChanged =
      'preferredDateTime' in updateData &&
      !!updateData.preferredDateTime &&
      updateData.preferredDateTime !== booking.preferredDateTime;

    // 바뀌기 전 값을 떠 둔다 — Object.assign 뒤에는 원래 값을 알 수 없다.
    const beforeSnapshot = this.snapshot(booking);

    Object.assign(booking, updateData);
    const updated = await this.bookingRepository.save(booking);

    // 누가 바꿨는지는 아는 경우에만 적는다(대시보드는 adminLogin 을 같이 보낸다).
    await this.recordChanges(
      id,
      beforeSnapshot,
      this.snapshot(updated),
      updateData.adminLogin ?? null,
      updateData.cancelReason ?? null,
    );

    if (scheduleChanged) {
      // 아이콘은 담당 진단평가사 프로필 사진 — 누구 일정이 바뀐 건지 알림만 봐도 알 수 있게.
      void (async () => {
        const driver = updated.assignedDriverId
          ? await this.driverRepository.findOne({ where: { id: Number(updated.assignedDriverId) } })
          : null;
        await this.notifySuperAdmins(
          `예약시간 변경 · ${updated.carNumber}`,
          `${prevPreferredDateTime || '미정'} → ${updated.preferredDateTime} · 담당 ${updated.assignedDriverName || '미배정'}`,
          `${DASHBOARD_BASE_URL}/diagnosis/bookings?searchType=carNumber&searchText=${encodeURIComponent(updated.carNumber)}`,
          driver?.photoUrl,
        );

        // 신청한 쪽(딜러 또는 고객 본인)에게도 알린다 — 안 알리면 원래 시간에 나와서
        // 기다리게 된다. 알림톡 실패가 예약 수정 자체를 되돌리면 안 되므로 따로 삼킨다.
        const notifyTarget = await this.resolveScheduleNotifyTarget(updated);
        if (notifyTarget) {
          try {
            await this.solapiService.sendScheduleChangedAlimTalk(notifyTarget, {
              '#{차량번호}': updated.carNumber,
              '#{진단사명}': updated.assignedDriverName || '배정 예정',
              '#{평가차량}': driver?.carNumber || '미등록',
              '#{변경전일시}': prevPreferredDateTime || '미정',
              '#{변경후일시}': updated.preferredDateTime,
            });
          } catch (e) {
            console.error('❌ [예약변경 알림톡 발송 실패]', e instanceof Error ? e.message : e);
          }
        } else {
          console.log(`🔕 [예약변경 알림톡 생략] ${updated.carNumber} — 딜러/차주 연락처도, 발주사 대표 연락처도 없음`);
        }
      })().catch(e => console.error('[슈퍼관리자 알림] 예약시간변경 실패', e instanceof Error ? e.message : e));
    }

    // 이미 배정된 건을 관리자가 나중에 수정한 경우, 담당 진단사에게 "확인해주세요" 알림.
    // 대상: (1) 없던 고객번호가 새로 채워짐, (2) 관리자메모가 바뀜. 셀프클레임 등 배정 자체를
    // 바꾸는 액션과는 무관하게, 이미 배정돼 있던 건이 그대로 유지된 채 내용만 바뀐 경우만 해당.
    if (updated.assignedDriverId) {
      const changedLabels: string[] = [];
      if (!prevCustomerContact && updated.customerContact) changedLabels.push('고객 연락처');
      if (prevAdminMemo !== updated.adminMemo) changedLabels.push('관리자 메시지');

      if (changedLabels.length > 0) {
        try {
          const driver = await this.driverRepository.findOne({ where: { id: Number(updated.assignedDriverId) } });
          if (driver?.pushToken) {
            await this.notificationsService.sendPush(
              driver.pushToken,
              '예약이 수정되었어요 📋',
              `${updated.carNumber} · ${changedLabels.join(', ')} 확인 부탁드려요`,
              { bookingId: updated.id },
              PUSH_CHANNEL_BOOKING_UPDATED,
            );
          }
        } catch (e) {}
      }
    }

    return updated;
  }

  // 노쇼 증빙 사진들을 예약 시각·방문 주소와 대조한다.
  // 자동으로 보상을 막지 않는다 — 결과만 남기고 판단은 관리자가 한다.
  private async judgeNoshowProof(
    booking: Booking,
    proof: { url: string; takenAt: string; lat?: number | null; lng?: number | null }[],
  ): Promise<{
    verdict: 'verified' | 'suspect' | 'unknown';
    minutesDiff: number | null;
    distanceKm: number | null;
  }> {
    const scheduled = this.parsePreferredDateTime(booking.preferredDateTime);
    const coords = await geocodeAddress(booking.address);

    let worstMinutes: number | null = null;
    let worstKm: number | null = null;
    let unknown = false;

    for (const shot of proof) {
      // 시각 — 예약시각을 못 읽거나 촬영시각이 없으면 판정 불가
      const takenAt = shot.takenAt ? new Date(shot.takenAt) : null;
      if (!scheduled || !takenAt || Number.isNaN(takenAt.getTime())) {
        unknown = true;
      } else {
        const diff = Math.round((takenAt.getTime() - scheduled.getTime()) / 60000);
        if (worstMinutes === null || Math.abs(diff) > Math.abs(worstMinutes)) worstMinutes = diff;
      }

      // 위치 — 지하주차장 등에서 GPS를 못 잡으면 좌표가 없다. 그래도 사진은 남긴다.
      if (shot.lat == null || shot.lng == null || !coords) {
        unknown = true;
      } else {
        const km = distanceKm(coords.lat, coords.lng, shot.lat, shot.lng);
        if (worstKm === null || km > worstKm) worstKm = Math.round(km * 10) / 10;
      }
    }

    const timeOk =
      worstMinutes !== null &&
      worstMinutes >= NOSHOW_PROOF_MIN_MINUTES &&
      worstMinutes <= NOSHOW_PROOF_MAX_MINUTES;
    const placeOk = worstKm !== null && worstKm <= NOSHOW_PROOF_MAX_KM;

    // 판정 불가가 섞여 있어도 확실히 기준 밖인 값이 있으면 suspect로 본다
    const clearlyOut =
      (worstMinutes !== null && !timeOk) || (worstKm !== null && !placeOk);
    const verdict: 'verified' | 'suspect' | 'unknown' = clearlyOut
      ? 'suspect'
      : unknown
        ? 'unknown'
        : timeOk && placeOk
          ? 'verified'
          : 'suspect';

    return { verdict, minutesDiff: worstMinutes, distanceKm: worstKm };
  }

  // 진단사 취소로 담당자가 없어져 다시 배정해야 하는 건 — 관리자가 바로 손써야 하는 상황이라
  // 알림 제목을 "미배정"으로 명확히 한다.
  private notifyBookingUnassigned(booking: Booking, prevDriverName?: string | null, reason?: string) {
    this.notifySuperAdmins(
      `미배정 발생 · ${booking.carNumber}`,
      `${prevDriverName || '진단사'} 취소(${reason || '사유 미기재'}) · 방문 ${booking.preferredDateTime || '미정'} · 재배정 필요`,
      `${DASHBOARD_BASE_URL}/diagnosis/bookings?searchType=carNumber&searchText=${encodeURIComponent(booking.carNumber)}`,
    ).catch(e => console.error('[슈퍼관리자 알림] 미배정 실패', e instanceof Error ? e.message : e));
  }

  // 재배정 없이 그대로 종료된 취소 건
  private notifyBookingCancelled(booking: Booking, prevDriverName?: string | null, reason?: string) {
    this.notifySuperAdmins(
      `예약 취소 · ${booking.carNumber}`,
      `${reason || '사유 미기재'} · 담당 ${prevDriverName || '-'} · 방문 ${booking.preferredDateTime || '미정'}`,
      `${DASHBOARD_BASE_URL}/diagnosis/bookings?searchType=carNumber&searchText=${encodeURIComponent(booking.carNumber)}`,
    ).catch(e => console.error('[슈퍼관리자 알림] 취소 실패', e instanceof Error ? e.message : e));
  }

  // 슈퍼관리자(발주사 소속이 아닌 관리자) 전원에게 브라우저 알림.
  // inspection.service 등 다른 모듈에서도 쓰므로 public이다.
  // 토큰은 브라우저 단위로 발급돼서 계정이 달라도 같을 수 있다 — 같은 브라우저에 여러 번
  // 뜨지 않도록 토큰 기준으로 한 번만 보낸다(매입확정 알림과 동일한 이유).
  async notifySuperAdmins(title: string, body: string, link: string, icon?: string | null) {
    const admins = await this.userRepository.find({ where: { role: 'admin' } });
    const seen = new Set<string>();
    const targets = admins.filter(u => {
      if (u.company || !u.webPushToken) return false; // 발주사 소속은 제외
      if (seen.has(u.webPushToken)) return false;
      seen.add(u.webPushToken);
      return true;
    });
    if (targets.length === 0) return 0;
    await Promise.all(
      targets.map(u =>
        this.notificationsService.sendWebPush(u.webPushToken!, title, body, link, {}, icon ?? undefined),
      ),
    );
    console.log(`🔔 [슈퍼관리자 알림] ${title} → ${targets.length}명`);
    return targets.length;
  }

  // 대시보드 매입팀 화면의 [매입완료] 버튼이 부르는 진입점.
  // 알림 시점을 값 저장이 아니라 "사람이 완료를 누른 순간"으로 둔 이유: 매입가는 협의 중에
  // 여러 번 고쳐지는데 그때마다 대표·사무장에게 알림이 가면 소음이 된다.
  async markPurchaseComplete(id: number, updatedByUserId?: number) {
    const booking = await this.bookingRepository.findOneBy({ id });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    // sentTo를 돌려줘서 알림이 여러 번 뜰 때 "서버가 여러 번 보낸 건지, 브라우저가 여러 번
    // 그린 건지"를 바로 구분할 수 있게 한다(디버깅용이지만 화면에도 그대로 쓸 수 있다).
    const sentTo = await this.notifyPurchaseConfirmed(booking, updatedByUserId);
    return { success: true, carNumber: booking.carNumber, sentTo };
  }

  // 매입가·구전이 확정되면 같은 발주사 관리자들에게 브라우저 푸시.
  // 수신 대상은 "웹 알림 토큰을 등록해둔 같은 회사 관리자 전원"이며, 방금 값을 적은 매입팀 계정은
  // 본인이 한 일이라 알림이 의미 없어서 제외한다(updatedByUserId로 구분 — 안 넘어오면 전원 발송).
  private async notifyPurchaseConfirmed(booking: Booking, updatedByUserId?: number): Promise<number> {
    if (!booking.source) return 0;
    const admins = await this.userRepository.find({
      where: { role: 'admin', company: booking.source },
    });
    // FCM 웹 토큰은 계정이 아니라 "브라우저" 단위로 발급된다 — 한 PC에서 여러 계정으로
    // 알림을 켜면 계정은 달라도 토큰이 같아져서, 그대로 보내면 그 브라우저에 같은 알림이
    // 여러 번 뜬다(실제로 대표·매입팀 토큰이 동일해 2번씩 감). 토큰 기준으로 한 번만 보낸다.
    const seenTokens = new Set<string>();
    const targets = admins.filter(u => {
      if (!u.webPushToken) return false;
      if (updatedByUserId && u.id === updatedByUserId) return false; // 누른 본인은 제외
      if (seenTokens.has(u.webPushToken)) return false;
      seenTokens.add(u.webPushToken);
      return true;
    });
    if (targets.length === 0) return 0;

    const price = booking.purchasePrice != null ? `${booking.purchasePrice.toLocaleString()}만원` : '미입력';
    const fee = booking.oldDealerFee != null ? `${booking.oldDealerFee.toLocaleString()}만원` : '없음';
    // 알림을 누르면 목록 전체가 아니라 "그 차량만" 검색된 상태로 열리게 한다 —
    // BookingSearch가 URL 쿼리(searchType/searchText)를 그대로 필터로 읽는다.
    const link =
      `${DASHBOARD_BASE_URL}/diagnosis/${booking.source}` +
      `?searchType=carNumber&searchText=${encodeURIComponent(booking.carNumber)}`;
    await Promise.all(
      targets.map(u =>
        this.notificationsService.sendWebPush(
          u.webPushToken!,
          `매입 확정 · ${booking.carNumber}`,
          `${booking.carModel || '차량'} · 매입가 ${price} · 구전 ${fee}`,
          link,
          { bookingId: booking.id, type: 'purchase-confirmed', link },
          // 받는 관리자 본인 계정에 등록된 회사 로고를 알림 아이콘으로 쓴다(없으면 기본 로고)
          u.logoUrl ?? u.profileImage ?? undefined,
        ),
      ),
    );
    console.log(`🔔 [매입확정 웹알림] ${booking.carNumber} → ${targets.map(t => t.email).join(', ')}`);
    return targets.length;
  }

  // source: 'auto'는 create()의 자동배정 성공 시에만 내부적으로 넘김 — 그 외(대시보드/지도에서
  // 관리자가 직접 배정)는 전부 기본값 'manual'로 처리되어 진단사에게 다른 문구로 알림이 감.
  /**
   * 매물 링크에서 기록부·진단을 받아 예약에 붙여둔다.
   *
   * 접수를 막지 않으려고 기다리지 않고 돌린다(실패해도 접수는 이미 끝나 있다).
   * 외부 API라 느리거나 죽을 수 있는데, 그것 때문에 접수가 실패하면 안 된다.
   */
  private async attachListingData(bookingId: number, listingUrl?: string | null) {
    if (!listingUrl?.trim()) return;
    try {
      const data = await this.carSpecService.listingLookup(listingUrl);
      if (!data?.ok) return;
      await this.bookingRepository.update(bookingId, { listingData: data as any });
      console.log(`[매물 참고자료] #${bookingId} ${data.source} ${data.id} 저장`);
    } catch (e) {
      console.error('[매물 참고자료] 실패', e instanceof Error ? e.message : e);
    }
  }

  /**
   * 이미 접수된 건의 참고자료를 다시 받는다 — 접수 때 링크가 없었거나(나중에 추가),
   * 조회가 실패했던 건을 관리자가 수동으로 다시 당길 때.
   */
  async refreshListingData(bookingId: number) {
    const booking = await this.bookingRepository.findOne({ where: { id: bookingId } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    if (!booking.listingUrl?.trim()) return { ok: false, reason: 'no-listing-url' };
    const data = await this.carSpecService.listingLookup(booking.listingUrl);
    if (!data?.ok) return data ?? { ok: false, reason: 'lookup-failed' };
    await this.bookingRepository.update(bookingId, { listingData: data as any });
    return data;
  }

  /**
   * 딜러 출장검차 출장비 — 주소 기준 거리 할증을 계산한다(접수 전이라 예약이 아직 없다).
   *
   * 기준: "활성화된 진단평가사 중 매물 위치와 가장 가까운 평가사"까지의 직선거리 × 2(왕복).
   * 안내문에 그렇게 적혀 있으므로 계산도 똑같이 한다 — 활성(isActive)·위치 신선도까지
   * 맞춰야 "가까운 사람이 있는 줄 알았는데 실제로는 아무도 못 가는" 금액이 안 나온다.
   *
   * 주소를 못 찾거나 좌표 있는 평가사가 없으면 km=null로 돌려주고 할증 0으로 접수받는다
   * (접수를 막는 것보다 관리자가 보고 조정하는 편이 낫다).
   */
  async estimateDistanceSurcharge(address: string) {
    const SURCHARGE_STEPS = [
      { km: 100, fee: 40000 },
      { km: 50, fee: 20000 },
    ];

    const empty = { km: null as number | null, roundTripKm: null as number | null, surcharge: 0 };
    if (!address?.trim()) return empty;

    const coords = await geocodeAddress(address);
    if (!coords) return empty;

    const drivers = await this.driverRepository.find({ where: { status: 'APPROVED' } });
    const candidates = drivers.filter(
      d => d.lat != null && d.lng != null && d.isActive && isLocationFresh(d),
    );
    if (candidates.length === 0) return empty;

    const nearest = Math.min(
      ...candidates.map(d => distanceKm(coords.lat, coords.lng, d.lat!, d.lng!)),
    );
    const roundTripKm = Math.round(nearest * 2 * 10) / 10;
    const surcharge = SURCHARGE_STEPS.find(s => roundTripKm >= s.km)?.fee ?? 0;

    return { km: Math.round(nearest * 10) / 10, roundTripKm, surcharge };
  }

  /**
   * 이 예약 기준 가까운 진단사 후보 — 대시보드 배정 칩이 쓴다.
   *
   * 자동배정(tryAutoAssign)과 달리 아무것도 거르지 않고 거리만 붙여서 돌려준다.
   * 관리자가 "활동중은 아니지만 바로 옆에 사는 사람"에게 전화해서 넣는 경우가 실제로 있어서,
   * 여기서 걸러버리면 그 사람이 후보에 아예 안 뜬다. 대신 판단 재료(활동중·지역일치·
   * 위치 신선도)를 같이 내려주고 화면에서 표시한다.
   */
  async findNearbyDrivers(bookingId: number) {
    const booking = await this.bookingRepository.findOne({ where: { id: bookingId } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');

    const drivers = await this.driverRepository.find({ where: { status: 'APPROVED' } });
    const coords =
      booking.lat != null && booking.lng != null
        ? { lat: booking.lat, lng: booking.lng }
        : await geocodeAddress(booking.address);

    const rows = drivers.map(d => {
      const km =
        coords && d.lat != null && d.lng != null
          ? Math.round(distanceKm(coords.lat, coords.lng, d.lat, d.lng) * 10) / 10
          : null;
      return {
        id: d.id,
        name: d.name,
        phone: d.phone,
        tier: d.tier,
        km,
        isActive: !!d.isActive,
        locationFresh: isLocationFresh(d),
        regionMatch: (d.regions ?? []).some(r => r && booking.address?.includes(r)),
        // 지도에 찍을 위치 — 쓰는 쪽에서 locationFresh 를 보고 믿을지 정한다
        lat: d.lat ?? null,
        lng: d.lng ?? null,
      };
    });

    // 거리 있는 사람 먼저(가까운 순), 좌표가 없는 사람은 지역이 맞는 경우에만 뒤에 붙인다.
    const withKm = rows.filter(r => r.km != null).sort((a, b) => (a.km as number) - (b.km as number));
    const withoutKm = rows.filter(r => r.km == null && r.regionMatch);
    return [...withKm, ...withoutKm].slice(0, 12);
  }

  async assign(id: number, driverInfo: { id: string; name: string }, source: 'auto' | 'manual' | 'agent' = 'manual', assignedByAgentId?: string) {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');

    // 예전엔 "자동배정으로 받은 건을 관리자가 다른 진단사에게 넘기면 원래 받았던 진단사에게
    // 7일 페널티"가 있었는데 없앴다 — 관리자가 손으로 바꾸는 건은 대부분 평가사와 협의해서
    // 바꿔달라고 한 경우라, 그걸 귀책으로 보고 자동배정에서 불이익을 주면 안 된다.
    // 진짜 문제가 있는 건은 슈퍼관리자가 "진단사 페널티"로 직접 부여한다(createDriverPenalty).

    // 자동배정은 "아직 아무도 안 가져간 건"에만 붙어야 한다.
    // create()는 예약을 먼저 저장한 뒤(그 순간부터 앱·대시보드에 PENDING으로 보인다) 지오코딩
    // 등으로 수 초가 걸리는 자동배정 계산을 돌린다. 그 사이에 진단사가 셀프클레임하거나
    // 관리자가 수동배정하면, 뒤늦게 끝난 자동배정이 그걸 덮어써서 먼저 잡은 사람을 밀어냈다
    // (셀프클레임은 원자적으로 막아뒀는데 이 경로로 무력화됐다).
    // WHERE에 "아직 미배정" 조건을 걸어 DB가 판정하게 하고, 이미 주인이 있으면 조용히 포기한다.
    if (source === 'auto') {
      const claim = await this.bookingRepository
        .createQueryBuilder()
        .update(Booking)
        .set({ assignedDriverId: driverInfo.id })
        .where('id = :id', { id })
        .andWhere('assignedDriverId IS NULL')
        .andWhere('status = :pending', { pending: 'PENDING' })
        .execute();
      if (claim.affected === 0) {
        const current = await this.bookingRepository.findOneBy({ id });
        console.log(
          `⏭️ [자동배정 취소] ${current?.carNumber} — 계산하는 사이 이미 ${current?.assignedDriverName ?? '다른 경로'}에게 배정됨`,
        );
        return current ?? booking;
      }
    }

    // 배정은 update() 를 안 거치는 별도 경로다 — 여기서 따로 떠 두지 않으면
    // 정작 가장 중요한 "누가 누구에게 배정됐나"가 이력에 안 남는다.
    const beforeAssign = this.snapshot(booking);

    booking.assignedDriverId = driverInfo.id;
    booking.assignedDriverName = driverInfo.name;
    booking.status = 'ASSIGNED';
    booking.cancelledByDriverAt = null; // 재배정 시 재대기 플래그 초기화
    booking.driverSeenAt = null; // 재배정되면 새 담당자 기준으로 "확인 여부"를 다시 센다
    booking.assignedByAgentId = source === 'agent' ? (assignedByAgentId ?? null) : null;
    booking.assignedAt = new Date();
    booking.assignSource = source;

    const saved = await this.bookingRepository.save(booking);
    // 자동배정이면 사람이 아니라 시스템이 한 일이다 — 그렇게 적어야 나중에 안 헷갈린다.
    await this.recordChanges(
      id,
      beforeAssign,
      this.snapshot(saved),
      source === 'auto' ? 'system(자동배정)' : source === 'agent' ? `agent:${assignedByAgentId ?? '?'}` : null,
      null,
    );
    // 재배정 시점 기준 최신 진단사 위치로 오지/준오지 뱃지 갱신
    await this.refreshDistanceFlags(saved);
    // 같은 묶음의 미배정 건들을 같은 사람에게 함께 넘긴다 — 자동배정·수동배정·에이전트
    // 배정·평가사 셀프클레임이 전부 이 메서드를 지나므로 여기 한 곳에만 걸면 된다.
    await this.propagateBundleAssignment(saved);

    try {
      const driver = await this.driverRepository.findOne({ where: { id: Number(driverInfo.id) } });
      if (driver?.pushToken) {
        await this.notificationsService.sendPush(
          driver.pushToken,
          source === 'auto' ? '(자동배정) 신규 신청이 접수되었습니다.' : source === 'agent' ? '(에이전트 배정) 진단건이 배정되었습니다.' : '(수동배정) 진단건이 확정되었습니다.',
          `${saved.carOwner}님 · ${saved.carNumber} · ${saved.preferredDateTime}`,
          { bookingId: saved.id },
        );
      }

    } catch (e) {}

    // 자동배정 건만 평가사 본인에게 카카오톡으로 한 번 더 알림 — 앱 푸시는 평가사가
    // 못 볼 수 있어서, 사람이 직접 배정한 건(manual/agent)은 이미 배정 사실을 알고 있으니 제외.
    if (source === 'auto') {
      try {
        const driver = await this.driverRepository.findOne({ where: { id: Number(driverInfo.id) } });
        if (driver?.phone) {
          const todayCount = await this.countBookingsOnSameDay(driverInfo.id, saved.preferredDateTime);
          await this.solapiService.sendDriverAssignmentAlimTalk(driver.phone, {
            '#{평가사명}': driverInfo.name,
            '#{상대명}': saved.dealerName || saved.carOwner || '고객',
            '#{연락처}': saved.dealerContact || saved.customerContact || saved.contact || '-',
            '#{진단일시}': saved.preferredDateTime || '미입력',
            '#{총진단건수}': String(todayCount),
          });
          console.log(`✅ [배정알림톡] 평가사(${driver.phone})에게 자동배정 안내 전송 (${saved.carNumber})`);
        }
      } catch (error: unknown) {
        console.error('❌ [배정알림톡(평가사) 발송 실패]', (error as Error).message);
      }
    }

    // 대시보드에서 배정할 때 실제로 타는 경로는 이 assign()이다 — 고객에게 배정완료
    // 알림톡이 안 갔던 원인은 이 메서드에 발송 로직 자체가 없었기 때문(진단사 앱 푸시만 있었음).
    // 수신자는 출처에 따라 다르다 — resolveAssignNotifyTarget 참고.
    const notifyTarget = await this.resolveAssignNotifyTarget(saved);
    if (notifyTarget) {
      try {
        const assignedDriver = await this.driverRepository.findOne({ where: { id: Number(driverInfo.id) } });
        const kakaoVariables = {
          '#{진단사명}': driverInfo.name,
          // 진단사 개인번호는 노출하지 않고 대표번호를 안내한다 — 대신 진단사 차량번호로
          // 방문한 차를 알아보게 한다(진단사가 앱에서 등록, 미등록이면 "미등록"으로 나감).
          '#{진단사연락처}': '070-4138-2017',
          '#{차량번호}': saved.carNumber,
          '#{평가차량}': assignedDriver?.carNumber || '미등록',
          '#{진단일시}': saved.preferredDateTime || '미정',
        };
        await this.solapiService.sendAlimTalk(notifyTarget, kakaoVariables);
        console.log(`✅ [알림톡 발송] 고객(${notifyTarget})께 배정 완료 알림 전송 (담당: ${driverInfo.name})`);
      } catch (error: unknown) {
        console.error('❌ [배정완료 알림톡 발송 실패]', (error as Error).message);
      }
    } else {
      console.log(`🔕 [배정완료 알림톡 생략] ${saved.carNumber} — 신청자/차주 연락처도, 발주사 대표 연락처도 없음`);
    }

    return saved;
  }

  // 고객 셀프서비스 취소 — 전화번호로 본인 확인만 하고, 결제 취소 자체는 자동화하지 않는다
  // (토스 paymentKey를 저장하지 않아 API로 즉시 환불 불가 + 계좌이체는 어차피 수동 처리라
  // 상태만 CANCELLED로 바꾸고 환불 예정 금액을 계산해서 관리자에게 SMS로 알린다).
  private readonly SELF_CANCEL_FEE = 30_000;

  private normalizePhone(v?: string | null): string {
    return (v || '').replace(/[^0-9]/g, '');
  }

  // preferredDateTime은 소스마다 "YYYY-MM-DD HH:mm" 또는 "YYYY-MM-DDTHH:mm" 형태라 통일
  private parsePreferredDateTime(raw?: string | null): Date | null {
    if (!raw) return null;
    const d = new Date(raw.replace(' ', 'T'));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // 환불 규정(app/policy/refund) 그대로: 결제 후 1시간 이내는 무조건 전액,
  // 그 외엔 방문일 전날 18시 이전=전액 / 방문 시간 전=수수료 3만원 차감 / 방문 시간 이후=환불 없음
  private computeRefund(booking: Booking): { tier: 'FULL' | 'FEE' | 'NONE'; refundAmount: number; cancelFee: number } {
    const amount = booking.amount ?? 0;
    const now = new Date();

    if (now.getTime() - booking.createdAt.getTime() < 60 * 60 * 1000) {
      return { tier: 'FULL', refundAmount: amount, cancelFee: 0 };
    }

    const visitTime = this.parsePreferredDateTime(booking.preferredDateTime);
    if (!visitTime) {
      return { tier: 'FEE', refundAmount: Math.max(amount - this.SELF_CANCEL_FEE, 0), cancelFee: this.SELF_CANCEL_FEE };
    }

    const dayBefore18 = new Date(visitTime);
    dayBefore18.setDate(dayBefore18.getDate() - 1);
    dayBefore18.setHours(18, 0, 0, 0);

    if (now <= dayBefore18) {
      return { tier: 'FULL', refundAmount: amount, cancelFee: 0 };
    }
    if (now < visitTime) {
      return { tier: 'FEE', refundAmount: Math.max(amount - this.SELF_CANCEL_FEE, 0), cancelFee: this.SELF_CANCEL_FEE };
    }
    return { tier: 'NONE', refundAmount: 0, cancelFee: amount };
  }

  // 연락처 또는 이름 중 하나만 맞아도 본인 확인 통과 (신청 당시 정보를 둘 다 정확히
  // 기억 못 하는 고객이 많아 OR 조건으로 완화함 — 예약번호(id)를 알고 있다는 전제가 있어
  // 이름만으로 확인해도 리스크가 낮음)
  private async findBookingForCustomer(id: number, contact?: string, name?: string): Promise<Booking> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    const inputDigits = this.normalizePhone(contact);
    const nameTrimmed = (name || '').trim();
    const matches =
      !!booking &&
      ((inputDigits.length > 0 &&
        (this.normalizePhone(booking.contact) === inputDigits || this.normalizePhone(booking.customerContact) === inputDigits)) ||
        (nameTrimmed.length > 0 && booking.carOwner?.trim() === nameTrimmed));
    if (!matches) {
      throw new NotFoundException('예약 정보를 찾을 수 없습니다. 예약번호와 이름 또는 연락처를 다시 확인해주세요.');
    }
    return booking!;
  }

  // 진단 완료 건은 검차사진이 이미 있으므로 마이페이지 카드 썸네일로 첫 사진을 그대로 씀
  // (카비어 로고 플레이스홀더 대신) — carHash도 같이 내려줘서 프론트가 /auction/market
  // 스타일 상세뷰로 연결할 수 있게 함.
  private async toCustomerView(booking: Booking) {
    const inspection = booking.status === 'COMPLETED'
      ? await this.inspectionRepository.findOne({ where: { bookingId: booking.id } })
      : null;
    const p = inspection?.photos;
    const thumbnailUrl = p
      ? (p.exterior?.[0] ?? p.interior?.[0] ?? p.extra?.[0] ?? p.engine?.[0] ?? p.wheel?.[0] ?? p.undercarriage?.[0] ?? p.damage?.[0])
      : undefined;
    return {
      id: booking.id,
      carNumber: booking.carNumber,
      carModel: booking.carModel,
      address: booking.address,
      preferredDateTime: booking.preferredDateTime,
      status: booking.status,
      amount: booking.amount,
      paymentMethod: booking.paymentMethod,
      depositConfirmed: booking.depositConfirmed,
      buyerPurchaseCompleted: booking.buyerPurchaseCompleted,
      buyerHidden: booking.buyerHidden,
      createdAt: booking.createdAt,
      refundPreview: this.computeRefund(booking),
      thumbnailUrl,
      carHash: inspection?.carHash,
    };
  }

  // GET: 예약번호 + (연락처 또는 이름)로 본인 예약 조회 (셀프 취소 전 확인 화면용, 인증 없이 공개된 조회 API)
  async lookupForCustomer(id: number, contact?: string, name?: string) {
    const booking = await this.findBookingForCustomer(id, contact, name);
    return this.toCustomerView(booking);
  }

  // GET: 예약번호를 몰라도 신청자 이름 또는 연락처만으로 본인 예약을 찾을 수 있게 하는 조회 API —
  // 원래는 이름+연락처 둘 다 정확히 일치해야 했는데, 신청 당시 정보를 정확히 기억 못 하는
  // 고객이 많아 "이름 OR 연락처" 중 하나만 맞아도 찾아지도록 완화함.
  // 같은 이름/번호로 여러 건을 신청했을 수 있어 배열로 반환한다.
  async lookupByNameAndContact(name?: string, contact?: string) {
    const nameTrimmed = (name || '').trim();
    const inputDigits = this.normalizePhone(contact);
    if (!nameTrimmed && inputDigits.length === 0) {
      throw new BadRequestException('이름 또는 연락처 중 하나는 입력해주세요.');
    }

    // DB에서는 넓게 후보를 추리고(이름 일치 OR 연락처 부분일치), 실제 최종 판정은 아래
    // normalizePhone 비교로 정확히 함 — 연락처가 하이픈 없이 저장되는 게 기본이라 LIKE로 충분.
    const qb = this.bookingRepository
      .createQueryBuilder('b')
      .orderBy('b.createdAt', 'DESC')
      .take(50);
    if (nameTrimmed) qb.orWhere('b.carOwner = :name', { name: nameTrimmed });
    if (inputDigits) {
      qb.orWhere('b.contact LIKE :digits', { digits: `%${inputDigits}%` });
      qb.orWhere('b.customerContact LIKE :digits', { digits: `%${inputDigits}%` });
    }
    const candidates = await qb.getMany();

    const matched = candidates.filter(
      (b) =>
        (nameTrimmed.length > 0 && b.carOwner?.trim() === nameTrimmed) ||
        (inputDigits.length > 0 &&
          (this.normalizePhone(b.contact) === inputDigits || this.normalizePhone(b.customerContact) === inputDigits)),
    );
    if (matched.length === 0) {
      throw new NotFoundException('일치하는 예약을 찾을 수 없습니다. 이름 또는 연락처를 다시 확인해주세요.');
    }
    // 완전히 구매해서 본인 상사에서 따로 팔 예정이라 마이페이지에서 숨긴 건은 목록에서 제외.
    // 진단완료됐는데 2주 넘도록 "구매완료"도 "숨기기"도 안 눌린 건은 대부분 구매를 포기한
    // 케이스라, 계속 더미로 쌓이지 않도록 목록에서 자동 제외(레코드 자체는 삭제 안 함).
    // 취소된 건은 날짜만 바꿔서 재신청하면 되는 경우가 대부분이라 1주일이면 충분히 짧게 제외.
    const STALE_MS = 14 * 24 * 60 * 60 * 1000;
    const CANCELLED_STALE_MS = 7 * 24 * 60 * 60 * 1000;
    const visible = matched.filter((b) => {
      if (b.buyerHidden) return false;
      if (b.status === 'COMPLETED' && !b.buyerPurchaseCompleted) {
        return Date.now() - new Date(b.createdAt).getTime() <= STALE_MS;
      }
      if (b.status === 'CANCELLED') {
        return Date.now() - new Date(b.updatedAt).getTime() <= CANCELLED_STALE_MS;
      }
      return true;
    });
    return Promise.all(visible.map((b) => this.toCustomerView(b)));
  }

  // PATCH: 고객 셀프 취소 — 상태만 CANCELLED로 바꾸고 실제 환불은 관리자가 수동 처리
  async selfCancel(id: number, contact?: string, name?: string) {
    const booking = await this.findBookingForCustomer(id, contact, name);

    if (booking.status === 'COMPLETED') {
      throw new BadRequestException('이미 진단이 완료된 건은 취소할 수 없습니다.');
    }
    if (booking.status === 'CANCELLED') {
      throw new BadRequestException('이미 취소된 예약입니다.');
    }

    const refund = this.computeRefund(booking);
    booking.status = 'CANCELLED';
    booking.cancelledBySelf = true;
    booking.refundAmount = refund.refundAmount;
    const saved = await this.bookingRepository.save(booking);

    try {
      const tierLabel = refund.tier === 'FULL' ? '전액환불' : refund.tier === 'FEE' ? `수수료${refund.cancelFee.toLocaleString()}원차감` : '환불없음';
      await this.solapiService.sendSms(
        '01022856017',
        `[카비어] 고객셀프취소 ${booking.carNumber} ${booking.preferredDateTime} ${tierLabel} 환불${refund.refundAmount.toLocaleString()}원 결제:${booking.paymentMethod || '-'}`,
      );
    } catch {}

    return { success: true, data: saved, refund };
  }

  // PATCH: 고객 셀프서비스 — 취소된 예약을 결제 후 1시간 이내(=환불정책상 전액환불 구간)라면
  // 새로 신청/재결제 없이 날짜만 바꿔서 그대로 되살린다. 이 창구를 넘기면 이미 관리자가
  // 수동 환불을 처리했을 가능성이 있어 막고 새로 신청하도록 안내한다.
  async reschedule(id: number, contact: string | undefined, name: string | undefined, preferredDateTime: string) {
    const booking = await this.findBookingForCustomer(id, contact, name);

    if (booking.status !== 'CANCELLED') {
      throw new BadRequestException('취소된 예약만 날짜를 바꿔 재신청할 수 있습니다.');
    }
    if (Date.now() - booking.createdAt.getTime() >= 60 * 60 * 1000) {
      throw new BadRequestException('신청 후 1시간이 지나 날짜 변경이 불가합니다. 새로 신청해주세요.');
    }
    const newVisitTime = this.parsePreferredDateTime(preferredDateTime);
    if (!newVisitTime) {
      throw new BadRequestException('올바른 희망일시를 선택해주세요.');
    }

    const prevDateTime = booking.preferredDateTime;
    booking.status = 'PENDING';
    booking.cancelledBySelf = false;
    booking.refundAmount = null;
    booking.preferredDateTime = preferredDateTime;
    const saved = await this.bookingRepository.save(booking);

    try {
      await this.solapiService.sendSms(
        '01022856017',
        `[카비어] 고객 날짜변경 재신청 ${booking.carNumber} ${prevDateTime} → ${preferredDateTime}`,
      );
    } catch {}

    return { success: true, data: await this.toCustomerView(saved) };
  }

  // 마이페이지에서 신청자(대부분 구매예정자) 본인이 "구매완료" 셀프 표시 — 검증 수단이
  // 없는 자기신고 값이라 상태를 강제로 바꾸는 용도로 쓰면 안 됨(표시용).
  async updateBuyerPurchaseStatus(id: number, contact: string | undefined, completed: boolean, name?: string): Promise<Booking> {
    const booking = await this.findBookingForCustomer(id, contact, name);
    booking.buyerPurchaseCompleted = completed;
    return this.bookingRepository.save(booking);
  }

  // 완전히 구매해서 본인 상사(딜러)에서 따로 팔 예정 — 카비어에 낼 의사가 없어서
  // 마이페이지 목록에서 아예 숨김(단방향, 되돌리는 UI는 아직 없음).
  async updateBuyerHidden(id: number, contact: string | undefined, hidden: boolean, name?: string): Promise<Booking> {
    const booking = await this.findBookingForCustomer(id, contact, name);
    booking.buyerHidden = hidden;
    return this.bookingRepository.save(booking);
  }

  // 계약서 미작성 건 가격 재안내 문자 — 검차 후 계약까지 가지 않은 건에 발주사 대표가
  // "제시가가 아쉬우셨는지" 다시 묻는 연락이다. 이전등록증 전송과 같은 방식으로 딜러/차주를
  // 골라 대상별 1회만 보내고, 건당 50원을 발주사 과금 장부에 남긴다.
  async sendPriceFollowup(
    id: number,
    options: { sendToDealer: boolean; sendToCustomer: boolean; dealerPhone?: string; customerPhone?: string },
  ) {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');

    const company = booking.source?.startsWith('self-') ? booking.source.slice(5) : booking.source || '';
    const template = PRICE_FOLLOWUP_MESSAGES[company];
    if (!template) throw new BadRequestException('이 발주사는 가격 재안내 문자를 쓰지 않습니다.');
    if (!options.sendToDealer && !options.sendToCustomer) {
      throw new BadRequestException('보낼 대상을 선택해주세요.');
    }

    const targets: { target: 'dealer' | 'customer'; phone: string | null }[] = [];
    if (options.sendToDealer) {
      if (booking.priceFollowupSentToDealerAt) throw new BadRequestException('이미 딜러에게 보냈습니다.');
      targets.push({ target: 'dealer', phone: this.pickPhone(options.dealerPhone, booking.contact) });
    }
    if (options.sendToCustomer) {
      if (booking.priceFollowupSentToCustomerAt) throw new BadRequestException('이미 차주에게 보냈습니다.');
      targets.push({ target: 'customer', phone: this.pickPhone(options.customerPhone, booking.customerContact) });
    }

    // 실패를 조용히 삼키면 실제로는 안 갔는데 "보냈습니다"로 보이고 다시 보낼 수도 없게
    // 잠겨버린다 — 대상별 실패를 모아 응답에 담는다(등록증 전송과 같은 처리).
    const failures: string[] = [];
    for (const { target, phone } of targets) {
      const label = target === 'dealer' ? '딜러' : '차주';
      if (!phone) {
        failures.push(`${label}: 연락처가 없습니다.`);
        continue;
      }
      try {
        await this.solapiService.sendPriceFollowupLms(phone, template.subject, template.text);
      } catch (e) {
        console.error(`[가격 재안내 문자 실패] booking ${booking.id} → ${target}`, e);
        failures.push(`${label}: 문자 발송에 실패했습니다.`);
        continue;
      }
      // 발송이 끝난 뒤에 잠근다 — 장부 기록이 실패해도 이미 나간 문자를 다시 보내면 안 된다.
      if (target === 'dealer') booking.priceFollowupSentToDealerAt = new Date();
      else booking.priceFollowupSentToCustomerAt = new Date();
      try {
        await this.smsBillingLogRepository.save({
          source: booking.source,
          bookingId: booking.id,
          carNumber: booking.carNumber,
          recipientContact: phone,
          recipient: target,
          purpose: 'price-followup',
        });
      } catch (e) {
        console.error(`[과금 장부 기록 실패] price-followup booking ${booking.id}`, e);
      }
    }

    const saved = await this.bookingRepository.save(booking);
    return { ...saved, sendFailures: failures };
  }

  // 발주사(대시보드)가 명의이전 완료 후 등록증 사진을 직접 업로드
  // 이전된 등록증 사진을 업로드하고, 선택한 대상(딜러/고객)에게 각각 확인 링크 SMS를 보낸다
  // (대상별 건당 1회 제한, 각 발송 50원씩 회사별 과금 장부에 기록 — 실제 결제/차감은 아니고 수동 청구 참고용).
  async saveTransferredRegistration(
    id: number,
    url: string | undefined,
    message: string | undefined,
    options: { sendToDealer: boolean; sendToCustomer: boolean; dealerPhone?: string; customerPhone?: string },
  ) {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    if (!url && !booking.transferredRegistrationUrl) {
      throw new BadRequestException('사진을 첨부해주세요.');
    }

    const targets: { target: 'dealer' | 'customer'; phone?: string | null }[] = [];
    if (options.sendToDealer) {
      if (booking.registrationSentToDealerAt) {
        throw new BadRequestException('이미 딜러에게 등록증을 전송했습니다.');
      }
      targets.push({ target: 'dealer', phone: options.dealerPhone?.trim() || booking.contact });
    }
    if (options.sendToCustomer) {
      if (booking.registrationSentToCustomerAt) {
        throw new BadRequestException('이미 고객에게 등록증을 전송했습니다.');
      }
      targets.push({ target: 'customer', phone: options.customerPhone?.trim() || booking.customerContact });
    }
    // 사진을 새로 첨부한 경우에만 교체 — 잘못된 등록증을 올린 경우 여기서 다시 올리면 이미 보낸
    // 단축링크(/v1/r/:id)가 그대로 새 사진으로 리다이렉트되어 재전송 없이 바로잡힌다. 첨부가
    // 없으면(예: 딜러만 보내고 나중에 고객만 추가로 보내는 경우) 기존 사진 그대로 사용한다.
    if (url) booking.transferredRegistrationUrl = url;
    // 자동발송(24시간)의 기준점. 잘못 올린 사진을 다시 올리는 경우까지 타이머가 밀리면
    // 안 되므로 "처음 올린 시각"만 남긴다.
    if (url && !booking.registrationUploadedAt) booking.registrationUploadedAt = new Date();

    if (targets.length === 0) {
      // 딜러/고객 둘 다 선택하지 않은 경우 = SMS 없이 사진만 교체
      return this.bookingRepository.save(booking);
    }

    // S3 원본 URL은 90byte 제한을 훌쩍 넘겨서 SMS 접수 자체가 거부됨 — 짧은 리다이렉트 링크로 대체
    const shortLink = `https://carvior.store/api/v1/r/${booking.id}`;
    let detail = message?.trim() || '이전된 차량등록증을 보내드립니다.';
    let text = `[카비어] ${detail}\n${shortLink}`;
    while (Buffer.byteLength(text, 'utf-8') > 88 && detail.length > 1) {
      detail = detail.slice(0, -1);
      text = `[카비어] ${detail}…\n${shortLink}`;
    }

    // 실패를 조용히 삼키면 실제로는 문자가 안 갔는데도 "보냈습니다"로 표시되고, 체크박스도
    // 다시 열어보면 계속 살아있게 됨(전송 성공 여부로 잠그기 때문) — 그래서 대상별 실패를
    // 모아서 응답에 담아 관리자가 무엇이 실패했는지 알 수 있게 한다.
    const failures: string[] = [];
    for (const { target, phone } of targets) {
      const label = target === 'dealer' ? '딜러' : '고객';
      if (!phone) {
        failures.push(`${label}: 연락처가 없습니다.`);
        continue;
      }
      try {
        await this.solapiService.sendSms(phone, text);
        await this.smsBillingLogRepository.save({
          source: booking.source,
          bookingId: booking.id,
          carNumber: booking.carNumber,
          recipientContact: phone,
          recipient: target,
          purpose: 'registration-send',
        });
        if (target === 'dealer') booking.registrationSentToDealerAt = new Date();
        if (target === 'customer') booking.registrationSentToCustomerAt = new Date();
      } catch (e) {
        console.error(`[등록증 전송 실패] booking ${booking.id} → ${target}`, e);
        failures.push(`${label}: 문자 발송에 실패했습니다.`);
      }
    }

    const saved = await this.bookingRepository.save(booking);
    return { ...saved, sendFailures: failures };
  }

  /**
   * 등록증을 올려놓고 전송을 깜빡한 건을 24시간 뒤에 딜러에게 자동으로 보낸다.
   *
   * 사무장이 사진만 저장하고 체크박스를 안 누르면 아무에게도 안 가는데, 그 상태로
   * 며칠씩 묵히는 일이 있었다. 수동으로 이미 보냈으면 당연히 건너뛴다.
   * 대상은 애니원카 건만 — 다른 발주사는 지금처럼 수동이다(유저 지정).
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async autoSendPendingRegistrations() {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const due = await this.bookingRepository
      .createQueryBuilder('b')
      .where('b.source IN (:...sources)', { sources: ['anyone-motors', 'self-anyone-motors'] })
      .andWhere('b.transferredRegistrationUrl IS NOT NULL')
      .andWhere("b.transferredRegistrationUrl != ''")
      .andWhere('b.registrationSentToDealerAt IS NULL')
      .andWhere('b.registrationUploadedAt IS NOT NULL')
      .andWhere('b.registrationUploadedAt <= :cutoff', { cutoff: new Date(Date.now() - DAY_MS) })
      .andWhere('b.status != :cancelled', { cancelled: 'CANCELLED' })
      .getMany();

    if (due.length === 0) return;
    console.log(`[등록증 자동발송] 대상 ${due.length}건`);

    for (const booking of due) {
      const phone = booking.contact;
      if (!phone) {
        console.log(`🔕 [등록증 자동발송 생략] ${booking.carNumber} — 딜러 연락처 없음`);
        continue;
      }
      try {
        const text = `[카비어] 이전된 차량등록증을 보내드립니다.\nhttps://carvior.store/api/v1/r/${booking.id}`;
        await this.solapiService.sendSms(phone, text);
        await this.smsBillingLogRepository.save({
          source: booking.source,
          bookingId: booking.id,
          carNumber: booking.carNumber,
          recipientContact: phone,
          recipient: 'dealer',
          purpose: 'registration-send',
        });
        booking.registrationSentToDealerAt = new Date();
        await this.bookingRepository.save(booking);
        console.log(`[등록증 자동발송] ${booking.carNumber} → ${phone}`);
      } catch (e) {
        // 실패해도 registrationSentToDealerAt을 안 찍으므로 다음 주기에 다시 시도한다
        console.error(`[등록증 자동발송 실패] booking ${booking.id}`, e instanceof Error ? e.message : e);
      }
    }
  }

  /**
   * 접수 후 1시간이 지나도록 배정이 안 붙은 건을 신청자(딜러)에게 알린다.
   *
   * 자동배정이 실패하는 경우(담당 지역 진단사 없음 · 전원 활동중지 · 스케줄 충돌)에는
   * 관리자가 대시보드를 들여다볼 때까지 아무도 모르는 채로 시간만 흐른다. 딜러 입장에서는
   * 접수만 하고 아무 연락이 없으니 그냥 기다리다 다른 업체에 맡기게 된다 — 그 공백을 메운다.
   *
   * ⚠ 기본값은 "안 보냄"이다. UNASSIGNED_ALERT_ENABLED=true 일 때만 실제로 발송하고,
   *    그 전까지는 대상만 로그에 찍는다(ADMIN_API_STRICT와 같은 방식).
   *    배포 직후 쌓여 있던 과거 미배정 건이 한꺼번에 날아가는 사고를 막기 위한 것이니,
   *    로그에서 대상이 맞는지 하루 정도 보고 켤 것.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async alertUnassignedBookings() {
    const HOUR_MS = 60 * 60 * 1000;
    const now = Date.now();
    const enabled = process.env.UNASSIGNED_ALERT_ENABLED === 'true';

    const candidates = await this.bookingRepository
      .createQueryBuilder('b')
      .where('b.status = :pending', { pending: 'PENDING' })
      .andWhere('b.assignedDriverId IS NULL')
      .andWhere('b.unassignedAlertSentAt IS NULL')
      .andWhere('b.createdAt <= :cutoff', { cutoff: new Date(now - HOUR_MS) })
      // 켜는 시점에 밀려 있던 옛날 건까지 전부 문자가 나가면 안 되니 최근 24시간 접수분만 본다.
      .andWhere('b.createdAt >= :floor', { floor: new Date(now - 24 * HOUR_MS) })
      .getMany();

    const due = candidates.filter(b => {
      // 방문일이 한참 뒤인 예약은 애초에 자동배정 대상이 아니다(AUTO_ASSIGN_DAYS_THRESHOLD).
      // 그런 건에 "지연되고 있습니다"를 보내면 멀쩡한 예약을 사고처럼 알리는 꼴이 된다.
      // preferredDateTime은 "YYYY-MM-DD HH:mm" 벽시계 문자열이다(타임존 없음).
      const datePart = (b.preferredDateTime || '').slice(0, 10);
      if (datePart.length !== 10) return true; // 날짜 미정 건은 빨리 알려주는 게 맞다
      const visitMs = new Date(`${datePart}T00:00:00+09:00`).getTime();
      if (Number.isNaN(visitMs)) return true;
      const daysAhead = (visitMs - now) / (24 * HOUR_MS);
      // 이미 방문일이 지난 건은 지금 알려도 의미가 없다(관리자가 취소/재접수로 처리할 몫).
      return daysAhead >= -1 && daysAhead <= AUTO_ASSIGN_DAYS_THRESHOLD;
    });

    if (due.length === 0) return;
    console.log(`[미배정 지연안내] 대상 ${due.length}건 (발송 ${enabled ? 'ON' : 'OFF — 로그만'})`);

    for (const booking of due) {
      // 수신자는 "신청한 사람"이다 — 발주사 접수면 딜러(contact), 없으면 고객,
      // 둘 다 없으면 발주사 대표(배정 알림톡이 쓰는 폴백과 같은 규칙).
      const phone =
        this.pickPhone(booking.contact, booking.customerContact) ||
        (await this.findPartnerAdminPhone(booking.source));
      if (!phone) {
        console.log(`🔕 [미배정 지연안내 생략] ${booking.carNumber} — 받을 번호가 없음`);
        continue;
      }

      // 간편신청은 차량번호를 "미정"으로 접수하는 경우가 많다 — 그때는 번호 대신
      // 방문 예정일로 어느 건인지 알아보게 한다.
      const label =
        booking.carNumber && booking.carNumber !== '미정'
          ? booking.carNumber
          : booking.preferredDateTime?.slice(5, 16).replace('-', '/') || '';
      let text = `[카비어] ${label} 진단사 배정이 지연되고 있습니다. 확정되는 대로 안내드리겠습니다.`.replace('  ', ' ');
      // SMS는 90byte를 넘으면 접수 자체가 거부된다 — 넘치면 차량번호를 떼고 보낸다.
      // ⚠ 기준은 EUC-KR(한글 2byte)이다. Buffer.byteLength(utf-8)로 재면 한글이 3byte로
      //    잡혀서 90byte 안에 충분히 들어가는 문장도 전부 초과로 판정된다.
      if (euckrBytes(text) > 90) {
        text = '[카비어] 진단사 배정이 지연되고 있습니다. 확정되는 대로 안내드리겠습니다.';
      }

      if (!enabled) {
        console.log(`[미배정 지연안내·모의] #${booking.id} ${booking.carNumber} → ${phone} / ${text}`);
        continue;
      }

      try {
        await this.solapiService.sendSms(phone, text);
        await this.smsBillingLogRepository.save({
          source: booking.source,
          bookingId: booking.id,
          carNumber: booking.carNumber,
          recipientContact: phone,
          recipient: 'dealer',
          purpose: 'unassigned-delay',
        });
        booking.unassignedAlertSentAt = new Date();
        await this.bookingRepository.save(booking);
        console.log(`[미배정 지연안내] #${booking.id} ${booking.carNumber} → ${phone}`);
      } catch (e) {
        // unassignedAlertSentAt를 안 찍으므로 다음 주기에 다시 시도한다.
        console.error(`[미배정 지연안내 실패] #${booking.id}`, e instanceof Error ? e.message : e);
      }
    }
  }

  // SMS 90byte 제한 안에 넣으려고 S3 원본 URL 대신 이 짧은 리다이렉트 링크(/v1/r/:id)를 보낸다
  async getTransferredRegistrationUrl(id: number): Promise<string> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking?.transferredRegistrationUrl) throw new NotFoundException('등록증을 찾을 수 없습니다.');
    return booking.transferredRegistrationUrl;
  }

  // 관리자가 "긴급·당일배정"으로 수동 브로드캐스트 — 자동배정/평소 브로드캐스트는 스케줄(가용시간)과
  // 활동중 여부를 보고 대상을 거르는데, 이 경로는 그걸 전부 무시하고 승인된 진단사 전원에게 발송한다.
  // (예: 오늘 방문 건인데 등록된 스케줄상 아무도 안 맞거나 전원 활동중지 상태라 자동배정이 실패한 경우 —
  // 실제로는 그 시간에 여유 있는 진단사가 있을 수 있으니 최후 수단으로 강제 브로드캐스트)
  async broadcastUrgent(id: number) {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');

    booking.isUrgent = true;
    const saved = await this.bookingRepository.save(booking);

    try {
      const drivers = await this.driverRepository.find({ where: { status: 'APPROVED' } });
      const pushTargets = drivers.filter(d => d.pushToken);
      await Promise.all(
        pushTargets.map(d =>
          this.notificationsService.sendPush(
            d.pushToken,
            '🚨 긴급·당일배정 요청',
            `${saved.address} · ${saved.preferredDateTime} — 지금 가능하시면 예약 요청 탭에서 확인해주세요.`,
            { bookingId: saved.id },
          ),
        ),
      );
      console.log(`🚨 [긴급브로드캐스트] ${saved.carNumber} → 진단사 ${pushTargets.length}명에게 발송`);
    } catch (e) {
      console.error('❌ [긴급브로드캐스트 발송 실패]', (e as Error).message);
    }

    return saved;
  }

  // 에이전트 진단평가사가 예약대기 건을 다른 진단사에게 지정 배정
  async agentAssign(id: number, agentDriverId: string, targetDriverId: string, targetDriverName: string) {
    const agent = await this.driverRepository.findOne({ where: { id: Number(agentDriverId) } });
    if (!agent || agent.tier !== 'agent') {
      throw new BadRequestException('에이전트 진단평가사만 지정 배정할 수 있습니다.');
    }
    return this.assign(id, { id: targetDriverId, name: targetDriverName }, 'agent', agentDriverId);
  }

  // 일반 평가사가 담당 건을 진단/에이전트 등급에게 "라운딩" 요청
  // 평가사가 진단 시트에서 표시한 탁송 가능 여부를 저장한다.
  // 진단 완료 건은 앱이 완료 후 2시간까지만 시트를 열어주지만, 프론트 잠금만으론
  // API 직접 호출을 못 막으므로 여기서도 같은 기준으로 검증한다(리포트 수정과 동일).
  async setTransportStatus(
    id: number,
    data: { driverId: string; status: 'AVAILABLE' | 'CONDITIONAL' | 'UNAVAILABLE'; reasons?: string[]; note?: string },
  ) {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    if (String(booking.assignedDriverId) !== String(data.driverId)) {
      throw new BadRequestException('본인이 담당한 건만 표시할 수 있습니다.');
    }
    if (!['AVAILABLE', 'CONDITIONAL', 'UNAVAILABLE'].includes(data.status)) {
      throw new BadRequestException('탁송 상태 값이 올바르지 않습니다.');
    }

    const inspection = await this.inspectionRepository.findOne({
      where: { bookingId: id },
      select: ['bookingId', 'firstCompletedAt'],
    });
    const EDIT_WINDOW_MS = 2 * 60 * 60 * 1000;
    if (
      inspection?.firstCompletedAt &&
      Date.now() - new Date(inspection.firstCompletedAt).getTime() > EDIT_WINDOW_MS
    ) {
      throw new BadRequestException('수정 가능 시간(진단 완료 후 2시간)이 지났습니다.');
    }

    // 사유·기타메모는 조건부일 때만 의미가 있다. 가능/불가로 바꾸면 남아있던 사유를 비운다.
    booking.transportStatus = data.status;
    booking.transportReasons = data.status === 'CONDITIONAL' ? (data.reasons ?? []) : null;
    booking.transportNote = data.status === 'CONDITIONAL' ? (data.note?.trim() || null) : null;
    booking.transportCheckedAt = new Date();
    return this.bookingRepository.save(booking);
  }

  async requestRounding(id: number, driverId: string) {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    if (String(booking.assignedDriverId) !== String(driverId)) {
      throw new BadRequestException('본인이 담당한 건만 라운딩 요청할 수 있습니다.');
    }
    booking.roundingRequested = true;
    booking.roundingRequestedAt = new Date();
    const saved = await this.bookingRepository.save(booking);

    try {
      const targets = await this.driverRepository.find({
        where: [
          { status: 'APPROVED', isActive: true, tier: 'certified' },
          { status: 'APPROVED', isActive: true, tier: 'agent' },
        ],
      });
      const pushTargets = targets.filter(d => d.pushToken && String(d.id) !== String(driverId));
      await Promise.all(
        pushTargets.map(d =>
          this.notificationsService.sendPush(
            d.pushToken,
            '라운딩 요청이 있습니다 🙋',
            `${saved.address} · ${saved.preferredDateTime}`,
            { bookingId: saved.id },
          ),
        ),
      );
    } catch (e) {}

    return saved;
  }

  // 진단/에이전트 등급 진단사가 라운딩 요청을 수락 — 담당자가 그 사람으로 바뀜
  async acceptRounding(id: number, driverInfo: { id: string; name: string }) {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) throw new NotFoundException('해당 신청 내역을 찾을 수 없습니다.');
    if (!booking.roundingRequested) {
      throw new BadRequestException('이미 처리되었거나 요청되지 않은 건입니다.');
    }
    const previousDriverId = booking.assignedDriverId;

    booking.assignedDriverId = driverInfo.id;
    booking.assignedDriverName = driverInfo.name;
    booking.roundingRequested = false;
    booking.roundingRequestedAt = null;
    const saved = await this.bookingRepository.save(booking);

    try {
      if (previousDriverId) {
        const prevDriver = await this.driverRepository.findOne({ where: { id: Number(previousDriverId) } });
        if (prevDriver?.pushToken) {
          await this.notificationsService.sendPush(
            prevDriver.pushToken,
            '라운딩이 수락되었습니다',
            `${driverInfo.name} 평가사가 ${saved.carNumber} 건을 인계받았습니다.`,
            { bookingId: saved.id },
          );
        }
      }
    } catch (e) {}

    return saved;
  }

  // 진단사 취소 통계
  async getDriverCancelStats(driverId: string) {
    const logs = await this.cancelLogRepository.find({
      where: { driverId },
      order: { createdAt: 'DESC' },
    });

    const totalAssigned = await this.bookingRepository.count({
      where: { assignedDriverId: driverId },
    });

    const reasonCounts: Record<string, number> = {};
    for (const log of logs) {
      const r = log.cancelReason || '기타';
      reasonCounts[r] = (reasonCounts[r] || 0) + 1;
    }

    return {
      totalAssigned,
      totalCancelled: logs.length,
      cancelRate: totalAssigned > 0 ? Math.round((logs.length / totalAssigned) * 100) : 0,
      reasonCounts,
      recentLogs: logs.slice(0, 10),
    };
  }

  // CS 관리 페이지용 진단사 취소 로그 전체 목록 — COMPANY_ADMIN은 자사 의뢰(source) 건만 봐야 하므로
  // bookingId로 조인해서 해당 발주사 소속 로그만 필터링
  async findCancelLogs(source?: string) {
    if (!source) {
      return await this.cancelLogRepository.find({ order: { createdAt: 'DESC' } });
    }
    const bookings = await this.bookingRepository.find({ where: { source }, select: ['id'] });
    const bookingIds = bookings.map(b => b.id);
    if (bookingIds.length === 0) return [];
    return await this.cancelLogRepository.find({
      where: { bookingId: In(bookingIds) },
      order: { createdAt: 'DESC' },
    });
  }

  // 슈퍼관리자 페널티/우대 관리 — 활성(만료 안 된) 건만 진단사 이름과 함께 반환
  async listDriverPenalties() {
    const rows = await this.assignmentPenaltyRepository.find({
      where: { expiresAt: MoreThanOrEqual(new Date()) },
      order: { createdAt: 'DESC' },
    });
    const driverIds = [...new Set(rows.map(r => r.driverId))];
    const drivers = driverIds.length
      ? await this.driverRepository.find({ where: { id: In(driverIds.map(Number)) } })
      : [];
    const nameMap = new Map(drivers.map(d => [String(d.id), d.name]));
    return rows.map(r => ({
      ...r,
      driverName: nameMap.get(r.driverId) ?? '알수없음',
    }));
  }

  // 슈퍼관리자가 진단사에게 수동으로 페널티(로드밸런싱 +1) 또는 우대(-1)를 부여
  async createDriverPenalty(data: { driverId: string; type: 'penalty' | 'advantage'; days?: number; reason?: string }) {
    const days = data.days && data.days > 0 ? data.days : 7;
    return await this.assignmentPenaltyRepository.save({
      driverId: data.driverId,
      type: data.type,
      reason: data.reason || null,
      expiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
    });
  }

  // 페널티/우대 건 삭제(즉시 만료 처리와 동일한 효과)
  async deleteDriverPenalty(id: number) {
    await this.assignmentPenaltyRepository.delete(id);
    return { success: true };
  }
}
