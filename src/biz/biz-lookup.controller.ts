import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { JwtService } from '@nestjs/jwt';
import { BizCallerGuard } from './biz-caller.guard';
import { HANDOFF_AUDIENCE, PANEL_AUDIENCE } from './biz-handoff.controller';

/**
 * biz 가 "이 카카오 계정, 우리 쪽에 아는 사람인가?"를 물어보는 자리.
 *
 * 왜 필요했나 — 상사 직원분들 상당수가 이미 carvior.store 에 가입해서 딜러 신청까지
 * 해 두셨다. 그분들께 biz 에서 아이디를 또 만들게 하고 대표님 승인까지 기다리게 하는 건
 * 이유 없이 두 번 묻는 일이다. 카카오로 들어오시면 여기서 신원을 확인해,
 * 소속이 맞으면 바로 넣어 드리고 아니면 신청서를 채워 올린다.
 *
 * 내보내는 것을 최소로 줄였다 —
 *  · 이메일·주소는 안 준다. biz 가 쓸 일이 없다.
 *  · 사업자등록번호는 준다(2026-12-17). 어느 상사 사람인지 가리는 열쇠라서다 —
 *    상호 글자는 손으로 치신 값이라 같은 상사끼리도 제각각이고, 그 실패가 조용하다.
 *    이것만 따로 조회할 수 있는 자리는 없다. 자기 계정번호를 아는 쪽이 자기 번호를
 *    돌려받을 뿐이고, 열쇠를 가진 biz 서버만 부를 수 있다.
 *  · 못 찾으면 { found: false } 만 준다. 있는지 없는지 외에 아무것도 흘리지 않는다.
 *  · 계정번호(providerId)를 아는 쪽만 물어볼 수 있다 — 목록으로 훑을 수 없는 모양이다.
 */
@Controller('v1/internal/biz')
@UseGuards(BizCallerGuard)
export class BizLookupController {
  constructor(
    @InjectRepository(User)
    private readonly users: Repository<User>,
    private readonly jwt: JwtService,
  ) {}

  /**
   * carvior.store 에서 끊어 준 표를 확인하고, 그 사람이 누구인지 알려준다.
   *
   * 표는 90초짜리다(biz-handoff.controller). 여기서 다시 읽는 이유는 표에 회원번호만
   * 들어 있기 때문이다 — 소속·딜러 상태는 **쓰는 순간의 값**이어야 한다.
   *
   * 표가 상했으면 왜 상했는지는 말하지 않는다. 만료인지 위조인지 알려주면 맞춰보기가
   * 쉬워진다. biz 쪽에서는 어차피 "다시 눌러 주세요" 하나로 끝난다.
   */
  @Get('handoff-verify')
  async handoffVerify(@Query('token') token?: string): Promise<Record<string, unknown>> {
    if (!token) return { found: false };

    let userId: number;
    try {
      const payload = this.jwt.verify<{ sub: number | string }>(token, { audience: HANDOFF_AUDIENCE });
      userId = Number(payload?.sub);
    } catch {
      return { found: false, expired: true };
    }
    if (!Number.isFinite(userId)) return { found: false };

    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) return { found: false };
    return this.profileOf(user);
  }

  /**
   * 상사 코드로 발주사 패널 입장표를 끊어 준다.
   *
   * 비즈에서 "검차" 메뉴를 누르면 비즈 서버가 여기를 부른다. 상사마다 carvior 에
   * 발주사 계정(role=admin, company=상사코드)이 이미 하나씩 만들어져 있고, 그 계정의
   * 눈으로 대시보드를 열어 주는 것이 목적이다.
   *
   * ⚠ 상사 코드는 비즈 서버가 **자기 테넌트에서 읽은 값**이어야 한다. 브라우저가
   *   보낸 값을 그대로 넘기면 아무 상사나 적어 넣고 남의 패널을 열 수 있다.
   *
   * 계정이 없으면 표를 안 준다. 만들어 주지도 않는다 — 여기서 조용히 만들면 어느
   * 상사에 붙은 계정인지 아무도 모르는 채로 늘어난다.
   */
  @Post('panel-ticket')
  async panelTicket(@Body() body: { company?: string }): Promise<Record<string, unknown>> {
    const company = typeof body?.company === 'string' ? body.company.trim() : '';
    if (!company) return { ok: false, reason: 'no-company' };

    const user = await this.users.findOne({ where: { role: 'admin', company } });
    if (!user) return { ok: false, reason: 'no-account' };

    return {
      ok: true,
      token: this.jwt.sign({ sub: user.id }, { audience: PANEL_AUDIENCE, expiresIn: '90s' }),
    };
  }

  @Get('user-lookup')
  async userLookup(
    @Query('provider') provider?: string,
    @Query('providerId') providerId?: string,
  ): Promise<Record<string, unknown>> {
    if (!provider || !providerId) return { found: false };

    /*
      provider 글자가 양쪽이 다르다 — 여기는 'kakao', biz 는 'KAKAO' 다.
      맞춰 주지 않으면 전부 "모르는 사람"이 되는데, 그게 조용한 실패라서 제일 나쁘다
      (화면에는 "신청이 올라갔습니다"가 뜨고 자동가입만 영영 안 된다).
    */
    const user = await this.users.findOne({
      where: { provider: provider.toLowerCase(), providerId: String(providerId) },
    });
    if (!user) return { found: false };

    return this.profileOf(user);
  }

  /** 두 자리가 똑같은 모양을 내보내게 — 한쪽만 칸이 늘면 biz 가 조용히 못 읽는다. */
  private profileOf(user: User): Record<string, unknown> {
    return {
      found: true,
      /** biz 가 이 번호로 사람을 가린다(authKey = CARVIOR:<회원번호>). */
      userId: user.id,
      name: user.name ?? '',
      phone: user.phone ?? '',
      /** 딜러 신청을 하실 때 적으신 상호. 사업자등록번호가 없을 때 쓰는 열쇠다. */
      companyName: user.companyName ?? '',
      /**
       * 사업자등록번호 — 어느 상사 사람인지 가리는 **첫 번째** 열쇠.
       *
       * 상호보다 이것이 먼저다. 상호는 손으로 치신 글자라 같은 상사 분들끼리도
       * "애니원모터스"·"애니원 모터스"·"(주)애니원모터스" 로 갈려서, 깎아서 비교해도
       * 지점명이 붙으면 못 맞춘다. 이건 나라가 매긴 유일값이라 흔들리지 않는다.
       *
       * 모양을 여기서 맞춰 보내지는 않는다 — 받는 쪽(biz)도 숫자만 남겨서 비교한다.
       */
      businessNumber: user.businessNumber ?? '',
      /** 'none' | 'pending' | 'approved' | 'rejected' */
      dealerStatus: user.dealerStatus ?? 'none',
      role: user.role ?? 'user',
    };
  }
}
