import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BizCallerGuard } from './biz-caller.guard';
import { SaleListingsService } from '../sale-listings/sale-listings.service';

/**
 * 비즈의 "상사매물" 화면이 읽는 자리.
 *
 * 왜 필요했나 — 상사 사람이 carvior.store 에서 매물을 올리거나 검차를 신청하면, 정작
 * 그 상사 화면(biz)에는 아무것도 안 떴다. 비즈 검차 목록은 발주사 코드
 * (booking.source = 'anyone-motors')로만 긁어오는데, carvior.store 에서 넣은 건은
 * source 가 DEALER_PARTNER_INSPECTION / CARVIOR_INSPECTION 이라 영영 안 걸린다.
 *
 * 그래서 **승인된 소속**으로 모은다. 사업자등록번호가 같고 대표님·사무장님이 승인하신
 * 분들(users.shopStatus='approved')이 올린 매물과 신청한 검차를 한 목록으로 준다.
 *
 * ⚠ 사업자등록번호는 **비즈 서버가 자기 테넌트에서 읽은 값**이어야 한다. 브라우저가
 *   보낸 값을 그대로 넘기면 아무 번호나 적어 넣고 남의 상사 매물을 통째로 볼 수 있다.
 *   (비즈 쪽 CarviorService.shopItems 주석 참고)
 */
@Controller('v1/internal/biz')
@UseGuards(BizCallerGuard)
export class BizShopItemsController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly saleListings: SaleListingsService,
  ) {}

  /** 하이픈·공백을 떼고 숫자만 — 저장된 글자가 제각각이라 그대로 비교하면 갈린다. */
  /**
   * 이 날짜 앞은 안 본다.
   *
   * 상사매물이 처음 열렸을 때 목록이 테스트 차로 덮였다. 접수·등록을 연습하던 자리라
   * 실제로 상사에서 돌릴 차가 아니고, 그런 줄이 열 줄 깔리면 진짜 다섯 대가 묻힌다.
   * 지우지는 않는다 — 카비어 쪽 기록은 그대로 두고, 이 화면에서만 가린다.
   * since 를 주면 그 날짜로 바꿔 볼 수 있다.
   */
  private static readonly DEFAULT_SINCE = '2026-11-01';

  /**
   * 끝 날짜 — 한 달치만 볼 때 쓴다.
   *
   * 없으면 null 이고, null 이면 조건을 아예 안 건다("그 뒤로 전부"). 기본값을 두지
   * 않는 까닭: 기본 끝 날짜가 있으면 그 날 이후에 올라온 차가 조용히 사라진다.
   */
  private static untilOf(raw?: string): string | null {
    const v = (raw ?? '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
  }

  /** 'YYYY-MM-DD' 만 받는다. 아무 글자나 SQL 에 넣지 않는다. */
  private static sinceOf(raw?: string): string {
    const v = (raw ?? '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : BizShopItemsController.DEFAULT_SINCE;
  }

  /**
   * 이 상사의 **승인된** 소속 — 손대도 되는 범위를 정하는 자리.
   *
   * 비즈에서 누르는 버튼이 카비어의 실제 매물을 바꾸기 시작했으니, "우리 상사 차가
   * 맞나"를 매번 여기서 다시 묻는다. 브라우저가 보낸 id 를 믿고 바꾸면 남의 상사
   * 매물을 내릴 수 있다.
   */
  private async approvedMembers(biz: string): Promise<{
    rows: { id: number; name: string; phone: string; altPhones: unknown }[];
    ids: number[];
    phones: Set<string>;
  }> {
    const rows: { id: number; name: string; phone: string; altPhones: unknown }[] =
      await this.dataSource.query(
        `SELECT id, name, phone, altPhones
           FROM users
          WHERE shopStatus = 'approved'
            AND REPLACE(REPLACE(IFNULL(shopBizNumber, ''), '-', ''), ' ', '') = ?`,
        [biz],
      );

    const phones = new Set<string>();
    for (const m of rows) {
      const p = BizShopItemsController.digits(m.phone);
      if (p.length >= 10) phones.add(p);
      const alt = Array.isArray(m.altPhones) ? m.altPhones : [];
      for (const a of alt) {
        const d = BizShopItemsController.digits(a);
        if (d.length >= 10) phones.add(d);
      }
    }
    return { rows, ids: rows.map((m) => m.id), phones };
  }

  /** 번호를 깎고, 덜 친 번호는 거절한다. 바꾸는 자리에서는 빈 칸끼리 묶이면 사고가 난다. */
  private static requireBiz(raw?: string): string {
    const biz = BizShopItemsController.digits(raw);
    if (biz.length < 10) throw new BadRequestException('상사 사업자등록번호가 없습니다.');
    return biz;
  }

  private static digits(v: unknown): string {
    return String(v ?? '').replace(/[^0-9]/g, '');
  }

  @Get('shop-items')
  async shopItems(
    @Query('bizNumber') bizNumber?: string,
    @Query('limit') limit?: string,
    @Query('since') since?: string,
    @Query('until') until?: string,
  ): Promise<Record<string, unknown>> {
    const biz = BizShopItemsController.digits(bizNumber);
    // 덜 친 번호로 맞추면 엉뚱한 상사가 걸린다. 빈 칸끼리 묶이는 것도 막는다.
    if (biz.length < 10) return { bizNumber: '', members: [], rows: [] };

    const take = Math.min(Math.max(Number(limit) || 300, 1), 1000);
    const from = BizShopItemsController.sinceOf(since);
    const to = BizShopItemsController.untilOf(until);
    /*
      끝 날짜는 "그 날까지 포함" 이다.

      registeredAt·createdAt 은 시각까지 있어서 <= '2026-12-31' 로 걸면 그 날 00:00
      뒤에 올라온 차가 통째로 빠진다 — 한 달치를 보는데 말일이 비어 보인다.
      그래서 다음 날 0시보다 앞인 것으로 센다.
    */
    const itemsUntil = to ? ' AND si.registeredAt < DATE_ADD(?, INTERVAL 1 DAY)' : '';
    const bookingsUntil = to ? ' AND b.createdAt < DATE_ADD(?, INTERVAL 1 DAY)' : '';

    /*
      ① 이 상사 사람들.

      승인된 소속만 본다. 번호만 같고 승인 전인 분을 넣으면, 신청만 해 두면 남의 상사
      매물이 보이는 꼴이 된다 — 승인이라는 절차를 둔 이유가 없어진다.
    */
    const { rows: members, ids, phones } = await this.approvedMembers(biz);
    if (!members.length) return { bizNumber: biz, members: [], rows: [] };

    /*
      ② 매물 — 그분들이 올린 것.

      사진은 첫 장만 보낸다. 목록 한 줄에 한 장이면 되고, 전부 보내면 응답이 몇 배가 된다.
      진단 리포트가 붙었는지는 inspections 를 걸어서 본다(store_items.hasReport 는
      접수 시점 값이라 나중에 올라온 리포트를 모른다).
    */
    const items = await this.dataSource.query(
      `SELECT si.id, si.carNumber, si.titleKo, si.trim, si.adminMemo, si.accident,
              si.year, si.mileage, si.fuel, si.transmission, si.colorKo, si.color,
              si.priceKRW, si.askingPrice, si.hidePrice, si.photos, si.status, si.saleStage,
              si.registeredAt, si.userId, si.selfRegistered, si.inspectedAt,
              u.name AS ownerName, u.phone AS ownerPhone,
              EXISTS(SELECT 1 FROM inspections i WHERE i.bookingId = si.bookingId) AS hasReport
         FROM store_items si
         LEFT JOIN users u ON u.id = si.userId
        WHERE si.userId IN (?)
          AND si.registeredAt >= ?${itemsUntil}
        ORDER BY si.registeredAt DESC
        LIMIT ${take}`,
      to ? [ids, from, to] : [ids, from],
    );

    /*
      ③ 검차 신청 — 그분들이 넣은 것.

      bookings 에는 userId 가 없다. 접수할 때 적은 연락처(contact)만 있어서, 마이페이지와
      같은 방법으로 번호를 맞춘다 — 가입 번호(phone)와 본인 확인한 번호(altPhones).
      번호를 못 맞추면 안 보일 뿐이고, 남의 건이 섞이지는 않는다.
    */
    const bookings = phones.size
      ? await this.dataSource.query(
          `SELECT b.id, b.carNumber, b.carModel, b.carOwner, b.dealerName, b.contact,
                  b.address, b.preferredDateTime, b.status, b.source, b.requestType,
                  b.amount, b.assignedDriverName, b.createdAt,
                  (SELECT i.photos FROM inspections i
                    WHERE i.bookingId = b.id ORDER BY i.id DESC LIMIT 1) AS photos,
                  (SELECT v.saleStatus FROM vehicles v
                    WHERE v.carNumber = b.carNumber LIMIT 1) AS saleStatus,
                  EXISTS(SELECT 1 FROM inspections i WHERE i.bookingId = b.id) AS hasReport
             FROM bookings b
            WHERE REPLACE(REPLACE(IFNULL(b.contact, ''), '-', ''), ' ', '') IN (?)
              AND b.createdAt >= ?
              -- 취소된 신청은 아예 안 보낸다. 가 본 사람이 없으니 차 사진도 값도
              -- 없고, "우리 상사에 뭐가 있나" 를 보는 목록에서는 줄만 차지한다.
              -- 취소 기록 자체는 카비어 쪽에 그대로 남는다.
              AND b.status <> 'CANCELLED'${bookingsUntil}
            ORDER BY b.id DESC
            LIMIT ${take}`,
          to ? [[...phones], from, to] : [[...phones], from],
        )
      : [];

    return {
      bizNumber: biz,
      since: from,
      until: to,
      members: members.map((m) => ({ id: m.id, name: m.name })),
      rows: [...items.map(toItemRow), ...bookings.map(toBookingRow)].sort(
        (a, b) => +new Date(b.at ?? 0) - +new Date(a.at ?? 0),
      ),
    };
  }


  /**
   * 판매완료 표시 — 상사에서 바로 누른다.
   *
   * 전에는 이 자리가 카비어 쪽에만 있어서, 상사에서 차를 팔고 나면 카비어 담당자에게
   * 연락해야 목록이 맞았다. 그 사이에 판 차가 계속 "판매중"으로 떠 있었다.
   *
   * 되돌릴 수 있어야 한다. 그래서 **바꾸기 전 상태를 적어 두고**(soldBackTo) 되돌릴
   * 때 그 값으로 돌린다. 'active' 로 일괄 복구하면, 아직 검토 중이던(pending) 매물이
   * 되돌리기 한 번에 게시돼 버린다 — 누른 사람은 되돌렸다고만 생각한다.
   */
  @Patch('shop-items/:id/sold')
  async markSold(
    @Param('id') id: string,
    @Body() body: { bizNumber?: string; sold?: boolean },
  ): Promise<Record<string, unknown>> {
    const biz = BizShopItemsController.requireBiz(body?.bizNumber);
    const itemId = Number(id);
    if (!Number.isInteger(itemId) || itemId <= 0) throw new BadRequestException('매물을 찾을 수 없습니다.');

    const { ids } = await this.approvedMembers(biz);
    if (!ids.length) throw new ForbiddenException('승인된 소속이 없습니다.');

    const [item] = await this.dataSource.query(
      `SELECT id, userId, status, soldBackTo, titleKo FROM store_items WHERE id = ? LIMIT 1`,
      [itemId],
    );
    if (!item) throw new NotFoundException('매물을 찾을 수 없습니다.');
    if (!ids.includes(Number(item.userId))) {
      throw new ForbiddenException('우리 상사 매물이 아닙니다.');
    }

    const sold = body?.sold !== false;
    if (sold) {
      if (item.status === 'sold') return { id: itemId, status: 'sold', changed: false };
      // 이미 내려간 차(종료·숨김)를 판매완료로 올리면 왜 내려갔는지가 지워진다
      if (item.status !== 'active' && item.status !== 'pending') {
        throw new BadRequestException('판매중이거나 검토중인 매물만 판매완료로 바꿀 수 있습니다.');
      }
      await this.dataSource.query(
        `UPDATE store_items SET status = 'sold', soldBackTo = ? WHERE id = ?`,
        [item.status, itemId],
      );
      return { id: itemId, status: 'sold', changed: true };
    }

    if (item.status !== 'sold') return { id: itemId, status: item.status, changed: false };
    const back = item.soldBackTo === 'active' || item.soldBackTo === 'pending' ? item.soldBackTo : 'pending';
    await this.dataSource.query(
      `UPDATE store_items SET status = ?, soldBackTo = NULL WHERE id = ?`,
      [back, itemId],
    );
    return { id: itemId, status: back, changed: true };
  }

  /**
   * 검차 끝난 차를 스마트옥션에 출품한다.
   *
   * 처음엔 개인 매물(store_items)로 올렸는데, 상사에서 올리는 차는 딜러에게 파는
   * 차다 — 개인 정찰제 자리가 아니다. 그래서 마이페이지의 "스마트옥션 출품" 과
   * **같은 함수**를 탄다(SaleListingsService.createSelfServiceListing).
   *
   * 출품 규칙을 여기에 베껴 쓰지 않는 까닭: 차주 동의·중복 출품 금지·입찰 기간이
   * 그 안에 들어 있다. 두 벌이 되면 한쪽만 고치는 날이 온다.
   *
   * ⚠ 출품된 차는 상사매물에 **매물 줄로 생기지 않는다**. 스마트옥션은 매물과
   *   다른 표(sale_listings)라서 그렇다. 대신 그 검차 줄에 "출품됨" 이 붙는다.
   */
  @Post('shop-items/from-booking')
  async listFromBooking(
    @Body()
    body: {
      bizNumber?: string;
      bookingId?: number;
      priceManWon?: number;
      contact?: string;
    },
  ): Promise<Record<string, unknown>> {
    const biz = BizShopItemsController.requireBiz(body?.bizNumber);
    const bookingId = Number(body?.bookingId);
    if (!Number.isInteger(bookingId) || bookingId <= 0) throw new BadRequestException('검차 건을 찾을 수 없습니다.');

    const price = Number(body?.priceManWon);
    if (!Number.isFinite(price) || price <= 0) throw new BadRequestException('희망가를 적어 주세요.');

    const contact = (body?.contact ?? '').trim();
    if (BizShopItemsController.digits(contact).length < 10) {
      throw new BadRequestException('연락처를 적어 주세요.');
    }

    const { rows: members, phones } = await this.approvedMembers(biz);
    if (!phones.size) throw new ForbiddenException('승인된 소속이 없습니다.');

    const [booking] = await this.dataSource.query(
      `SELECT id, carNumber, carModel, contact, status FROM bookings WHERE id = ? LIMIT 1`,
      [bookingId],
    );
    if (!booking) throw new NotFoundException('검차 건을 찾을 수 없습니다.');

    const bookingPhone = BizShopItemsController.digits(booking.contact);
    if (!phones.has(bookingPhone)) throw new ForbiddenException('우리 상사 검차 건이 아닙니다.');
    if (booking.status !== 'COMPLETED') {
      throw new BadRequestException('진단이 끝난 차만 출품할 수 있습니다.');
    }
    if (!(booking.carNumber ?? '').trim()) {
      throw new BadRequestException('차량번호가 없는 건은 출품할 수 없습니다.');
    }

    // 그 번호로 신청하신 분 이름을 차주로 단다 — 없으면 접수 때 적힌 차명이라도 쓴다
    const owner = members.find((m) => {
      if (BizShopItemsController.digits(m.phone) === bookingPhone) return true;
      const alt = Array.isArray(m.altPhones) ? m.altPhones : [];
      return alt.some((a) => BizShopItemsController.digits(a) === bookingPhone);
    });

    const listing = await this.saleListings.createSelfServiceListing(
      String(booking.carNumber).trim(),
      owner?.name ?? booking.carModel ?? '',
      contact,
      Math.round(price * 10000),
    );

    return { listingId: listing.id, carNumber: booking.carNumber, listed: true };
  }

  /**
   * 우리 상사로 온 소속 신청 — 비즈 대표님·사무장님이 보신다.
   *
   * 왜 비즈에서 보게 하나. 상사에서 "우리 직원"을 보는 자리는 비즈다. 소속 승인만
   * 카비어 대시보드로 가라고 하면, 대표님이 직원 하나 받을 때마다 두 제품을 오가야
   * 한다 — 게다가 대시보드는 카비어 운영자 화면이라 대표님 것이 아니다.
   *
   * 누가 부를 수 있는지는 상사 번호가 가른다. 그 번호는 비즈 서버가 자기 테넌트에서
   * 읽어서 넘긴다(브라우저 값 금지).
   */
  @Get('shop-applicants')
  async shopApplicants(@Query('bizNumber') bizNumber?: string): Promise<Record<string, unknown>> {
    const biz = BizShopItemsController.digits(bizNumber);
    if (biz.length < 10) return { rows: [] };

    const rows = await this.dataSource.query(
      `SELECT id, name, phone, email, companyName, shopStatus, shopRole, createdAt
         FROM users
        WHERE shopStatus = 'pending'
          AND REPLACE(REPLACE(IFNULL(shopBizNumber, ''), '-', ''), ' ', '') = ?
        ORDER BY id DESC
        LIMIT 200`,
      [biz],
    );
    return { rows };
  }

  /**
   * 소속 승인·거절 — 비즈 대표님·사무장님이 누르신다.
   *
   * ⚠ 상사 번호를 **다시 맞춰 본다.** id 만 받고 넘어가면 남의 상사 신청자 id 를
   *   적어 넣어 자기 밑으로 끌어올 수 있고, 그러면 그쪽 매물이 통째로 열린다.
   */
  @Patch('shop-applicants/:id')
  async reviewShopApplicant(
    @Param('id') id: string,
    @Body() body: { bizNumber?: string; action?: 'approve' | 'reject' },
  ): Promise<Record<string, unknown>> {
    const biz = BizShopItemsController.digits(body?.bizNumber);
    const action = body?.action;
    if (biz.length < 10) throw new BadRequestException('상사 사업자등록번호가 없습니다.');
    if (action !== 'approve' && action !== 'reject') {
      throw new BadRequestException('승인 또는 거절만 할 수 있습니다.');
    }

    const target = Number(id);
    const found = await this.dataSource.query(
      `SELECT id, name FROM users
        WHERE id = ?
          AND shopStatus = 'pending'
          AND REPLACE(REPLACE(IFNULL(shopBizNumber, ''), '-', ''), ' ', '') = ?
        LIMIT 1`,
      [target, biz],
    );
    if (!found?.length) throw new BadRequestException('우리 상사로 온 신청이 아닙니다.');

    await this.dataSource.query(
      `UPDATE users
          SET shopStatus = ?, shopApprovedAt = ?, shopApprovedBy = NULL
        WHERE id = ?`,
      [action === 'approve' ? 'approved' : 'rejected', action === 'approve' ? new Date() : null, target],
    );
    return { id: target, name: found[0].name, shopStatus: action === 'approve' ? 'approved' : 'rejected' };
  }
}

/**
 * 사진 꾸러미에서 한 장만.
 *
 * store_items 와 inspections 가 모양이 다르다(한쪽은 front/side…, 한쪽은
 * exterior/wheel…). 둘 다 "칸 이름 → 주소 배열"이라 칸 이름을 몰라도 펼 수 있다.
 * 글자로 저장돼 있을 수도, 이미 풀려 있을 수도 있어서 양쪽을 다 받는다.
 */
/**
 * 목록에 쓸 사진 한 장 — 외관 첫 장.
 *
 * 전에는 아무 칸이나 먼저 잡아서, 외관을 안 올린 차는 휠이나 엔진룸 사진이 대표로
 * 걸렸다. 한 줄에 한 장만 보이는 자리에서 그 사진은 어떤 차인지 알려 주지 않는다.
 * 외관이 없으면 차라리 비워 둔다 — 빈 칸은 "사진 없음"으로 읽히지만, 엔진룸은
 * 그 차가 원래 그렇게 생긴 줄로 읽힌다.
 */
function firstPhoto(raw: unknown): string | null {
  try {
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!p) return null;
    const ext = Array.isArray(p) ? p : (p as Record<string, unknown>).exterior;
    if (!Array.isArray(ext)) return null;
    return ext.map(String).filter(Boolean)[0] ?? null;
  } catch {
    return null;
  }
}

/** 목록 한 줄 — 매물과 검차가 같은 모양이어야 화면이 한 모양으로 그려진다. */
function toItemRow(r: Record<string, any>) {
  const photo = firstPhoto(r.photos);
  return {
    kind: 'item' as const,
    id: r.id,
    carNumber: r.carNumber || null,
    title: [r.titleKo, r.trim].filter(Boolean).join(' ').trim() || null,
    memo: r.adminMemo || null,
    accident: !!r.accident,
    hasReport: Number(r.hasReport) === 1,
    inspectedAt: r.inspectedAt || null,
    year: r.year || null,
    mileage: r.mileage ?? null,
    fuel: r.fuel || null,
    transmission: r.transmission || null,
    color: r.colorKo || r.color || null,
    // hidePrice 인 매물은 금액을 아예 안 보낸다 — 화면에서 가리면 응답에는 남는다.
    price: r.hidePrice ? null : (r.askingPrice ?? r.priceKRW ?? null),
    photo,
    ownerName: r.ownerName || null,
    ownerPhone: r.ownerPhone || null,
    status: r.status || null,
    saleStage: r.saleStage || null,
    selfRegistered: !!r.selfRegistered,
    at: r.registeredAt ?? null,
  };
}

function toBookingRow(r: Record<string, any>) {
  return {
    kind: 'booking' as const,
    id: r.id,
    carNumber: r.carNumber && r.carNumber !== '미정' ? r.carNumber : null,
    title: r.carModel || null,
    memo: r.address || null,
    accident: false,
    hasReport: Number(r.hasReport) === 1,
    inspectedAt: null,
    year: null,
    mileage: null,
    fuel: null,
    transmission: null,
    color: null,
    price: r.amount ?? null,
    // 평가사가 올린 외관 사진 — 그 차의 가장 정확한 모습이다
    photo: firstPhoto(r.photos),
    ownerName: r.dealerName || r.carOwner || null,
    ownerPhone: r.contact || null,
    status: r.status || null,
    saleStage: null,
    selfRegistered: false,
    /** 검차에만 있는 것 — 언제 가는지, 누가 가는지 */
    visitAt: r.preferredDateTime || null,
    driver: r.assignedDriverName || null,
    source: r.source || null,
    requestType: r.requestType || null,
    at: r.createdAt ?? null,
  };
}
