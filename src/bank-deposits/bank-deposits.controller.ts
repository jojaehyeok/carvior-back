import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { AdminGuard } from '../auth/admin.guard';
import { Public } from '../auth/public.decorator';
import { BankDepositsService } from './bank-deposits.service';

/**
 * 은행 입금 알림 수신구.
 *
 * 문자 중계 앱(MacroDroid 등)이 폰에서 받은 은행 문자를 여기로 그대로 POST 한다.
 * 나중에 오픈뱅킹 API나 가상계좌로 바꿔도 이 컨트롤러는 그대로 두고 입력만 바꾸면 된다.
 *
 * ⚠ 이 엔드포인트는 "돈이 들어왔다"를 선언하는 자리다. 아무나 부를 수 있으면
 *   입금 없이 검차를 공짜로 받아갈 수 있다. 그래서 토큰이 없으면 **전부 거절**한다
 *   (DEPOSIT_WEBHOOK_TOKEN 미설정 = 기능 꺼짐. 열어두는 쪽으로 실패하지 않는다).
 */
@Controller('v1/bank-deposits')
@UseGuards(AdminGuard)
export class BankDepositsController {
  constructor(private readonly service: BankDepositsService) { }

  private assertToken(given?: string) {
    const expected = (process.env.DEPOSIT_WEBHOOK_TOKEN ?? '').trim();
    if (!expected) {
      throw new ForbiddenException('입금 수신 기능이 설정되어 있지 않습니다.');
    }
    const a = Buffer.from(String(given ?? ''));
    const b = Buffer.from(expected);
    // 길이가 다르면 timingSafeEqual이 던지므로 먼저 거른다.
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new ForbiddenException('토큰이 올바르지 않습니다.');
    }
  }

  /**
   * POST /api/v1/bank-deposits/sms
   *   헤더: x-deposit-token: <DEPOSIT_WEBHOOK_TOKEN>
   *   본문: 문자 원문 그대로 (Content-Type: text/plain) — 권장.
   *         문자에 줄바꿈이 있어서 JSON에 담으면 중계 앱이 이스케이프를 못 해 깨진다.
   *   또는: {"text":"..."} / {"message":"..."} / {"msg":"..."} (application/json)
   *
   * JSON으로 보낼 때는 헤더 대신 본문 token 으로도 인증할 수 있다.
   */
  @Public('은행 문자 중계 — 로그인이 없는 기기에서 호출한다. 대신 DEPOSIT_WEBHOOK_TOKEN으로 막는다')
  @Post('sms')
  async receiveSms(
    @Headers('x-deposit-token') headerToken: string,
    @Body() body: string | { text?: string; message?: string; msg?: string; token?: string },
  ) {
    // 본문이 평문이면 토큰은 헤더로만 올 수 있다.
    const isText = typeof body === 'string';
    this.assertToken(headerToken || (isText ? undefined : body?.token));

    // Content-Type에 따라 본문이 문자열로도, 객체로도 온다.
    // 중계 앱마다 필드 이름이 달라서 흔한 이름 셋을 모두 받는다.
    const raw = isText
      ? body
      : (body?.text ?? body?.message ?? body?.msg ?? '').toString();
    if (!raw.trim()) {
      // 400으로 돌려주면 중계 앱이 계속 재시도한다 — 빈 문자는 재시도해도 소용없다.
      return { success: false, reason: '본문이 비어 있습니다.' };
    }

    const saved = await this.service.ingestSms(raw);
    return {
      success: true,
      id: saved.id,
      matchStatus: saved.matchStatus,
      matchedBookingId: saved.matchedBookingId,
    };
  }

  /** 모의 단계에서 정확도를 눈으로 보는 용도. 대시보드가 붙기 전까지는 직접 열어서 본다. */
  @Get()
  async list(@Query('limit') limit?: string) {
    const rows = await this.service.list(limit ? Number(limit) : 100);
    return { success: true, data: rows };
  }
}
