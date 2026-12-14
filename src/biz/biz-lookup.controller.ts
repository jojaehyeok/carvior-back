import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { BizCallerGuard } from './biz-caller.guard';

/**
 * biz 가 "이 카카오 계정, 우리 쪽에 아는 사람인가?"를 물어보는 자리.
 *
 * 왜 필요했나 — 상사 직원분들 상당수가 이미 carvior.store 에 가입해서 딜러 신청까지
 * 해 두셨다. 그분들께 biz 에서 아이디를 또 만들게 하고 대표님 승인까지 기다리게 하는 건
 * 이유 없이 두 번 묻는 일이다. 카카오로 들어오시면 여기서 신원을 확인해,
 * 소속이 맞으면 바로 넣어 드리고 아니면 신청서를 채워 올린다.
 *
 * 내보내는 것을 최소로 줄였다 —
 *  · 이메일·주소·사업자등록번호는 안 준다. biz 가 쓸 일이 없다.
 *  · 못 찾으면 { found: false } 만 준다. 있는지 없는지 외에 아무것도 흘리지 않는다.
 *  · 계정번호(providerId)를 아는 쪽만 물어볼 수 있다 — 목록으로 훑을 수 없는 모양이다.
 */
@Controller('v1/internal/biz')
@UseGuards(BizCallerGuard)
export class BizLookupController {
  constructor(
    @InjectRepository(User)
    private readonly users: Repository<User>,
  ) {}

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

    return {
      found: true,
      name: user.name ?? '',
      phone: user.phone ?? '',
      /** 딜러 신청을 하실 때 적으신 상호. 상사를 가리는 열쇠가 이것이다. */
      companyName: user.companyName ?? '',
      /** 'none' | 'pending' | 'approved' | 'rejected' */
      dealerStatus: user.dealerStatus ?? 'none',
      role: user.role ?? 'user',
    };
  }
}
