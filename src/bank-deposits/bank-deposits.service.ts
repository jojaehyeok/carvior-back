import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThanOrEqual, Repository } from 'typeorm';
import { BankDeposit } from './entities/bank-deposit.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingsService } from '../bookings/bookings.service';
import { namesLookSame, parseBankSms } from './sms-parser';
import { postWebhookText } from '../bookings/intake-webhook.util';

/** 이 기간 안에 들어온 미확인 계좌이체 건만 후보로 본다. */
const CANDIDATE_WINDOW_DAYS = 30;

/** 매칭이 끝난 건을 실제로 입금확인 처리할지. 꺼져 있으면 "이랬을 것"만 기록한다. */
const autoConfirmEnabled = () => process.env.DEPOSIT_AUTO_CONFIRM_ENABLED === 'true';

@Injectable()
export class BankDepositsService {
  private readonly logger = new Logger(BankDepositsService.name);

  constructor(
    @InjectRepository(BankDeposit)
    private readonly depositRepo: Repository<BankDeposit>,
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    private readonly bookingsService: BookingsService,
  ) { }

  /**
   * 은행 문자 한 통을 받아 기록하고, 맞는 신청 건을 찾는다.
   *
   * 중복 문자(중계 앱의 재시도)는 따로 막지 않는다 — 두 번째 문자가 왔을 때는
   * 그 건이 이미 depositConfirmed=true라서 후보에서 빠지고 NO_MATCH로 떨어진다.
   * 막는 장치를 또 두는 것보다 이쪽이 단순하고, 기록은 둘 다 남는 편이 낫다.
   */
  async ingestSms(raw: string): Promise<BankDeposit> {
    const parsed = parseBankSms(raw);

    const row = this.depositRepo.create({
      raw,
      direction: parsed.direction,
      amount: parsed.amount,
      depositorName: parsed.depositorName,
      balanceAfter: parsed.balanceAfter,
      accountMasked: parsed.accountMasked,
      occurredAt: parsed.occurredAt,
      matchStatus: 'NO_MATCH',
      matchedBookingId: null,
      matchNote: null,
    });

    // ── 매칭 대상이 아닌 문자들 ───────────────────────────────────────────
    if (parsed.direction === 'WITHDRAWAL') {
      row.matchStatus = 'WITHDRAWAL';
      row.matchNote = '출금 알림 — 매칭 대상 아님';
      return this.depositRepo.save(row);
    }
    if (parsed.direction !== 'DEPOSIT' || parsed.amount == null) {
      // 형식을 못 읽은 것이지 쓸모없는 문자가 아니다. 원문을 남기고 소리를 낸다.
      row.matchStatus = 'UNPARSED';
      row.matchNote = '문자 형식을 읽지 못했습니다. 원문을 보고 파서를 고쳐야 합니다.';
      const saved = await this.depositRepo.save(row);
      this.logger.warn(`[입금문자 파싱실패] ${raw.slice(0, 120)}`);
      await postWebhookText(
        `⚠️ 읽지 못한 은행 문자\n${raw.slice(0, 300)}`,
        'deposit.unparsed',
        { depositId: saved.id },
      );
      return saved;
    }

    // ── 후보 추리기 ───────────────────────────────────────────────────────
    const floor = new Date(Date.now() - CANDIDATE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const open = await this.bookingRepo.find({
      where: {
        paymentMethod: 'BANK_TRANSFER',
        depositConfirmed: false,
        createdAt: MoreThanOrEqual(floor),
      },
    });
    // 취소·완료된 건에 입금을 붙이면 안 된다 — 붙는 순간 배정이 다시 돈다.
    const alive = open.filter(b => b.status !== 'CANCELLED' && b.status !== 'COMPLETED');

    // 청구액은 depositAmount(끝자리를 건별로 다르게 한 금액)가 우선이다.
    // 옛 건은 depositAmount가 없어서 amount로 떨어진다.
    const askedOf = (b: Booking) => b.depositAmount ?? b.amount ?? null;
    const exact = alive.filter(b => askedOf(b) === parsed.amount);

    let picked: Booking | null = null;
    let note = '';

    if (exact.length === 1) {
      picked = exact[0];
      note = `금액 ${parsed.amount!.toLocaleString()}원 단독 일치`;
    } else if (exact.length > 1) {
      // 금액이 겹치면 이름으로 좁힌다. 은행이 이름을 자르므로 "앞부분 일치"로 본다.
      const byName = exact.filter(b => namesLookSame(parsed.depositorName, b.dealerName));
      if (byName.length === 1) {
        picked = byName[0];
        note = `금액 일치 ${exact.length}건 중 입금자명(${parsed.depositorName})으로 특정`;
      } else {
        note =
          `금액 ${parsed.amount!.toLocaleString()}원에 ${exact.length}건이 걸립니다 ` +
          `(${exact.map(b => `#${b.id} ${b.dealerName ?? ''}`).join(', ')}) — 사람이 골라야 합니다.`;
      }
    } else {
      // 금액이 안 맞으면 확정하지 않는다. 다만 이름이 비슷한 건이 있으면 적어둔다 —
      // 손님이 금액을 잘못 넣은 경우가 대부분이라 그 힌트가 바로 단서가 된다.
      const nameHits = alive.filter(b => namesLookSame(parsed.depositorName, b.dealerName));
      note = nameHits.length
        ? `금액이 맞는 건이 없습니다. 입금자명이 비슷한 건: ` +
          nameHits.map(b => `#${b.id} ${b.dealerName ?? ''} ${askedOf(b)?.toLocaleString() ?? '?'}원`).join(', ')
        : '맞는 신청 건이 없습니다 (중복 문자이거나 검차와 무관한 입금일 수 있습니다).';
    }

    // ── 확정 또는 모의 ────────────────────────────────────────────────────
    if (!picked) {
      row.matchStatus = exact.length > 1 ? 'AMBIGUOUS' : 'NO_MATCH';
      row.matchNote = note;
      const saved = await this.depositRepo.save(row);
      await this.notify(saved, null);
      return saved;
    }

    row.matchedBookingId = picked.id;
    row.matchNote = note;

    if (!autoConfirmEnabled()) {
      row.matchStatus = 'SIMULATED';
      row.matchNote = `[모의] ${note} → #${picked.id} ${picked.carNumber} 입금확인·배정했을 것`;
      const saved = await this.depositRepo.save(row);
      this.logger.log(`[입금 자동확인·모의] #${picked.id} ${picked.carNumber} ← ${parsed.amount}원`);
      await this.notify(saved, picked);
      return saved;
    }

    try {
      await this.bookingsService.confirmDeposit(picked.id);
      row.matchStatus = 'AUTO_CONFIRMED';
      this.logger.log(`✅ [입금 자동확인] #${picked.id} ${picked.carNumber} ← ${parsed.amount}원`);
    } catch (e) {
      // 확정에 실패해도 입금 기록은 남겨야 한다 — 사람이 손으로 이어받을 수 있게.
      row.matchStatus = 'AMBIGUOUS';
      row.matchNote = `${note} / 자동 확정 실패: ${e instanceof Error ? e.message : e}`;
      this.logger.error(`❌ [입금 자동확인 실패] #${picked.id}`, e as Error);
    }
    const saved = await this.depositRepo.save(row);
    await this.notify(saved, picked);
    return saved;
  }

  /** 대시보드·확인용 목록. 최근 것부터. */
  async list(limit = 100): Promise<BankDeposit[]> {
    return this.depositRepo.find({
      order: { id: 'DESC' },
      take: Math.min(Math.max(limit, 1), 500),
    });
  }

  private async notify(row: BankDeposit, booking: Booking | null): Promise<void> {
    const head =
      row.matchStatus === 'AUTO_CONFIRMED' ? '✅ 입금 확인 → 배정 진행'
        : row.matchStatus === 'SIMULATED' ? '🧪 입금 매칭(모의 — 아무것도 바꾸지 않았습니다)'
          : row.matchStatus === 'AMBIGUOUS' ? '❓ 입금 — 어느 건인지 모르겠습니다'
            : '💰 입금 — 맞는 신청 건 없음';

    const lines = [
      head,
      `금액: ${row.amount?.toLocaleString() ?? '?'}원`,
      `입금자: ${row.depositorName ?? '(이름 없음)'}`,
      booking ? `신청: #${booking.id} ${booking.carModel ?? ''} ${booking.carNumber} / ${booking.dealerName ?? ''}` : null,
      row.matchNote,
    ].filter(Boolean);

    await postWebhookText(lines.join('\n'), 'deposit.received', {
      depositId: row.id,
      matchStatus: row.matchStatus,
      matchedBookingId: row.matchedBookingId,
    });
  }
}
