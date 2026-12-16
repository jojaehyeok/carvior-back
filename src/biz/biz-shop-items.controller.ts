import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BizCallerGuard } from './biz-caller.guard';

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
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** 하이픈·공백을 떼고 숫자만 — 저장된 글자가 제각각이라 그대로 비교하면 갈린다. */
  private static digits(v: unknown): string {
    return String(v ?? '').replace(/[^0-9]/g, '');
  }

  @Get('shop-items')
  async shopItems(
    @Query('bizNumber') bizNumber?: string,
    @Query('limit') limit?: string,
  ): Promise<Record<string, unknown>> {
    const biz = BizShopItemsController.digits(bizNumber);
    // 덜 친 번호로 맞추면 엉뚱한 상사가 걸린다. 빈 칸끼리 묶이는 것도 막는다.
    if (biz.length < 10) return { bizNumber: '', members: [], rows: [] };

    const take = Math.min(Math.max(Number(limit) || 300, 1), 1000);

    /*
      ① 이 상사 사람들.

      승인된 소속만 본다. 번호만 같고 승인 전인 분을 넣으면, 신청만 해 두면 남의 상사
      매물이 보이는 꼴이 된다 — 승인이라는 절차를 둔 이유가 없어진다.
    */
    const members: { id: number; name: string; phone: string; altPhones: unknown }[] =
      await this.dataSource.query(
        `SELECT id, name, phone, altPhones
           FROM users
          WHERE shopStatus = 'approved'
            AND REPLACE(REPLACE(IFNULL(shopBizNumber, ''), '-', ''), ' ', '') = ?`,
        [biz],
      );
    if (!members.length) return { bizNumber: biz, members: [], rows: [] };

    const ids = members.map((m) => m.id);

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
        ORDER BY si.registeredAt DESC
        LIMIT ${take}`,
      [ids],
    );

    /*
      ③ 검차 신청 — 그분들이 넣은 것.

      bookings 에는 userId 가 없다. 접수할 때 적은 연락처(contact)만 있어서, 마이페이지와
      같은 방법으로 번호를 맞춘다 — 가입 번호(phone)와 본인 확인한 번호(altPhones).
      번호를 못 맞추면 안 보일 뿐이고, 남의 건이 섞이지는 않는다.
    */
    const phones = new Set<string>();
    for (const m of members) {
      const p = BizShopItemsController.digits(m.phone);
      if (p.length >= 10) phones.add(p);
      const alt = Array.isArray(m.altPhones) ? m.altPhones : [];
      for (const a of alt) {
        const d = BizShopItemsController.digits(a);
        if (d.length >= 10) phones.add(d);
      }
    }

    const bookings = phones.size
      ? await this.dataSource.query(
          `SELECT b.id, b.carNumber, b.carModel, b.carOwner, b.dealerName, b.contact,
                  b.address, b.preferredDateTime, b.status, b.source, b.requestType,
                  b.amount, b.assignedDriverName, b.createdAt,
                  EXISTS(SELECT 1 FROM inspections i WHERE i.bookingId = b.id) AS hasReport
             FROM bookings b
            WHERE REPLACE(REPLACE(IFNULL(b.contact, ''), '-', ''), ' ', '') IN (?)
            ORDER BY b.id DESC
            LIMIT ${take}`,
          [[...phones]],
        )
      : [];

    return {
      bizNumber: biz,
      members: members.map((m) => ({ id: m.id, name: m.name })),
      rows: [...items.map(toItemRow), ...bookings.map(toBookingRow)].sort(
        (a, b) => +new Date(b.at ?? 0) - +new Date(a.at ?? 0),
      ),
    };
  }
}

/** 목록 한 줄 — 매물과 검차가 같은 모양이어야 화면이 한 표로 그린다. */
function toItemRow(r: Record<string, any>) {
  let photo: string | null = null;
  try {
    const p = typeof r.photos === 'string' ? JSON.parse(r.photos) : r.photos;
    const flat = Object.values(p ?? {}).flat();
    photo = flat.map(String).filter(Boolean)[0] ?? null;
  } catch {
    photo = null;
  }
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
    photo: null,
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
