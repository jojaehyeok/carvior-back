import { Body, Controller, Get, Headers, Post, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { User } from '../users/entities/user.entity';
import { BizService } from './biz.service';

/** 표의 수명. 누르고 넘어가는 동안만 살아 있으면 된다. */
const HANDOFF_TTL = '90s';

/** 이 표는 biz 로 넘어가는 용도로만 쓴다 — 로그인 토큰으로 오해받지 않게 못을 박는다. */
export const HANDOFF_AUDIENCE = 'biz-handoff';

/**
 * 반대 방향 표 — 비즈 안에서 발주사 패널(대시보드)을 열 때 쓴다.
 *
 * biz-handoff 와 글자를 다르게 둔 이유: 한쪽 표로 다른 쪽을 열 수 있으면 안 된다.
 * biz 표는 "이 사람이 누구인지" 물어보는 것밖에 못 하지만, 이 표는 발주사 계정으로
 * **로그인**이 된다 — 훨씬 센 표라서 섞이면 안 된다.
 */
export const PANEL_AUDIENCE = 'carvior-panel';

/**
 * carvior.store 에서 카비어 비즈로 넘어갈 때 쓰는 표를 끊어 준다.
 *
 * 왜 이런 게 필요한가 — carvior.store 에 이미 로그인해 계신 분이 biz 에 들어가려면
 * 거기서 또 로그인을 하셔야 했다. 카카오를 양쪽에 따로 붙이는 방법도 있지만,
 * 이미 돌고 있는 로그인을 한 번 더 설정할 이유가 없다. 여기서 짧은 표를 끊어 주고
 * biz 가 그걸 확인하면 된다.
 *
 * 왜 로그인 토큰(apiToken)을 그대로 안 넘기나 — 그건 30일짜리다. 주소에 실어 보내면
 * 브라우저 기록·추천 주소·어깨너머로 남고, 그 하나로 그분의 carvior 계정 전체가 열린다.
 * 이 표는 90초만 살고, biz 에 "누구인지" 물어보는 것 외에는 아무것도 못 한다.
 */
@Controller('v1/biz')
export class BizHandoffController {
  constructor(
    private readonly jwt: JwtService,
    private readonly biz: BizService,
    @InjectRepository(User)
    private readonly users: Repository<User>,
  ) {}

  /**
   * 등록된 상사 상호 목록 — 계정 설정의 "소속" 칸이 고르게 한다.
   *
   * 로그인을 요구하지 않는다. 돌려주는 것이 상호명뿐이고(biz 로그인 화면에서 이미
   * 보인다), 소속 칸은 가입 직후 처음 들어온 분도 채울 수 있어야 한다.
   *
   * 브라우저가 biz 를 직접 부르지 않고 여기를 거치는 이유: 도메인이 달라 CORS 가
   * 걸린다. 여기로 돌리면 웹은 늘 자기 API 만 부르면 된다.
   */
  @Get('shop-names')
  shopNames(): Promise<string[]> {
    return this.biz.shopNames();
  }

  @Post('handoff')
  handoff(@Headers('authorization') auth?: string): { token: string } {
    const raw = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;
    if (!raw) throw new UnauthorizedException('로그인이 필요합니다.');

    let userId: number;
    try {
      const payload = this.jwt.verify<{ sub: number | string }>(raw);
      userId = Number(payload?.sub);
    } catch {
      throw new UnauthorizedException('다시 로그인해 주세요.');
    }
    if (!Number.isFinite(userId)) throw new UnauthorizedException('다시 로그인해 주세요.');

    /*
      사용자 정보를 여기서 읽지 않는다 — 표에는 회원번호만 담는다.

      biz 가 표를 들고 다시 물어볼 때(handoff-verify) 그때의 값을 읽어 간다. 미리 담아
      두면 표를 끊은 순간과 쓰는 순간 사이에 소속이 바뀌어도 옛 값이 따라간다.
    */
    const token = this.jwt.sign({ sub: userId }, { audience: HANDOFF_AUDIENCE, expiresIn: HANDOFF_TTL });
    return { token };
  }

  /**
   * 비즈가 끊어 준 표를 발주사 로그인으로 바꿔 준다.
   *
   * 대시보드의 NextAuth 가 **서버에서** 부른다. 열쇠를 따로 요구하지 않는 이유는
   * 표 자체가 열쇠이기 때문이다 — 90초짜리에 쓰임새(audience)가 못 박혀 있고,
   * 우리 JWT_SECRET 으로 서명돼 있어 흉내 낼 수 없다.
   *
   * 돌려주는 모양을 /users/login 과 글자까지 맞췄다. 대시보드가 두 길을 같은
   * 코드로 받게 하려는 것이다 — 모양이 어긋나면 한쪽만 조용히 권한을 잃는다.
   */
  @Post('panel-login')
  async panelLogin(@Body() body: { token?: string }): Promise<Record<string, unknown>> {
    const raw = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!raw) throw new UnauthorizedException('표가 없습니다.');

    let userId: number;
    try {
      const payload = this.jwt.verify<{ sub: number | string }>(raw, { audience: PANEL_AUDIENCE });
      userId = Number(payload?.sub);
    } catch {
      // 만료인지 위조인지 말하지 않는다. 비즈 쪽에서는 "다시 열어 주세요" 하나로 끝난다.
      throw new UnauthorizedException('표가 만료되었습니다. 다시 열어 주세요.');
    }
    if (!Number.isFinite(userId)) throw new UnauthorizedException('표가 올바르지 않습니다.');

    const user = await this.users.findOne({ where: { id: userId } });
    if (!user || user.role !== 'admin') {
      throw new UnauthorizedException('발주사 계정이 아닙니다.');
    }

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      company: user.company ?? null,
      logoUrl: user.logoUrl ?? null,
      canConfirmBilling: !!user.canConfirmBilling,
      isPurchaseTeam: !!user.isPurchaseTeam,
      token: this.jwt.sign({ sub: user.id }),
    };
  }
}
