import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { CarModelReview } from './entities/car-model-review.entity';
import { CarModelPhoto } from './entities/car-model-photo.entity';
import { BlurService } from '../blur/blur.service';
import { ALL_CAR_MODELS, CarModelEntry, findBySlug, matchCarModel } from './car-model-catalog';

/** 집계 캐시 수명. 진단이 실시간으로 쏟아지는 게 아니라 5분이면 충분하고, 공개 페이지라 DB를 보호해야 한다. */
const CACHE_TTL_MS = 5 * 60 * 1000;

/** 이 수 미만이면 비율을 "경향"으로 읽으면 안 된다 — 화면에 경고를 띄운다. */
export const LOW_SAMPLE_UNDER = 3;

type Verdict = 'normal' | 'abnormal' | 'unknown';

/**
 * 평가사 앱은 정상일 때 "이상 없음"을 저장한다(CarEvaluationSheet.tsx).
 * 빈 값은 **정상이 아니라 '모름'이다.** 빈 값을 정상으로 세면 진단을 덜 받은 차가
 * 멀쩡한 차로 둔갑하고, 비율이 통째로 거짓말이 된다.
 * (웹의 lib/inspectionSummary.ts와 같은 규칙을 의도적으로 맞춰 둔 것)
 */
function verdictOf(desc: unknown): Verdict {
  const v = typeof desc === 'string' ? desc.trim() : '';
  if (!v) return 'unknown';
  if (v === '이상 없음' || v === '없음' || v === '정상') return 'normal';
  return 'abnormal';
}

/** mysql 드라이버가 json 컬럼을 문자열로 줄 때가 있어 양쪽 다 받는다. */
function asJson<T>(v: unknown): T | null {
  if (v == null) return null;
  if (typeof v === 'object') return v as T;
  if (typeof v === 'string') {
    try { return JSON.parse(v) as T; } catch { return null; }
  }
  return null;
}

/** 공개 화면에 실명을 띄우지 않는다. "조재혁" → "조○○" */
export function maskName(name: string | null | undefined): string {
  const n = (name ?? '').trim();
  if (!n) return '카비어 회원';
  if (n.length === 1) return n;
  if (n.length === 2) return n[0] + '○';
  return n[0] + '○'.repeat(n.length - 2) + n[n.length - 1];
}

interface RawRow {
  bookingId: number;
  bCarModel: string | null;
  carSpecManufacturer: string | null;
  carSpecModel: string | null;
  carSpecBadge: string | null;
  iCarModel: string | null;
  mileage: number | null;
  repairCost: number | null;
  inspectionDetails: unknown;
  carStatus: unknown;
  photos: unknown;
  completedAt: Date | null;
}

/** 항목 하나의 집계 — "12대 중 7대"를 그대로 보여주려고 분모를 들고 다닌다. */
export interface IssueStat {
  key: string;
  label: string;
  abnormal: number;
  known: number;
  unknown: number;
}

export interface ModelAggregate {
  slug: string;
  maker: string;
  name: string;
  category: string;
  inspectedCount: number;
  avgMileage: number | null;
  avgRepairCost: number | null;
  repairCostKnown: number;
  issues: IssueStat[];
  avgTireTread: number | null;
  lastInspectedAt: string | null;
  lowSample: boolean;
}

const ISSUE_FIELDS: { key: string; label: string; field: string }[] = [
  { key: 'leak',    label: '누유·누수',  field: 'leakDesc' },
  { key: 'warning', label: '경고등',     field: 'warningDesc' },
  { key: 'engine',  label: '엔진',       field: 'engineDesc' },
  { key: 'drive',   label: '주행 상태',  field: 'driveDesc' },
  { key: 'options', label: '옵션 작동',  field: 'optionsDesc' },
];

@Injectable()
export class CarModelsService {
  private readonly logger = new Logger(CarModelsService.name);
  private cache: { at: number; byslug: Map<string, ModelAggregate>; rows: Map<string, RawRow[]> } | null = null;

  constructor(
    @InjectRepository(CarModelReview) private readonly reviewRepo: Repository<CarModelReview>,
    @InjectRepository(CarModelPhoto) private readonly photoRepo: Repository<CarModelPhoto>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly blur: BlurService,
  ) {}

  // ── 집계 ────────────────────────────────────────────────────────────

  /**
   * 완료된 진단을 전부 읽어 차종별로 묶는다.
   *
   * ⚠ 읽기 전용이다. 이 서비스는 inspections/bookings에 단 한 줄도 쓰지 않는다.
   * ⚠ 차량번호·차주명·주소는 여기서 아예 SELECT 하지 않는다. 뽑지 않으면 샐 일도 없다.
   */
  private async loadAll() {
    if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) return this.cache;

    const rows: RawRow[] = await this.ds.query(`
      SELECT b.id               AS bookingId,
             b.carModel         AS bCarModel,
             b.carSpecManufacturer,
             b.carSpecModel,
             b.carSpecBadge,
             i.carModel         AS iCarModel,
             i.mileage,
             i.repairCost,
             i.inspectionDetails,
             i.carStatus,
             i.photos,
             i.completedAt
        FROM inspections i
        JOIN bookings b ON b.id = i.bookingId
       WHERE i.completedAt IS NOT NULL
    `);

    const grouped = new Map<string, RawRow[]>();
    let unmatched = 0;
    for (const r of rows) {
      const entry = matchCarModel(
        [r.carSpecManufacturer, r.carSpecModel, r.carSpecBadge].filter(Boolean).join(' '),
        r.iCarModel,
        r.bCarModel,
      );
      if (!entry) { unmatched++; continue; }
      const list = grouped.get(entry.slug) ?? [];
      list.push(r);
      grouped.set(entry.slug, list);
    }
    if (unmatched) {
      // 사전에 없는 차는 "기타"로 뭉치지 않고 그냥 뺀다. 대신 몇 대나 빠졌는지는 남긴다 —
      // 이 숫자가 커지면 car-model-catalog.ts에 모델을 더 넣어야 한다는 신호다.
      this.logger.log(`[차구경] 차종 미매칭 ${unmatched}건 — 사전 보강 필요`);
    }

    const byslug = new Map<string, ModelAggregate>();
    for (const [slug, list] of grouped) {
      const entry = findBySlug(slug)!;
      byslug.set(slug, this.aggregate(entry, list));
    }

    this.cache = { at: Date.now(), byslug, rows: grouped };
    return this.cache;
  }

  private aggregate(entry: CarModelEntry, list: RawRow[]): ModelAggregate {
    const mileages = list.map((r) => Number(r.mileage)).filter((n) => Number.isFinite(n) && n > 0);
    const repairs = list.map((r) => Number(r.repairCost)).filter((n) => Number.isFinite(n) && n > 0);

    const issues: IssueStat[] = ISSUE_FIELDS.map(({ key, label, field }) => {
      let abnormal = 0, known = 0, unknown = 0;
      for (const r of list) {
        const d = asJson<Record<string, string>>(r.inspectionDetails);
        const v = verdictOf(d?.[field]);
        if (v === 'unknown') unknown++;
        else { known++; if (v === 'abnormal') abnormal++; }
      }
      return { key, label, abnormal, known, unknown };
    });

    const treads: number[] = [];
    for (const r of list) {
      const cs = asJson<{ tireTread?: { front?: number; back?: number } }>(r.carStatus);
      const f = Number(cs?.tireTread?.front), b = Number(cs?.tireTread?.back);
      const vals = [f, b].filter((n) => Number.isFinite(n) && n > 0);
      if (vals.length) treads.push(vals.reduce((a, c) => a + c, 0) / vals.length);
    }

    const avg = (ns: number[]) => (ns.length ? Math.round(ns.reduce((a, c) => a + c, 0) / ns.length) : null);
    const last = list
      .map((r) => (r.completedAt ? new Date(r.completedAt).getTime() : 0))
      .reduce((a, c) => Math.max(a, c), 0);

    return {
      slug: entry.slug,
      maker: entry.maker,
      name: entry.name,
      category: entry.category,
      inspectedCount: list.length,
      avgMileage: avg(mileages),
      avgRepairCost: avg(repairs),
      repairCostKnown: repairs.length,
      issues,
      avgTireTread: treads.length ? Math.round(avg(treads)!) : null,
      lastInspectedAt: last ? new Date(last).toISOString() : null,
      lowSample: list.length < LOW_SAMPLE_UNDER,
    };
  }

  // ── 공개 조회 ───────────────────────────────────────────────────────

  /** 차 구경 목록. all=true면 진단이 0대인 차종까지 포함(검색·후기 쓰기용). */
  async listModels(all = false) {
    const { byslug } = await this.loadAll();
    const [reviewStats, photos] = await Promise.all([this.reviewStatsBySlug(), this.photoBySlug()]);

    const cards = ALL_CAR_MODELS.map((m) => {
      const agg = byslug.get(m.slug);
      const rs = reviewStats.get(m.slug);
      return {
        slug: m.slug,
        maker: m.maker,
        name: m.name,
        category: m.category,
        inspectedCount: agg?.inspectedCount ?? 0,
        avgMileage: agg?.avgMileage ?? null,
        avgRepairCost: agg?.avgRepairCost ?? null,
        lastInspectedAt: agg?.lastInspectedAt ?? null,
        reviewCount: rs?.count ?? 0,
        avgRating: rs?.avg ?? null,
        photoUrl: photos.get(m.slug) ?? null,
        lowSample: (agg?.inspectedCount ?? 0) < LOW_SAMPLE_UNDER,
      };
    });

    // 사진이 없는 차종을 조금씩 채운다. 전엔 상세 페이지에서만 만들어서, 아무도
    // 눌러보지 않은 차종은 목록에서 영원히 실루엣으로 남았다(=아무도 안 누른다).
    // 응답을 막지 않고 뒤에서 돈다.
    void this.backfillPhotos(cards).catch((e) =>
      this.logger.error(`[차구경] 사진 채우기 실패: ${e.message}`));

    return all ? cards : cards.filter((c) => c.inspectedCount > 0 || c.reviewCount > 0);
  }

  /** 사진 채우기를 너무 자주 돌리지 않기 위한 쿨다운 — 번호판 감지가 CPU 추론이라 비싸다. */
  private lastBackfillAt = 0;
  private static readonly BACKFILL_COOLDOWN_MS = 20 * 1000;

  /**
   * 사진이 하나도 없는 차종 중 **진단을 제일 많이 한 것 한 개**만 골라 두 장을 만든다.
   * 한 번에 몰아서 만들면 classify-api가 죽는다. 페이지를 열 때마다 조금씩 쌓는다.
   */
  private async backfillPhotos(cards: { slug: string; inspectedCount: number; photoUrl: string | null }[]) {
    if (Date.now() - this.lastBackfillAt < CarModelsService.BACKFILL_COOLDOWN_MS) return;
    this.lastBackfillAt = Date.now();

    const target = cards
      .filter((c) => c.inspectedCount > 0 && !c.photoUrl)
      .sort((a, b) => b.inspectedCount - a.inspectedCount)[0];
    if (!target) return;

    const made = await this.ensurePhotos(target.slug, 2);
    if (made) this.logger.log(`[차구경] ${target.slug} 사진 ${made}장 생성`);
  }

  async getModel(slug: string) {
    const entry = findBySlug(slug);
    if (!entry) throw new NotFoundException('없는 차종입니다.');

    const { byslug } = await this.loadAll();
    const agg = byslug.get(slug) ?? {
      slug, maker: entry.maker, name: entry.name, category: entry.category,
      inspectedCount: 0, avgMileage: null, avgRepairCost: null, repairCostKnown: 0,
      issues: ISSUE_FIELDS.map(({ key, label }) => ({ key, label, abnormal: 0, known: 0, unknown: 0 })),
      avgTireTread: null, lastInspectedAt: null, lowSample: true,
    } as ModelAggregate;

    const [reviews, photoRows] = await Promise.all([
      this.listReviews(slug),
      this.photoRepo.find({ where: { modelSlug: slug }, order: { id: 'DESC' }, take: 24 }),
    ]);

    // 사진 만들기는 느리고(번호판 감지가 CPU 추론) 실패할 수 있어서 응답을 막지 않는다.
    void this.ensurePhotos(slug).catch((e) => this.logger.error(`[차구경] 사진 준비 실패: ${e.message}`));

    const neighbors = await this.neighborsOf(slug);

    return {
      ...agg,
      ...neighbors,
      // ⚠ publicUrl만 내보낸다. sourceUrl(원본, 번호판 보임)은 절대 응답에 넣지 말 것.
      photos: photoRows.filter((p) => p.publicUrl).map((p) => ({ url: p.publicUrl })),
      reviews,
      reviewCount: reviews.length,
      avgRating: reviews.length
        ? Math.round((reviews.reduce((a, r) => a + r.rating, 0) / reviews.length) * 10) / 10
        : null,
    };
  }

  /**
   * 목록과 **같은 순서**에서의 앞뒤 차종. 상세에서 "다음 차"로 계속 넘겨보게 하려는 것인데,
   * 순서가 목록과 다르면 넘기다가 아까 본 차가 또 나와서 끝이 안 보인다.
   * 끝에서는 반대쪽 끝으로 돌아간다 — 막다른 길에서 멈추는 것보다 계속 도는 게 낫다.
   */
  private async neighborsOf(slug: string) {
    const cards = await this.listModels(false);
    const ordered = [...cards].sort(
      (a, b) => b.inspectedCount - a.inspectedCount || b.reviewCount - a.reviewCount,
    );
    const i = ordered.findIndex((c) => c.slug === slug);
    if (i < 0 || ordered.length < 2) return { prev: null, next: null, position: null };

    const brief = (c: (typeof ordered)[number]) => ({
      slug: c.slug, maker: c.maker, name: c.name,
      photoUrl: c.photoUrl, inspectedCount: c.inspectedCount,
    });
    return {
      prev: brief(ordered[(i - 1 + ordered.length) % ordered.length]),
      next: brief(ordered[(i + 1) % ordered.length]),
      position: { index: i + 1, total: ordered.length },
    };
  }

  private async reviewStatsBySlug(): Promise<Map<string, { count: number; avg: number }>> {
    const rows: { modelSlug: string; c: string; a: string }[] = await this.ds.query(
      `SELECT modelSlug, COUNT(*) AS c, AVG(rating) AS a
         FROM car_model_reviews WHERE status = 'visible' GROUP BY modelSlug`,
    );
    return new Map(rows.map((r) => [r.modelSlug, { count: Number(r.c), avg: Math.round(Number(r.a) * 10) / 10 }]));
  }

  private async photoBySlug(): Promise<Map<string, string>> {
    const rows: { modelSlug: string; publicUrl: string }[] = await this.ds.query(
      `SELECT modelSlug, publicUrl FROM car_model_photos
        WHERE publicUrl IS NOT NULL ORDER BY id DESC`,
    );
    const m = new Map<string, string>();
    for (const r of rows) if (!m.has(r.modelSlug)) m.set(r.modelSlug, r.publicUrl);
    return m;
  }

  // ── 공개용 사진 준비 ────────────────────────────────────────────────

  /** 같은 차종 사진을 동시에 두 번 만들지 않기 위한 진행중 표시. */
  private readonly building = new Set<string>();

  /**
   * 이 차종의 검수 사진 중 아직 공개본이 없는 것을 골라 번호판을 가린 사본을 만든다.
   * 번호판 감지가 CPU 추론이라 한 번에 몇 장씩만 처리한다 — 페이지를 열 때마다 조금씩 쌓인다.
   */
  async ensurePhotos(slug: string, max = 4): Promise<number> {
    if (this.building.has(slug)) return 0;
    this.building.add(slug);
    try {
      const { rows } = await this.loadAll();
      const list = rows.get(slug) ?? [];
      if (!list.length) return 0;

      const done = await this.photoRepo.find({ where: { modelSlug: slug }, select: ['bookingId'] });
      const doneIds = new Set(done.map((d) => d.bookingId));

      let made = 0;
      for (const r of list) {
        if (made >= max) break;
        if (doneIds.has(r.bookingId)) continue;
        const photos = asJson<{ exterior?: string[] }>(r.photos);
        const src = photos?.exterior?.find((u) => typeof u === 'string' && u.startsWith('http'));
        if (!src) continue;

        const res = await this.blur.blurForPublic(src, `public/cars/${slug}/${r.bookingId}.jpg`);
        await this.photoRepo.save(
          this.photoRepo.create({
            modelSlug: slug,
            bookingId: r.bookingId,
            sourceUrl: src,
            publicUrl: res.publicUrl,
            plateCount: res.plateCount,
            faceCount: res.faceCount,
            state: res.state,
          }),
        );
        made++;

        // 감지기가 내려간 상태면 나머지도 전부 실패한다. 괜히 두드리지 말고 멈춘다.
        if (res.state === 'detector_down') {
          this.logger.warn('[차구경] 번호판 감지기가 응답하지 않아 사진 생성을 중단합니다.');
          break;
        }
      }
      return made;
    } finally {
      this.building.delete(slug);
    }
  }

  // ── 후기 ────────────────────────────────────────────────────────────

  async listReviews(slug: string) {
    const rows = await this.reviewRepo.find({
      where: { modelSlug: slug, status: 'visible' },
      order: { helpfulCount: 'DESC', id: 'DESC' },
      take: 100,
    });
    // ⚠ userId는 내보내지 않는다 — 누가 썼는지 짝지을 수 있게 되면 익명이 아니다.
    return rows.map((r) => ({
      id: r.id,
      displayName: r.displayName ?? '카비어 회원',
      rating: r.rating,
      goodText: r.goodText,
      badText: r.badText,
      carYear: r.carYear,
      trim: r.trim,
      ownedMonths: r.ownedMonths,
      verified: !!r.verifiedBookingId,
      helpfulCount: r.helpfulCount,
      createdAt: r.createdAt,
    }));
  }

  /** 이 사람이 이 차종으로 카비어 검차를 받은 적이 있으면 그 bookingId. 배지의 근거다. */
  private async findVerifiedBooking(userId: number, slug: string): Promise<number | null> {
    const [user] = await this.ds.query('SELECT phone FROM users WHERE id = ? LIMIT 1', [userId]);
    const digits = String(user?.phone ?? '').replace(/\D/g, '');
    if (digits.length < 9) return null;

    const rows: { id: number; carModel: string | null; carSpecModel: string | null; carSpecManufacturer: string | null }[] =
      await this.ds.query(
        `SELECT b.id, b.carModel, b.carSpecModel, b.carSpecManufacturer
           FROM bookings b
          WHERE REPLACE(REPLACE(b.contact, '-', ''), ' ', '') = ?
          ORDER BY b.id DESC LIMIT 50`,
        [digits],
      );
    for (const b of rows) {
      const m = matchCarModel(
        [b.carSpecManufacturer, b.carSpecModel].filter(Boolean).join(' '),
        b.carModel,
      );
      if (m?.slug === slug) return b.id;
    }
    return null;
  }

  async createReview(input: {
    slug: string;
    userId: number;
    rating: number;
    goodText?: string | null;
    badText?: string | null;
    carYear?: number | null;
    trim?: string | null;
    ownedMonths?: number | null;
  }) {
    const entry = findBySlug(input.slug);
    if (!entry) throw new BadRequestException('없는 차종입니다.');

    const rating = Math.round(Number(input.rating));
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
      throw new BadRequestException('별점은 1~5 사이여야 합니다.');
    }
    const good = (input.goodText ?? '').trim().slice(0, 1000);
    const bad = (input.badText ?? '').trim().slice(0, 1000);
    if (!good && !bad) throw new BadRequestException('좋았던 점이나 아쉬웠던 점 중 하나는 적어주세요.');

    const existing = await this.reviewRepo.findOne({ where: { modelSlug: input.slug, userId: input.userId } });
    if (existing) {
      throw new BadRequestException('이미 이 차종에 후기를 남기셨습니다. 수정하려면 기존 후기를 지워주세요.');
    }

    const verifiedBookingId = await this.findVerifiedBooking(input.userId, input.slug);

    // 표시용 이름은 **DB에서 읽는다.** 클라이언트가 보낸 이름을 쓰면 아무 이름이나
    // 적어 보내서 남인 척할 수 있다(검차 인증 배지와 겹치면 더 나쁘다).
    const [u] = await this.ds.query('SELECT name FROM users WHERE id = ? LIMIT 1', [input.userId]);

    const year = Number(input.carYear);
    const months = Number(input.ownedMonths);
    const saved = await this.reviewRepo.save(
      this.reviewRepo.create({
        modelSlug: input.slug,
        userId: input.userId,
        displayName: maskName(u?.name),
        rating,
        goodText: good || null,
        badText: bad || null,
        carYear: Number.isFinite(year) && year > 1980 && year < 2100 ? year : null,
        trim: (input.trim ?? '').trim().slice(0, 60) || null,
        ownedMonths: Number.isFinite(months) && months >= 0 && months < 600 ? months : null,
        verifiedBookingId,
        status: 'visible',
      }),
    );
    return { id: saved.id, verified: !!verifiedBookingId };
  }

  /** 본인 후기 삭제. 남의 걸 지우지 못하게 userId까지 조건에 넣는다. */
  async deleteOwnReview(id: number, userId: number) {
    const r = await this.reviewRepo.findOne({ where: { id } });
    if (!r) throw new NotFoundException('없는 후기입니다.');
    if (r.userId !== userId) throw new BadRequestException('본인이 쓴 후기만 지울 수 있습니다.');
    await this.reviewRepo.delete({ id, userId });
    return { ok: true };
  }

  /**
   * 신고. 자동으로 내리지 않는다 — 신고 한 번에 글이 사라지면 신고만으로 남의 글을
   * 지울 수 있다(reports 엔티티에 적어둔 원칙과 같다). 쌓아두고 운영이 본다.
   * 다만 누적이 임계를 넘으면 사람이 볼 때까지 잠시 가린다.
   */
  async reportReview(id: number) {
    const r = await this.reviewRepo.findOne({ where: { id } });
    if (!r) throw new NotFoundException('없는 후기입니다.');
    r.reportCount += 1;
    if (r.reportCount >= 3 && r.status === 'visible') {
      r.status = 'hidden';
      this.logger.warn(`[차구경] 후기 ${id} 신고 ${r.reportCount}건 — 검토 전까지 임시 숨김`);
    }
    await this.reviewRepo.save(r);
    return { ok: true, hidden: r.status === 'hidden' };
  }

  async markHelpful(id: number) {
    await this.reviewRepo.increment({ id }, 'helpfulCount', 1);
    return { ok: true };
  }

  // ── 운영 ────────────────────────────────────────────────────────────

  async adminSetStatus(id: number, status: 'visible' | 'hidden') {
    await this.reviewRepo.update({ id }, { status });
    return { ok: true };
  }

  async adminReported() {
    return this.reviewRepo.find({ where: {}, order: { reportCount: 'DESC', id: 'DESC' }, take: 100 });
  }

  /** 집계 캐시를 비운다(진단을 고친 직후 바로 반영하고 싶을 때). */
  invalidate() {
    this.cache = null;
  }
}
