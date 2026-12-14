import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';

/**
 * 카비어 슈퍼관리자만 들어오는 가드 — AdminGuard 보다 센 자리.
 *
 * 왜 AdminGuard 를 못 쓰나, 두 가지다.
 *
 *  1) AdminGuard 는 `ADMIN_API_STRICT` 가 'true' 가 아니면 **경고만 남기고 통과시킨다.**
 *     점진 적용에는 맞는 설계지만, 상사를 열고 사업자등록증을 보는 자리에 쓸 수는 없다.
 *     env 하나 안 넣은 상태로 배포되면 그대로 열린다.
 *
 *  2) AdminGuard 는 `x-internal-key: STORE_ITEMS_INTERNAL_KEY` 를 그것만으로 인정한다.
 *     그런데 대시보드가 그 열쇠를 **NEXT_PUBLIC_STORE_ITEMS_INTERNAL_KEY** 로 쓰고 있다 —
 *     NEXT_PUBLIC_ 은 브라우저 번들에 글자 그대로 박히므로 누구나 읽을 수 있다.
 *     즉 그 길은 사실상 열려 있다. 상사 개설에 그 길을 쓰면 아무나 상사를 연다.
 *
 * 그래서 여기서는 **사람 토큰만** 본다. 통과 조건 셋을 전부 만족해야 한다.
 *  · Bearer 토큰이 우리 비밀키로 검증될 것
 *  · 그 사용자가 DB 에 있고 role 이 'admin' 일 것
 *  · company 가 비어 있을 것 — 카비어 슈퍼관리자라는 뜻이다
 *
 * 마지막 조건이 핵심이다. 발주사 관리자 계정도 role 은 'admin' 이다(company 로 갈린다).
 * 그것까지 받아 주면 발주사 담당자가 남의 상사를 열 수 있다.
 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
  private readonly logger = new Logger('super-admin-guard');

  constructor(
    private readonly jwt: JwtService,
    @InjectRepository(User)
    private readonly users: Repository<User>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const path: string = req.originalUrl ?? req.url ?? '';

    // 왜 막혔는지는 로그에 남긴다 — 막는 자리라서 더 남겨야 한다.
    // "카비어 어드민에서 상사 신청이 안 보인다"의 답이 전부 여기 있다.
    const reject = (reason: string): never => {
      this.logger.warn(`${reason} — ${path}`);
      throw new ForbiddenException('카비어 운영자만 쓸 수 있습니다.');
    };

    const authHeader: string | undefined = req.headers['authorization'];
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    if (!token) reject('토큰 없음');

    let userId: number;
    try {
      const payload = this.jwt.verify<{ sub: number | string }>(token as string);
      userId = Number(payload?.sub);
    } catch {
      return reject('토큰 검증 실패');
    }
    if (!Number.isFinite(userId)) return reject('토큰에 사용자 번호 없음');

    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) return reject(`사용자 없음(${userId})`);
    if (user.role !== 'admin') return reject(`관리자 아님(${userId}, role=${user.role})`);
    if (user.company) return reject(`발주사 관리자라 안 됩니다(${userId}, company=${user.company})`);

    req.adminUser = { id: user.id, role: user.role, company: null };
    return true;
  }
}
