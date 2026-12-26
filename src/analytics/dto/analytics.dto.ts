import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';
import type { Lang } from '../../common/lang';

const MONTH = /^20\d{2}-(0[1-9]|1[0-2])$/;

export class AnalyticsQuery {
  @ApiProperty({ example: '2026-07', description: 'Premier mois.' }) @Matches(MONTH) from: string;
  @ApiProperty({ example: '2026-12', description: 'Dernier mois, compris ; 12 mois au plus.' }) @Matches(MONTH) to: string;
  @ApiPropertyOptional({ description: 'Seulement les membres actuels de ce groupe.' }) @IsOptional() @IsUUID() groupId?: string;
  @ApiPropertyOptional({ description: 'Seulement les heures de cette activité ; sans effet sur les absences.' }) @IsOptional() @IsUUID() categoryId?: string;
}

export class AnalyticsExportQuery extends AnalyticsQuery {
  @ApiPropertyOptional({ enum: ['fr', 'en'], default: 'fr' }) @IsOptional() @IsIn(['fr', 'en']) lang: Lang = 'fr';
}
