import {
  Body, Controller, Delete, Get, Headers, Param, Post, Query, UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { CarModelsService } from './car-models.service';
import { userIdFromToken } from '../chat/chat-auth';
import { AdminGuard } from '../auth/admin.guard';
import { Public } from '../auth/public.decorator';

/**
 * 차 구경 — 차종별로 "카비어가 실제로 본 것"과 "타본 사람들 말"을 모아 보여준다.
 *
 * 보는 건 로그인 없이, 쓰는 건 로그인해야 한다. 글을 쓰는 데 로그인을 요구하는 건
 * 신원 확인이 아니라 **같은 사람이 도배하지 못하게** 하려는 것이다(차종당 1인 1건).
 */
@Controller('v1/car-models')
export class CarModelsController {
  constructor(
    private readonly svc: CarModelsService,
    private readonly jwt: JwtService,
  ) {}

  // ── 보기(공개) ──────────────────────────────────────────────────────

  @Public('차 구경 목록은 비로그인 방문자가 보는 화면이다')
  @Get()
  list(@Query('all') all?: string) {
    return this.svc.listModels(all === '1' || all === 'true');
  }

  @Public('차종 상세도 비로그인 공개 — 검색엔진에서 들어오는 입구다')
  @Get(':slug')
  detail(@Param('slug') slug: string) {
    return this.svc.getModel(slug);
  }

  // ── 쓰기(로그인) ────────────────────────────────────────────────────

  @Post(':slug/reviews')
  createReview(
    @Headers('authorization') auth: string,
    @Param('slug') slug: string,
    @Body() body: {
      rating: number;
      goodText?: string;
      badText?: string;
      carYear?: number;
      trim?: string;
      ownedMonths?: number;
    },
  ) {
    const userId = userIdFromToken(this.jwt, auth);
    return this.svc.createReview({ ...body, slug, userId });
  }

  @Delete('reviews/:id')
  deleteReview(@Headers('authorization') auth: string, @Param('id') id: string) {
    return this.svc.deleteOwnReview(Number(id), userIdFromToken(this.jwt, auth));
  }

  // 신고·도움돼요도 로그인을 요구한다. 열어두면 한 사람이 눌러서 남의 글을 내리거나
  // 자기 글을 올릴 수 있다.
  @Post('reviews/:id/report')
  reportReview(@Headers('authorization') auth: string, @Param('id') id: string) {
    userIdFromToken(this.jwt, auth);
    return this.svc.reportReview(Number(id));
  }

  @Post('reviews/:id/helpful')
  helpful(@Headers('authorization') auth: string, @Param('id') id: string) {
    userIdFromToken(this.jwt, auth);
    return this.svc.markHelpful(Number(id));
  }

  // ── 운영 ────────────────────────────────────────────────────────────

  @UseGuards(AdminGuard)
  @Get('admin/reported')
  reported() {
    return this.svc.adminReported();
  }

  @UseGuards(AdminGuard)
  @Post('admin/reviews/:id/status')
  setStatus(@Param('id') id: string, @Body('status') status: 'visible' | 'hidden') {
    return this.svc.adminSetStatus(Number(id), status === 'hidden' ? 'hidden' : 'visible');
  }

  // 사진 만들기를 손으로 돌릴 때(감지기를 다시 띄운 뒤 밀린 걸 채울 때).
  @UseGuards(AdminGuard)
  @Post('admin/:slug/build-photos')
  buildPhotos(@Param('slug') slug: string, @Body('max') max?: number) {
    return this.svc.ensurePhotos(slug, Math.min(Number(max) || 10, 50));
  }
}
