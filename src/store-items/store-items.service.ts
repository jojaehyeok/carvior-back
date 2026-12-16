import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { StoreItem } from './entities/store-item.entity';
import { computeAuctionEndAt } from './auction-time.util';
import { ComplianceService } from '../compliance/compliance.service';
import { SolapiService } from '../solapi/solapi.service';
import { BidsService } from '../bids/bids.service';

function genOwnerAccessToken(): string {
  return randomUUID().replace(/-/g, '').slice(0, 16);
}

// 진단완료(firstCompletedAt) 후 이 시간이 지나야 스마트옥션에 자동 게시됨
// (그 사이 진단사 자체수정 2h + 진단매니저 검수·수정 4h = 총 6h, 스펙을 두 번 검수 후 게시)
const AUTO_PUBLISH_DELAY_MS = 6 * 60 * 60 * 1000;

// 셀프등록 매물은 bookingId가 없거나(널) 실제 예약ID가 아닌 클라이언트 타임스탬프라서
// inspections.bookingId와 매칭이 안 될 수 있음 — 그런 경우 같은 차량번호로 이미 완료된
// (carHash 존재) 진단이 있으면 그걸로 대체 매칭. bookingId 매칭을 우선시하고,
// 없을 때만 carNumber로 폴백.
const INSPECTION_JOIN = `
  LEFT JOIN inspections i ON i.id = (
    SELECT i2.id FROM inspections i2
    WHERE i2.bookingId = si.bookingId
       OR (i2.carNumber = si.carNumber AND i2.carHash IS NOT NULL)
    ORDER BY (i2.bookingId = si.bookingId) DESC, i2.completedAt DESC
    LIMIT 1
  )
`;

// 매물 상세의 "카비어 진단 요약"(누유·경고등·주행·옵션)이 읽는 값. 이걸 안 내려주면
// 프런트가 기본값("없음"/"이상 없음")을 그대로 그려서, 실제로 누유가 기록된 차도
// 정상으로 보인다 — 반드시 목록/상세 모든 조회 경로에서 같이 내려줄 것.
function parseInspectionData(raw: unknown) {
  if (!raw) return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * 사업자등록번호에서 숫자만 남긴다.
 *
 * 같은 번호를 "123-45-67890" 으로도, "1234567890" 으로도 적어 두신다. 글자 그대로
 * 비교하면 같은 상사가 갈리는데 화면에는 아무 말이 없어서 아무도 모른다.
 */
function digitsOnly(v: unknown): string {
  return (v ?? '').toString().replace(/[^0-9]/g, '');
}
@Injectable()
export class StoreItemsService {
  constructor(
    @InjectRepository(StoreItem)
    private readonly repo: Repository<StoreItem>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly complianceService: ComplianceService,
    private readonly solapiService: SolapiService,
    private readonly bidsService: BidsService,
  ) {}

  async findAll(): Promise<any[]> {
    const rows = await this.dataSource.query(`
      SELECT si.*, i.carHash, i.firstCompletedAt, i.checkedDamages, i.repairCost, i.inspectionDetails AS inspectionData, i.video360Url,
        CASE WHEN i.carHash IS NOT NULL THEN 1 ELSE 0 END AS hasReport
      FROM store_items si
      ${INSPECTION_JOIN}
      ORDER BY
        CASE WHEN i.carHash IS NOT NULL THEN 0 ELSE 1 END,
        si.registeredAt DESC
    `);

    // store_items.accident은 등록 시 수동 입력값이라 실제 진단 결과(checkedDamages)와
    // 어긋날 수 있음 — 실제 손상마커가 하나라도 있으면 accident를 무조건 true로 덮어써서
    // "완전무사고"라고 잘못 표시되는 일이 없게 함(진단 데이터가 항상 최종 근거)
    for (const r of rows) {
      if (r.checkedDamages) {
        try {
          const damages = typeof r.checkedDamages === 'string' ? JSON.parse(r.checkedDamages) : r.checkedDamages;
          if (Array.isArray(damages) && damages.some((d: any) => Array.isArray(d) && d.length > 0)) {
            r.accident = true;
          }
          // 매물 상세의 "차량 상태"(부위별 손상 표시)가 쓰는 값 — 리포트에 이미 공개되는
          // 정보라 같이 내려준다. 37개 부위 × 손상기호 배열(리포트 PART_NAMES와 같은 순서).
          if (Array.isArray(damages)) r.damages = damages;
        } catch { /* 파싱 실패 시 기존 accident 값 유지 */ }
      }
      delete r.checkedDamages;
      // raw 쿼리라 json 컬럼이 문자열로 올 수 있다 — 프런트가 leakDesc 등을 바로 읽으므로 파싱해서 넘긴다.
      r.inspectionData = parseInspectionData(r.inspectionData);
    }

    const now = new Date();

    // 진단완료 후 4시간(수정 2h + 매니저 검토 2h) 지난 pending 매물 → 자동 게시
    // 단, 개인 매물(listingType='personal')은 카비어가 눈으로 검토한 뒤에만 공개한다 —
    // 개인이 올리는 매물이라 사진·가격·차량정보를 사람이 한 번 보고 올려야 한다.
    const toActivate = rows.filter((r: any) => {
      if (r.listingType === 'personal') return false;
      if (r.status !== 'pending' || !r.carHash || !r.firstCompletedAt) return false;
      return now.getTime() - new Date(r.firstCompletedAt).getTime() >= AUTO_PUBLISH_DELAY_MS;
    });
    for (const r of toActivate) {
      const auctionEndAt = computeAuctionEndAt(now);
      await this.dataSource.query(
        `UPDATE store_items SET status = 'active', auctionStartAt = ?, auctionEndAt = ? WHERE id = ?`,
        [now, auctionEndAt, r.id],
      );
      r.status = 'active';
      r.auctionStartAt = now;
      r.auctionEndAt = auctionEndAt;
    }

    // auctionStartAt/auctionEndAt이 없는 active 매물(경매 스케줄링 기능 추가 이전에
    // 이미 게시된 건) → 등록일 기준으로 마감시각을 보정해서 "진행중인데 마감" 오표시 방지
    const toBackfill = rows.filter((r: any) => r.status === 'active' && !r.auctionEndAt);
    for (const r of toBackfill) {
      const start = r.auctionStartAt ? new Date(r.auctionStartAt) : new Date(r.registeredAt ?? now);
      const auctionEndAt = computeAuctionEndAt(start);
      await this.dataSource.query(
        `UPDATE store_items SET auctionStartAt = ?, auctionEndAt = ? WHERE id = ?`,
        [start, auctionEndAt, r.id],
      );
      r.auctionStartAt = start;
      r.auctionEndAt = auctionEndAt;
    }

    // 마감시각이 지난 경매는 자동 마감 (낙찰 처리는 별도로 어드민이 확인)
    const toClose = rows.filter((r: any) =>
      r.status === 'active' && r.auctionEndAt && new Date(r.auctionEndAt).getTime() < now.getTime(),
    );
    if (toClose.length > 0) {
      const ids = toClose.map((r: any) => r.id);
      await this.dataSource.query(
        `UPDATE store_items SET status = 'closed' WHERE id IN (${ids.join(',')})`,
      );
      rows.forEach((r: any) => { if (ids.includes(r.id)) r.status = 'closed'; });
    }

    return rows;
  }

  /**
   * 마이페이지 매물 — 내 것, 그리고 **같은 상사 사람들 것**.
   *
   * 전에는 등록한 회원 번호로만 걸렀다. 그래서 상사에서 차를 올린 담당자가 쉬거나
   * 그만두면 그 차를 아무도 못 건드렸다 — 상사가 올린 차지 그 사람이 올린 차가
   * 아닌데도 그랬다.
   *
   * 묶는 기준은 상호명(users.companyName)이다. 다만 **딜러 승인을 받은 회원만** 센다.
   * 상호명은 회원이 직접 적는 값이라, 승인을 안 보면 아무나 가입해서 "애니원모터스"라고
   * 적는 것만으로 그 상사 매물을 전부 보고 고치게 된다. 승인은 카비어가 사업자등록증을
   * 보고 내주는 것이라 거기까지가 믿을 수 있는 선이다.
   *
   * 상호명을 매물에 박아 두지 않고 매번 users 를 보는 이유: 박아 두면 이미 올라가 있는
   * 매물을 전부 채워 넣어야 하고(백필), 사람이 상사를 옮기면 옛 상사에 남는다.
   * 대신 상호명을 고치면 그 사람 매물이 같이 옮겨간다 — 그게 맞는 쪽이라고 본다.
   *
   * 승인 안 된 회원·상호명이 빈 회원은 전과 똑같이 자기 것만 본다.
   */
  /**
   * 마이페이지에 뿌릴 내 매물 — **같은 상사 사람이 올린 것까지** 같이 준다.
   *
   * 담당자가 쉬거나 그만두면 그 차를 아무도 못 건드리던 것을 풀기 위한 것이다.
   *
   * 무엇으로 같은 상사라고 보는가 (2026-12-17, 유저 결정)
   * ------------------------------------------------
   * **사업자등록번호가 첫째다.** 나라가 준 번호라 한 상사에 하나뿐이고, 하이픈만
   * 떼면 비교가 끝난다. 상호는 회원이 직접 치는 글자라 "애니원모터스"와
   * "애니원 모터스"가 다른 상사로 갈렸다 — 그게 조용한 실패라 더 나빴다.
   * 무엇보다 상호는 흉내낼 수 있지만 사업자번호는 승인할 때 등록증과 대조한 값이다.
   *
   * 번호가 비어 있는 분이 섞여 있어서 번호 하나로만 묶지 않는다. 그렇게 하면 그분들은
   * 아무와도 안 묶이는데, 화면에는 아무 말이 없어서 아무도 모른다. 그래서 2단이다 —
   * **번호가 양쪽 다 있으면 번호로, 내 번호가 비어 있으면 예전처럼 상호로.**
   *
   * ⚠ 어느 쪽이든 딜러 승인(dealerStatus=approved)을 반드시 끼운다. 승인은 카비어가
   *   사업자등록증을 보고 내주는 것이라, 거기까지가 믿을 수 있는 선이다.
   */
  async findByUser(userId: number): Promise<any[]> {
    const me = await this.dataSource.query(
      `SELECT companyName, businessNumber, dealerStatus FROM users WHERE id = ? LIMIT 1`,
      [userId],
    );

    const approved = me?.[0]?.dealerStatus === 'approved';
    // 숫자만 남긴다 — 같은 번호를 "123-45-67890" 과 "1234567890" 으로 적어 두신다.
    const bizNo: string | null =
      approved && digitsOnly(me?.[0]?.businessNumber).length >= 10
        ? digitsOnly(me[0].businessNumber)
        : null;
    const shop: string | null =
      approved && !bizNo && String(me?.[0]?.companyName ?? '').trim()
        ? String(me[0].companyName).trim()
        : null;

    /*
      같은 상사를 가리는 조건 한 줄.

      사업자번호 쪽은 DB 에서도 하이픈을 떼고 본다 — 저장된 글자가 제각각이라
      그대로 비교하면 같은 상사가 갈린다. 길이로 한 번 더 거르는 이유: 숫자를
      덜 적어 두신 칸(빈 칸·"-" 만 있는 칸)이 서로 묶여 버리면 남의 상사 매물이 보인다.
    */
    const sameShop = bizNo
      ? `OR (su.dealerStatus = 'approved'
          AND LENGTH(REPLACE(REPLACE(IFNULL(su.businessNumber, ''), '-', ''), ' ', '')) >= 10
          AND REPLACE(REPLACE(su.businessNumber, '-', ''), ' ', '') = ?)`
      : shop
        ? "OR (su.dealerStatus = 'approved' AND su.companyName = ?)"
        : '';

    // findAll()과 동일하게 inspections를 JOIN해서 hasReport/carHash를 계산해야 함.
    // repo.find()로 store_items 원본만 반환하면 hasReport가 항상 기본값(false)이라
    // 이미 진단완료된 매물도 마이페이지에서 "검차 신청"이 다시 노출되는 버그가 있었음.
    const rows = await this.dataSource.query(
      `
      SELECT si.*, i.carHash, i.firstCompletedAt, i.repairCost, i.inspectionDetails AS inspectionData, i.video360Url,
        CASE WHEN i.carHash IS NOT NULL THEN 1 ELSE 0 END AS hasReport,
        CASE WHEN si.userId = ? THEN 1 ELSE 0 END AS mine,
        su.name AS registeredByName
      FROM store_items si
      ${INSPECTION_JOIN}
      LEFT JOIN users su ON su.id = si.userId
      WHERE si.userId = ?
        ${sameShop}
      ORDER BY si.registeredAt DESC
      `,
      bizNo ? [userId, userId, bizNo] : shop ? [userId, userId, shop] : [userId, userId],
    );
    for (const r of rows) {
      r.inspectionData = parseInspectionData(r.inspectionData);
      // 화면이 "내가 올린 것"과 "같은 상사 사람이 올린 것"을 가를 수 있게 한다
      r.mine = Number(r.mine) === 1;
    }
    return rows;
  }
  async findOne(id: number): Promise<StoreItem> {
    const item = await this.repo.findOneBy({ id });
    if (!item) throw new NotFoundException(`스토어 아이템 ${id}를 찾을 수 없습니다.`);
    return item;
  }

  // 딜바타(딜러 앱) 경매장 탭용 — findAll()의 자동게시/자동마감 로직은 그대로 재사용하되
  // (중복 구현 방지), 딜러에게 노출하면 안 되는 필드(adminMemo/sellerContact)는 제거하고
  // 입찰 가능한(active) 매물만 내려준다.
  async findActiveForDealer(): Promise<any[]> {
    const rows = await this.findAll();
    return rows
      // 개인 정찰제 매물은 경매 대상이 아니다 — 딜러 경매장에는 안 뜬다.
      // (딜러가 개인 매물을 보는 건 별도 화면이다)
      .filter((r: any) => r.status === 'active' && r.listingType !== 'personal')
      .map((r: any) => {
        const { adminMemo, sellerContact, ...safe } = r;
        return safe;
      });
  }

  // 일반 고객용(신규 고객 앱) 매물 목록 — 딜러용 필드(입찰/에스크로/탁송 진행상태,
  // 차주 연락처·차량번호 등)를 전부 걸러내고, 웹 /buy 페이지에 이미 공개로 노출되는
  // 항목만 화이트리스트로 반환한다. hidePrice가 켜진 매물은 가격을 숨긴다.
  private static readonly PUBLIC_FIELDS = [
    'id', 'titleKo', 'titleEn', 'trim', 'year', 'mileage', 'fuel', 'displacement',
    'transmission', 'color', 'colorKo', 'accident', 'priceKRW', 'priceUSD', 'category',
    'region', 'hasReport', 'location', 'doors', 'seats', 'inspectedAt', 'photos',
    'specs', 'options', 'views', 'likes', 'carHash', 'registeredAt',
    // 진단 요약(누유/경고등/주행/옵션) — 리포트 페이지에 이미 공개되는 항목이라 같이 내려준다.
    'inspectionData',
    // 360 회전 뷰어용 한바퀴 영상 — 매물 사진과 같은 수준의 공개 정보.
    'video360Url',
    // 부위별 손상 마커 — 리포트에 이미 공개되는 정보.
    'damages',
  ] as const;

  /**
   * 개인 정찰제 매물 목록(누구나 열람) — 개인끼리 직접 거래하는 매물이라 경매와 분리해서 낸다.
   * 카비어가 검토해서 active로 올린 것만 보이고, 진단 리포트가 붙은 매물이 위로 간다
   * (리포트가 있으면 사는 쪽이 믿고 보기 때문 — 검차를 받을 이유가 되기도 한다).
   */
  async findPersonalListings(): Promise<any[]> {
    const rows = await this.findAll();
    return rows
      .filter((r: any) => r.status === 'active' && r.listingType === 'personal')
      .map((r: any) => {
        const safe: Record<string, unknown> = {};
        for (const key of StoreItemsService.PUBLIC_FIELDS) safe[key] = r[key];
        safe.askingPrice = r.askingPrice;
        return safe;
      });
  }

  /**
   * 개인 매물 피드(앱 무한스크롤용).
   *
   * 위 findPersonalListings()와 목적이 다르다. 저쪽은 전체를 한 번에 내려주고 사진·진단요약·
   * 옵션까지 다 들어 있어서, 모바일에서 수십 대를 넘겨보면 수십 MB가 된다.
   * 여기서는 목록 카드에 실제로 그리는 값만 추린다(상세는 /:id로 다시 받는다).
   *
   * 커서는 id다. registeredAt으로 자르면 같은 시각 매물이 끼어 중복·누락이 생긴다.
   */
  async findPersonalFeed(params: { cursor?: number; limit?: number }): Promise<{
    items: any[];
    nextCursor: number | null;
  }> {
    const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 50);
    const cursor = Number(params.cursor) || 0;

    // 한 개 더 가져와서 "다음이 있는지"를 판단한다(따로 COUNT를 안 돌려도 된다)
    const rows = await this.dataSource.query(
      `
      SELECT si.id, si.titleKo, si.trim, si.year, si.mileage, si.fuel, si.region,
             si.accident, si.askingPrice, si.photos, si.registeredAt,
             i.checkedDamages,
             CASE WHEN i.carHash IS NOT NULL THEN 1 ELSE 0 END AS hasReport
      FROM store_items si
      ${INSPECTION_JOIN}
      WHERE si.listingType = 'personal' AND si.status = 'active'
        ${cursor ? 'AND si.id < ?' : ''}
      ORDER BY si.id DESC
      LIMIT ?
      `,
      cursor ? [cursor, limit + 1] : [limit + 1],
    );

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    const items = page.map((r: any) => {
      // 등록할 때 손으로 고른 accident보다 실제 진단 손상마커가 우선이다.
      // 이걸 빼면 손상이 기록된 차가 목록에서 "무사고"로 보인다(findAll과 같은 규칙).
      let accident = !!r.accident;
      if (r.checkedDamages) {
        try {
          const damages =
            typeof r.checkedDamages === 'string' ? JSON.parse(r.checkedDamages) : r.checkedDamages;
          if (Array.isArray(damages) && damages.some((d: any) => Array.isArray(d) && d.length > 0)) {
            accident = true;
          }
        } catch { /* 파싱 실패 시 입력값 유지 */ }
      }

      const photos = parseInspectionData(r.photos) as Record<string, string[]> | null;
      const photo = photos?.exterior?.[0] ?? Object.values(photos ?? {}).flat()[0] ?? null;

      return {
        id: r.id,
        titleKo: r.titleKo,
        trim: r.trim,
        year: r.year,
        mileage: r.mileage,
        fuel: r.fuel,
        region: r.region,
        accident,
        askingPrice: r.askingPrice,
        hasReport: !!r.hasReport,
        photo,
        registeredAt: r.registeredAt,
      };
    });

    return { items, nextCursor: hasMore ? page[page.length - 1].id : null };
  }

  async findOnePersonalListing(id: number): Promise<any> {
    const row = await this.findOneForDealer(id);
    if (row.status !== 'active' || row.listingType !== 'personal') {
      throw new NotFoundException(`매물 ${id}를 찾을 수 없습니다.`);
    }
    const safe: Record<string, unknown> = {};
    for (const key of StoreItemsService.PUBLIC_FIELDS) safe[key] = row[key];
    safe.askingPrice = row.askingPrice;
    // 판매자 평점 — 개인 거래는 상대가 어떤 사람인지가 전부라 매물 단계에서 같이 보여준다.
    // 후기 목록은 /v1/trade-reviews/users/:id 에서 따로 불러온다(이름은 첫 글자만 내려간다).
    safe.sellerUserId = row.userId ?? null;
    safe.sellerRating = null;
    safe.sellerReviewCount = 0;
    if (row.userId) {
      try {
        const [agg] = await this.dataSource.query(
          'SELECT COUNT(*) AS cnt, AVG(rating) AS avg FROM trade_reviews WHERE targetUserId = ?',
          [row.userId],
        );
        const cnt = Number(agg?.cnt ?? 0);
        safe.sellerReviewCount = cnt;
        safe.sellerRating = cnt > 0 ? Math.round(Number(agg.avg) * 10) / 10 : null;
      } catch {
        // 후기 테이블이 아직 없어도(첫 배포 직후) 매물 상세는 떠야 한다
      }
    }
    return safe;
  }

  async findActiveForPublic(): Promise<any[]> {
    const rows = await this.findAll();
    return rows
      .filter((r: any) => r.status === 'active')
      .map((r: any) => {
        const safe: Record<string, unknown> = {};
        for (const key of StoreItemsService.PUBLIC_FIELDS) safe[key] = r[key];
        if (r.hidePrice) {
          safe.priceKRW = null;
          safe.priceUSD = null;
        }
        return safe;
      });
  }

  async findOneForPublic(id: number): Promise<any> {
    const row = await this.findOneForDealer(id);
    if (row.status !== 'active') throw new NotFoundException(`스토어 아이템 ${id}를 찾을 수 없습니다.`);
    const safe: Record<string, unknown> = {};
    for (const key of StoreItemsService.PUBLIC_FIELDS) safe[key] = row[key];
    if (row.hidePrice) {
      safe.priceKRW = null;
      safe.priceUSD = null;
    }
    return safe;
  }

  async findOneForDealer(id: number): Promise<any> {
    const rows = await this.dataSource.query(`
      SELECT si.*, i.carHash, i.firstCompletedAt, i.repairCost, i.inspectionDetails AS inspectionData, i.video360Url, i.checkedDamages,
        CASE WHEN i.carHash IS NOT NULL THEN 1 ELSE 0 END AS hasReport
      FROM store_items si
      ${INSPECTION_JOIN}
      WHERE si.id = ?
    `, [id]);
    if (!rows[0]) throw new NotFoundException(`스토어 아이템 ${id}를 찾을 수 없습니다.`);
    const { adminMemo, sellerContact, checkedDamages, ...safe } = rows[0];
    safe.inspectionData = parseInspectionData(safe.inspectionData);
    const parsedDamages = parseInspectionData(checkedDamages);
    safe.damages = Array.isArray(parsedDamages) ? parsedDamages : null;
    return safe;
  }

  // 관리자가 대시보드에서 낙찰 딜러의 차대금 입금(에스크로 예치)을 육안으로 확인하고 누르는 버튼 —
  // winner_selected 상태에서 이걸 확인해야 in_transit(탁송중)으로 넘어갈 수 있음.
  async confirmDeposit(id: number): Promise<StoreItem> {
    const item = await this.repo.findOneBy({ id });
    if (!item) throw new NotFoundException(`스토어 아이템 ${id}를 찾을 수 없습니다.`);
    if (item.depositConfirmed) return item; // 이미 확인 처리된 건 — 중복 클릭 방지

    item.depositConfirmed = true;
    item.depositConfirmedAt = new Date();
    return this.repo.save(item);
  }

  // 에스크로로 보관 중이던 차대금을 관리자가 실제로 차주 계좌에 송금한 뒤 확인하는 버튼 —
  // 탁송 시작(in_transit) 이후에만 의미가 있음. 실제 송금은 관리자가 수동으로 처리하고
  // 여기선 "지급했다"는 상태만 기록(은행 API 연동 아님).
  async confirmSellerPayout(id: number): Promise<StoreItem> {
    const item = await this.repo.findOneBy({ id });
    if (!item) throw new NotFoundException(`스토어 아이템 ${id}를 찾을 수 없습니다.`);
    if (item.sellerPayoutConfirmed) return item; // 이미 확인 처리된 건 — 중복 클릭 방지

    item.sellerPayoutConfirmed = true;
    item.sellerPayoutConfirmedAt = new Date();
    return this.repo.save(item);
  }

  async create(data: Partial<StoreItem>): Promise<StoreItem> {
    if (data.carNumber) {
      const exists = await this.repo.findOne({ where: { carNumber: data.carNumber } });
      if (exists) throw new ConflictException('이미 등록된 차량번호입니다.');
    }

    // 셀프등록도 일반 매물과 동일하게 pending으로 시작 — 대시보드의 기존 "입금확인 후
    // 승인" 게이트(store-list.tsx)를 그대로 거쳐야 함. 여기서 바로 active로 만들면
    // 관리자 승인 없이 아무나 등록한 매물이 즉시 노출돼버림.
    const registrationOcr = (data as any).registrationOcr;
    delete (data as any).registrationOcr; // StoreItem 컬럼이 아니므로 저장 전에 제거

    const item = this.repo.create({ ...data, status: 'pending', ownerAccessToken: genOwnerAccessToken() });
    const saved = await this.repo.save(item);

    // 자동차관리법 시행규칙 제144조의3 — 셀프등록 시 프론트에서 이미 스캔해둔 등록증
    // OCR 결과가 있으면 3년 보관 기록으로 스냅샷. 실패해도 매물 등록은 이미 끝남.
    if (registrationOcr) {
      this.complianceService
        .captureFromParsedOcr({
          ocr: registrationOcr,
          storeItemId: saved.id,
          plateNumberFallback: saved.carNumber,
        })
        .catch(() => { /* 로그는 서비스 내부에서 이미 남김 */ });
    }

    return saved;
  }

  async update(id: number, data: Partial<StoreItem>): Promise<StoreItem> {
    const item = await this.repo.findOneBy({ id });
    if (!item) throw new NotFoundException(`스토어 아이템 ${id}를 찾을 수 없습니다.`);

    // pending → active로 승인되는 시점(진단완료 자동게시든, 셀프등록 관리자 승인이든)에
    // 경매 시작/마감 시각이 아직 없으면 그때 처음 세팅 — "등록일"이 아니라 "승인일" 기준으로
    // 48h/72h 카운트가 시작되게 함
    if (data.status === 'active' && item.status !== 'active' && !item.auctionStartAt) {
      const now = new Date();
      data.auctionStartAt = now;
      data.auctionEndAt = computeAuctionEndAt(now);
      if (!item.ownerAccessToken) data.ownerAccessToken = genOwnerAccessToken();
    }

    // saleStage 전환 시 해당 단계 타임스탬프 자동 스탬프 (호출부가 직접 안 챙겨도 되게)
    if (data.saleStage && data.saleStage !== item.saleStage) {
      const now = new Date();
      if (data.saleStage === 'winner_selected' && !item.winnerSelectedAt) data.winnerSelectedAt = now;
      if (data.saleStage === 'in_transit' && !item.inTransitAt) data.inTransitAt = now;
      if (data.saleStage === 'transit_done' && !item.transitDoneAt) data.transitDoneAt = now;
      if (data.saleStage === 'completed' && !item.completedAt) data.completedAt = now;
    }

    Object.assign(item, data);
    return this.repo.save(item);
  }

  async findByToken(token: string): Promise<StoreItem> {
    const item = await this.repo.findOneBy({ ownerAccessToken: token });
    if (!item) throw new NotFoundException('매물을 찾을 수 없습니다.');
    return item;
  }

  // 차주가 익명 토큰 페이지에서 "판매요청" — 확정 아님, 관리자 알림만 발송.
  // 실제 낙찰 확정은 관리자가 대시보드에서 bids.service.ts:selectWinner()로 처리.
  async requestSale(token: string, bidId: number): Promise<{ ok: true }> {
    const item = await this.findByToken(token);
    if (item.status !== 'active') throw new BadRequestException('이미 처리된 매물입니다.');

    const bids = await this.bidsService.findByItem(item.id);
    const bid = bids.find((b) => b.id === bidId);
    if (!bid) throw new NotFoundException('입찰 내역을 찾을 수 없습니다.');

    item.ownerRequestedBidId = bid.id;
    item.ownerRequestedAt = new Date();
    await this.repo.save(item);

    try {
      const priceMan = Math.round(Number(bid.amount) / 10_000);
      await this.solapiService.sendSms(
        '01022856017',
        `[카비어]${item.carNumber || ''} 차주가 ${bid.dealerName}(${priceMan}만) 판매요청, 확정필요`,
      );
    } catch {
      // 알림 실패해도 요청 저장은 정상 처리
    }

    return { ok: true };
  }

  // 차주가 마이페이지에서 "탁송 신청하기"를 눌렀을 때 — 차대금 입금확인 전에는 탁송을 준비할
  // 이유가 없으니 depositConfirmed가 true여야만 신청 가능. 실제 탁송기사 배정은 관리자가
  // 대시보드에서 이 희망일시를 보고 수동으로 진행한다(자동 배정 아님).
  async requestTransport(token: string, preferredDateTime: string): Promise<StoreItem> {
    const item = await this.findByToken(token);
    if (!item.depositConfirmed) {
      throw new BadRequestException('차대금 입금 확인 후에 탁송을 신청할 수 있습니다.');
    }
    if (!preferredDateTime?.trim()) {
      throw new BadRequestException('탁송 희망 일시를 입력해주세요.');
    }

    item.transportPreferredDateTime = preferredDateTime;
    item.transportRequestedAt = new Date();
    const saved = await this.repo.save(item);

    try {
      await this.solapiService.sendSms(
        '01022856017',
        `[카비어]${item.carNumber || ''} 차주 탁송신청 희망일시:${preferredDateTime}`,
      );
    } catch {
      // 알림 실패해도 신청 저장은 정상 처리
    }

    return saved;
  }

  async remove(id: number): Promise<void> {
    const item = await this.repo.findOneBy({ id });
    if (!item) throw new NotFoundException(`스토어 아이템 ${id}를 찾을 수 없습니다.`);
    await this.repo.remove(item);
  }

  async getStats(id: number): Promise<{ views: number; likes: number }> {
    const row = await this.repo.findOne({ where: { id }, select: ['views', 'likes'] });
    return { views: row?.views ?? 0, likes: row?.likes ?? 0 };
  }

  async updateStats(id: number, action: string): Promise<{ views: number; likes: number }> {
    if (action === 'view') {
      await this.dataSource.query('UPDATE store_items SET views = views + 1 WHERE id = ?', [id]);
    } else if (action === 'like') {
      await this.dataSource.query('UPDATE store_items SET likes = likes + 1 WHERE id = ?', [id]);
    } else if (action === 'unlike') {
      await this.dataSource.query('UPDATE store_items SET likes = GREATEST(0, likes - 1) WHERE id = ?', [id]);
    }
    return this.getStats(id);
  }
}
