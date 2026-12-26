import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { langOf } from '../common/lang';
import type { RequestContext } from '../database/request-context';
import { TokenService } from './token.service';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly tokens: TokenService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    if (!header?.startsWith('Bearer ')) {
      throw new UnauthorizedException({ code: 'invalid_token', message: 'Authentification requise.' });
    }
    req.auth = { ...this.tokens.verifyAccess(header.slice(7)), lang: langOf(req.headers['accept-language']) };
    return true;
  }
}

/** Contexte vérifié de la requête (identité issue du jeton signé). */
export const Auth = createParamDecorator(
  (_d: unknown, ctx: ExecutionContext): RequestContext => ctx.switchToHttp().getRequest().auth,
);
