import { BadGatewayException, HttpException, Injectable, Logger } from '@nestjs/common';

/**
 * 카비어 biz(상사 통합관리) 서버에 대신 물어봐 주는 쪽.
 *
 * 왜 중계하나 — 카비어 어드민(대시보드)에서 상사 개설 신청을 보고 승인해야 하는데,
 * 대시보드 브라우저가 biz 를 직접 부르면 biz 내부 열쇠를 브라우저에 실어야 한다.
 * 그러면 번들을 열어 본 누구나 상사를 열 수 있다. 그래서 열쇠는 **이 서버 안에만** 두고,
 * 대시보드는 관리자 토큰으로 여기까지만 온다(SuperAdminGuard).
 *
 *   대시보드 브라우저 ──(관리자 Bearer)──▶ 여기 ──(x-internal-key)──▶ biz
 *
 * 대시보드에 Next 라우트를 새로 파서 거기서 부르는 방법도 있었는데, 대시보드는
 * carvior.store/admin 밑이라 Apache 화이트리스트에 없는 새 /api 경로는 Next 까지
 * 못 가고 이쪽으로 흘러온다(app/api/vehicles 때 겪었다). /api/v1/* 만 믿을 수 있다.
 */
@Injectable()
export class BizService {
  private readonly logger = new Logger(BizService.name);

  private get baseUrl(): string {
    return (process.env.BIZ_BASE_URL || 'https://biz.carvior.store').replace(/\/+$/, '');
  }

  private get key(): string {
    return (process.env.BIZ_INTERNAL_KEY || '').trim();
  }

  /**
   * 상사를 여는 건 수십 초 걸린다 — 새 DB 를 만들고 마이그레이션 140개를 돌린다.
   * 기본 타임아웃으로 끊으면 대시보드에는 실패로 뜨는데 상사는 열리고 있는,
   * 제일 헷갈리는 상태가 된다. 넉넉히 기다린다.
   */
  private static readonly SLOW_MS = 10 * 60 * 1000;
  private static readonly FAST_MS = 20 * 1000;

  async listOwnerSignups(status?: string): Promise<unknown> {
    const q = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.json('GET', `/api/internal/owner-signups${q}`);
  }

  /** 사업자등록증 사본 — 내용을 그대로 받아 와서 그대로 흘려보낸다. */
  async license(id: string): Promise<{ contentType: string; body: Buffer }> {
    const res = await this.call('GET', `/api/internal/owner-signups/${encodeURIComponent(id)}/license`);
    await this.throwIfBad(res);
    const buf = Buffer.from(await res.arrayBuffer());
    return { contentType: res.headers.get('content-type') || 'application/octet-stream', body: buf };
  }

  async approve(id: string, body: unknown): Promise<unknown> {
    return this.json('POST', `/api/internal/owner-signups/${encodeURIComponent(id)}/approve`, body, BizService.SLOW_MS);
  }

  async reject(id: string, body: unknown): Promise<unknown> {
    return this.json('POST', `/api/internal/owner-signups/${encodeURIComponent(id)}/reject`, body);
  }

  async resetOwnerPassword(id: string): Promise<unknown> {
    return this.json('POST', `/api/internal/owner-signups/${encodeURIComponent(id)}/reset-owner-password`, {});
  }

  /**
   * 등록된 상사 상호 목록 — carvior.store 계정 설정의 "소속" 칸이 이걸로 고르게 한다.
   *
   * 열쇠를 안 쓴다. biz 쪽 /api/auth/shops 는 원래 공개다(로그인 화면이 쓴다).
   *
   * ⚠ 실패해도 던지지 않고 빈 목록을 준다. 여기서 에러를 올리면 biz 가 잠깐 멈춘
   *   동안 carvior 계정 설정 화면이 같이 죽는다 — 소속은 거들뿐이라 그럴 값이 아니다.
   *   목록이 비면 화면은 직접 입력으로 자연스럽게 내려앉는다.
   */
  async shopNames(): Promise<string[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/auth/shops`, {
        signal: AbortSignal.timeout(BizService.FAST_MS),
      });
      if (!res.ok) return [];
      const rows = (await res.json()) as { name?: string; carviorCompany?: string | null }[];
      const names = (Array.isArray(rows) ? rows : [])
        // 매칭에 쓰는 값은 carviorCompany 다. 그게 비어 있으면 상사 이름으로 대신하되,
        // 어차피 그런 상사는 지금 상태로는 합류가 안 된다(대표님이 채워 주셔야 한다).
        .map((r) => String(r.carviorCompany || r.name || '').trim())
        .filter(Boolean);
      return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b, 'ko'));
    } catch {
      this.logger.warn('상사 목록을 받지 못했습니다 — 소속 칸은 직접 입력으로 둡니다.');
      return [];
    }
  }

  private async json(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<unknown> {
    const res = await this.call(method, path, body, timeoutMs);
    await this.throwIfBad(res);
    const text = await res.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new BadGatewayException('카비어 biz 응답을 읽지 못했습니다.');
    }
  }

  private async call(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<Response> {
    if (!this.key) {
      // 열쇠가 없으면 biz 가 어차피 전부 막는다. 여기서 먼저 말해 주는 편이
      // "403 인데 왜인지 모르겠다"보다 낫다.
      throw new BadGatewayException(
        '카비어 biz 내부 열쇠가 서버에 없습니다(.env BIZ_INTERNAL_KEY). 상사 개설 신청을 처리할 수 없습니다.',
      );
    }
    try {
      return await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'x-internal-key': this.key,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs ?? BizService.FAST_MS),
      });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.logger.warn(`biz 에 닿지 못했습니다 — ${method} ${path}: ${why}`);
      throw new BadGatewayException('카비어 biz 서버에 닿지 못했습니다.');
    }
  }

  /**
   * biz 가 돌려준 잘못을 그대로 전한다.
   *
   * 삼키고 "실패했습니다"로 바꾸면, 화면에서는 왜 안 되는지 알 수 없다 —
   * biz 쪽 메시지는 전부 한국어로 쓰여 있어서 그대로 보여주는 게 제일 친절하다.
   */
  private async throwIfBad(res: Response): Promise<void> {
    if (res.ok) return;
    const text = await res.text().catch(() => '');
    let message = text;
    try {
      const parsed = JSON.parse(text) as { message?: string | string[] };
      if (parsed?.message) message = Array.isArray(parsed.message) ? parsed.message.join('\n') : parsed.message;
    } catch {
      /* 본문이 JSON 이 아니면 글자 그대로 쓴다 */
    }
    this.logger.warn(`biz 가 거절했습니다(${res.status}): ${message.slice(0, 300)}`);
    throw new HttpException(message || '카비어 biz 요청이 거절되었습니다.', res.status);
  }
}
