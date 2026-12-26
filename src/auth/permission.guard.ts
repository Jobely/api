import { CanActivate, ExecutionContext, Injectable, SetMetadata, UseGuards, applyDecorators } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiBearerAuth } from '@nestjs/swagger';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { DbService } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { JwtAuthGuard } from './jwt-auth.guard';

/** Codes du catalogue iam.permission utilisés par l'API (à étendre module par module). */
export type PermissionCode =
  | 'employees.view'
  | 'employees.create'
  | 'employees.update'
  | 'employees.archive'
  | 'projects.manage'
  | 'attendance.view'
  | 'attendance.submit'
  | 'attendance.review'
  | 'attendance.contest'
  | 'attendance.approve'
  | 'attendance.close_period'
  | 'attendance.reopen_period'
  | 'leave.view'
  | 'leave.request'
  | 'leave.review'
  | 'leave.manage_types'
  | 'leave.adjust_balance'
  | 'organization.manage'
  | 'company.settings.manage'
  | 'roles.assign'
  | 'roles.manage'
  | 'reports.export'
  | 'audit.view'
  | 'data_requests.manage'
  | 'ai.use'
  | 'compensation.configure'
  | 'payroll.estimate.view'
  | 'payroll.validate'
  | 'payroll.own.view'
  | 'payroll.export'
  | 'payments.track.update'
  | 'subscriptions.view'
  | 'subscriptions.manage';

const PERMISSION_KEY = 'jobely:permission';
interface PermissionOptions { allowInactiveSubscription?: boolean }

/**
 * Vérifie en base que l'appartenance POSSÈDE la permission (ou l'une de celles données) et que la formule inclut le module.
 * Ne vérifie pas la CIBLE : un simple employé possède « employees.view » pour lui-même seulement.
 * Le service doit donc filtrer par iam.can(membership, permission, employee).
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly db: DbService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { permissions, opts } = this.reflector.get<{ permissions: PermissionCode[]; opts: PermissionOptions }>(PERMISSION_KEY, context.getHandler());
    const req = context.switchToHttp().getRequest();
    const ctx: RequestContext = req.auth;

    // Le refus est journalisé dans une transaction validée, puis l'erreur est levée en dehors.
    const denied = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ allowed: boolean; module_ok: boolean }>`
        select iam.can(${ctx.membershipId}, p.code) as allowed,
               p.entitlement_key is null
                 or billing.entitlement(${ctx.companyId}, p.entitlement_key) = 'true'::jsonb as module_ok
        from iam.permission p where p.code in (${sql.join(permissions)}) order by 1 desc, 2 desc limit 1`.execute(trx);
      const reason = !rows[0]?.allowed ? 'permission_denied' : !rows[0].module_ok ? 'module_not_included' : null;
      if (reason) {
        await writeAudit(trx, ctx, {
          action: 'access.denied', outcome: 'denied', ip: req.ip, userAgent: req.headers['user-agent'],
          details: { permission: permissions.join(' | '), reason, method: req.method, route: req.route?.path ?? null },
        });
      }
      return reason;
    }, opts);

    if (denied === 'permission_denied') throw apiError.permissionDenied();
    if (denied === 'module_not_included') throw apiError.moduleNotIncluded();
    return true;
  }
}

/**
 * Protège une route : jeton valide, abonnement actif, puis permission vérifiée côté serveur.
 * allowInactiveSubscription : réservé à la gestion de l'abonnement (src/subscription).
 */
export const RequirePermission = (permission: PermissionCode | PermissionCode[], opts: PermissionOptions = {}) =>
  applyDecorators(SetMetadata(PERMISSION_KEY, { permissions: [permission].flat(), opts }), UseGuards(JwtAuthGuard, PermissionGuard), ApiBearerAuth());
