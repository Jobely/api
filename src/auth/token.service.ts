import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes } from 'crypto';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import type { RequestContext } from '../database/request-context';

export const JWT_ISSUER = 'jobly-api';
export const JWT_AUDIENCE = 'jobly-mobile';

@Injectable()
export class TokenService {
  constructor(private readonly jwt: JwtService, @Inject(APP_ENV) private readonly env: AppEnv) {}

  get accessTtlSeconds(): number {
    return this.env.accessTokenTtlSeconds;
  }

  signAccess(ctx: RequestContext): string {
    return this.jwt.sign({ sub: ctx.userId, cid: ctx.companyId, mid: ctx.membershipId, sid: ctx.sessionId });
  }

  verifyAccess(token: string): RequestContext {
    try {
      const p = this.jwt.verify<{ sub: string; cid: string; mid: string; sid: string }>(token, {
        algorithms: ['HS256'], issuer: JWT_ISSUER, audience: JWT_AUDIENCE,
      });
      if (!p.sub || !p.cid || !p.mid || !p.sid) throw new Error('claims');
      return { userId: p.sub, companyId: p.cid, membershipId: p.mid, sessionId: p.sid };
    } catch {
      throw new UnauthorizedException({ code: 'invalid_token', message: 'Jeton invalide ou expiré.' });
    }
  }

  /** Jeton opaque de 256 bits ; seul son hachage SHA-256 est stocké. */
  newRefreshToken(): { token: string; hash: Buffer } {
    const token = randomBytes(32).toString('base64url');
    return { token, hash: this.hashRefreshToken(token) };
  }

  hashRefreshToken(token: string): Buffer {
    return createHash('sha256').update(token).digest();
  }
}
