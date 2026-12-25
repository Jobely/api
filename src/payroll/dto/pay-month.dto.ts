import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { MonthParam } from '../../time-periods/dto/time-period.dto';
import type { ExtraKind } from '../pay-engine';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const AMOUNT = /^\d{1,10}(\.\d{1,3})?$/;
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';

export class PaySheetParam extends MonthParam {
  @ApiProperty() @IsUUID() employeeId: string;
}
export class PayLineParam extends PaySheetParam {
  @ApiProperty({ example: 'comp-…', description: 'Ligne calculée : comp-, absence-, overtime-, contrib-, employer- + identifiant, ou adjust-AAAA-MM.' })
  @Matches(new RegExp(`^(?:(?:comp|absence|overtime|contrib|employer)-${UUID}|adjust-20\\d{2}-(?:0[1-9]|1[0-2]))$`)) key: string;
}
export class PayExtraParam extends PaySheetParam {
  @ApiProperty() @IsUUID() id: string;
}

/** Une seule valeur, selon la ligne : montant, quantité (jours ou missions) ou minutes (à l'heure). */
export class SetPayLineDto {
  @ApiPropertyOptional({ example: '120000' }) @IsOptional() @IsString() @Matches(AMOUNT) amount?: string;
  @ApiPropertyOptional({ example: '12.5' }) @IsOptional() @IsString() @Matches(/^\d{1,3}(\.\d{1,2})?$/) quantity?: string;
  @ApiPropertyOptional({ example: 9600 }) @IsOptional() @IsInt() @Min(0) @Max(44_640) minutes?: number;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(300) reason?: string;
}

export const EXTRA_KINDS = ['bonus', 'reimbursement', 'advance', 'deduction'] as const satisfies readonly ExtraKind[];
export class AddPayExtraDto {
  @ApiProperty({ enum: EXTRA_KINDS }) @IsIn(EXTRA_KINDS) kind: ExtraKind;
  @ApiProperty({ example: 'Prime de fin d\'année', description: 'Visible par la personne une fois la paie validée.' })
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) label: string;
  @ApiProperty({ example: '20000' }) @IsString() @Matches(AMOUNT) amount: string;
}

export class SeenPayDto {
  @ApiProperty() @IsUUID() employeeId: string;
  @ApiProperty({ description: 'Empreinte de la paie affichée : refusée si elle a changé depuis.' }) @Matches(/^[0-9a-f]{32}$/) version: string;
}
export class SeenPaysDto {
  @ApiProperty({ type: [SeenPayDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ArrayUnique((i: SeenPayDto) => i?.employeeId) @ValidateNested({ each: true }) @Type(() => SeenPayDto)
  items: SeenPayDto[];
}

export class PayrollSettingsDto {
  @ApiPropertyOptional({ description: 'Une autre personne doit valider ce qui a été préparé. Propriétaire seulement.' })
  @IsOptional() @IsBoolean() fourEyes?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() employeeSeesEstimate?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 1 }) @Min(1) @Max(168) overtimeWeeklyHours?: number;
  @ApiPropertyOptional({ nullable: true, description: 'Majoration en %. null : signalée, jamais calculée.' })
  @ValidateIf((_, v) => v !== undefined && v !== null) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(500) overtimePercent?: number | null;
}
