import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, UseGuards, applyDecorators, createParamDecorator } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { AdminAuthService, AdminContext } from './admin-auth.service';

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly auth: AdminAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    if (!header?.startsWith('Bearer ')) {
      throw new UnauthorizedException({ code: 'invalid_token', message: 'Authentification requise.' });
    }
    req.admin = { ...(await this.auth.verify(header.slice(7))), ip: req.ip, userAgent: req.headers['user-agent'] } satisfies AdminContext;
    return true;
  }
}

/** Réserve un contrôleur aux administrateurs de la plateforme (un jeton client n'y donne jamais accès). */
export const RequireAdmin = () => applyDecorators(UseGuards(AdminGuard), ApiBearerAuth());

export const Admin = createParamDecorator((_d: unknown, ctx: ExecutionContext): AdminContext => ctx.switchToHttp().getRequest().admin);
