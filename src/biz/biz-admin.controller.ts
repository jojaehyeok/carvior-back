import { Body, Controller, Get, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { SuperAdminGuard } from '../auth/super-admin.guard';
import { BizService } from './biz.service';

/**
 * 카비어 어드민 > 상사 개설 신청.
 *
 * 상사 개설 신청을 받는 건 상사가 아니라 **카비어**다. 그런데 지금까지 신청함이
 * biz 안에만 있어서, 보려면 애니원 대표님 계정으로 들어가야 했다. 제휴신청은 이미
 * 여기(carvior-back)에서 받아 대시보드에 띄우고 있으니 그 옆에 나란히 둔다.
 *
 * ⚠ AdminGuard 가 아니라 SuperAdminGuard 다. AdminGuard 는 ADMIN_API_STRICT 가
 *   꺼져 있으면 통과시키고, 브라우저에 박혀 있는 공개 열쇠도 인정한다 —
 *   상사를 여는 자리에 쓸 수 없다. 자세한 이유는 그 가드 주석에 적어 뒀다.
 *
 * 이 컨트롤러는 직접 일하지 않는다. 신청도 상사도 전부 biz DB 에 있고, 여기는
 * 관리자인지 확인한 뒤 내부 열쇠를 실어 넘기기만 한다.
 */
@Controller('v1/admin/biz')
@UseGuards(SuperAdminGuard)
export class BizAdminController {
  constructor(private readonly biz: BizService) {}

  @Get('owner-signups')
  list(@Query('status') status?: string) {
    return this.biz.listOwnerSignups(status);
  }

  /**
   * 사업자등록증 사본.
   *
   * 공개 주소를 내주지 않고 내용을 직접 실어 보낸다 — 등록증에는 대표자 성명·주소·
   * 등록번호가 같이 찍혀 있어서, 주소로 내주면 그걸 받은 누구나 로그인 없이 연다.
   */
  @Get('owner-signups/:id/license')
  async license(@Param('id') id: string, @Res() res: Response) {
    const file = await this.biz.license(id);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', 'inline');
    res.send(file.body);
  }

  /**
   * 승인 — 이 버튼이 상사를 연다.
   *
   * ⚠ 수십 초 걸린다(새 DB 에 마이그레이션 140개). 중간에 끊겨도 다시 누르면 이어 한다.
   */
  @Post('owner-signups/:id/approve')
  approve(
    @Param('id') id: string,
    @Body() body: { code?: string; ownerLoginId?: string; name?: string; carviorCompany?: string },
  ) {
    return this.biz.approve(id, body);
  }

  @Post('owner-signups/:id/reject')
  reject(@Param('id') id: string, @Body() body: { note?: string }) {
    return this.biz.reject(id, body);
  }

  /** 대표님 임시 비밀번호 재발급 — 승인이 중간에 끊겨 비밀번호를 못 받았을 때. */
  @Post('owner-signups/:id/reset-owner-password')
  resetOwnerPassword(@Param('id') id: string) {
    return this.biz.resetOwnerPassword(id);
  }
}
