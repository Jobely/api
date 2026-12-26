import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, UseGuards, applyDecorators, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiBearerAuth } from '@nestjs/swagger';
import { apiError } from '../common/api-error';
import { ADMIN_RIGHT, AdminRight, allows } from './admin-rights';
import { AdminAuthService, AdminIdentity } from './admin-auth.service';

/** Relit à chaque requête la session, l'état du compte et son rôle : une désactivation ou un changement de rôle agit aussitôt. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly auth: AdminAuthService, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    if (!header?.startsWith('Bearer ')) {
      throw new UnauthorizedException({ code: 'invalid_token', message: 'Authentification requise.' });
    }
    const admin: AdminIdentity = { ...(await this.auth.verify(header.slice(7))), ip: req.ip, userAgent: req.headers['user-agent'] };
    const right = this.reflector.getAllAndOverride<AdminRight | undefined>(ADMIN_RIGHT, [context.getHandler(), context.getClass()]);
    if (right ? !allows(admin.role, right) : req.method !== 'GET') {
      await this.auth.denied(admin, right ?? 'none');
      throw apiError.permissionDenied();
    }
    req.admin = admin;
    return true;
  }
}

/** Réserve un contrôleur aux administrateurs de la plateforme (un jeton client n'y donne jamais accès). */
export const RequireAdmin = () => applyDecorators(UseGuards(AdminGuard), ApiBearerAuth());

export const Admin = createParamDecorator((_d: unknown, ctx: ExecutionContext): AdminIdentity => ctx.switchToHttp().getRequest().admin);
