import { Controller, Get, Headers, Post, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { BizService } from './biz.service';

/** 표의 수명. 누르고 넘어가는 동안만 살아 있으면 된다. */
const HANDOFF_TTL = '90s';

/** 이 표는 biz 로 넘어가는 용도로만 쓴다 — 로그인 토큰으로 오해받지 않게 못을 박는다. */
export const HANDOFF_AUDIENCE = 'biz-handoff';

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
}
