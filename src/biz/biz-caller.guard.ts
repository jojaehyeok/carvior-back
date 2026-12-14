import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';

const MIN_KEY_LENGTH = 24;

/**
 * biz 서버가 이쪽에 물어볼 때 쓰는 열쇠.
 *
 * ⚠ 기존 InternalKeyGuard(STORE_ITEMS_INTERNAL_KEY)를 쓰면 안 된다. 대시보드가 그
 *   열쇠를 NEXT_PUBLIC_STORE_ITEMS_INTERNAL_KEY 로 쓰고 있어서 브라우저 번들에 글자
 *   그대로 박혀 있다 — 사실상 공개된 값이다. 이 길로는 "카카오 계정번호를 넣으면 그
 *   사람의 이름·전화번호·상호를 돌려주는" 조회가 열리므로, 공개된 열쇠로 막으면
 *   막은 게 아니다.
 *
 * 열쇠가 없거나 짧으면 전부 막는다. 없을 때 통과시키면 배포하는 순간 열린다.
 */
@Injectable()
export class BizCallerGuard implements CanActivate {
  private readonly logger = new Logger('biz-caller');

  canActivate(ctx: ExecutionContext): boolean {
    const expected = (process.env.BIZ_LOOKUP_KEY || '').trim();
    if (!expected || expected.length < MIN_KEY_LENGTH) {
      this.logger.warn('BIZ_LOOKUP_KEY 가 없거나 너무 짧습니다 — biz 의 회원 조회를 전부 막습니다.');
      throw new ForbiddenException('내부 호출이 설정되지 않았습니다.');
    }

    const req = ctx.switchToHttp().getRequest();
    const raw = req.headers['x-internal-key'];
    const given = typeof raw === 'string' ? raw.trim() : '';
    if (!given || !same(given, expected)) {
      throw new ForbiddenException('내부 호출 권한이 없습니다.');
    }
    return true;
  }
}

/** 걸린 시간으로 앞 글자를 알아내지 못하게. 길이가 다르면 먼저 거른다. */
function same(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
