import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';

export const AUDIT_CATEGORIES = ['access', 'roles', 'payroll', 'hours', 'leave', 'team', 'subscription'] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export class ListAuditDto {
  @ApiPropertyOptional({ enum: AUDIT_CATEGORIES }) @IsOptional() @IsIn(AUDIT_CATEGORIES) category?: AuditCategory;
  @ApiPropertyOptional({ description: 'nextCursor de la page précédente.' }) @IsOptional() @Matches(/^\d{1,18}$/) cursor?: string;
  @ApiPropertyOptional({ default: 30, maximum: 100 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit: number = 30;
}
