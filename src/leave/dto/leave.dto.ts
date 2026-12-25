import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, NotEquals, ValidateIf } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const DAY = /^20\d{2}-\d{2}-\d{2}$/;

export class LeavePolicyDto {
  @ApiProperty({ example: [1, 2, 3, 4, 5, 6], description: 'Jours décomptés d\'un congé : 1 = lundi … 7 = dimanche.' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(7) @ArrayUnique() @IsInt({ each: true }) @Min(1, { each: true }) @Max(7, { each: true }) workingDays: number[];
}

export class CreateLeaveTypeDto {
  @ApiProperty({ example: 'Permission' }) @Transform(trim) @IsString() @MinLength(1) @MaxLength(60) name: string;
  @ApiProperty() @IsBoolean() isPaid: boolean;
  @ApiProperty({ description: 'Déduit d\'un solde de jours.' }) @IsBoolean() requiresBalance: boolean;
  @ApiProperty({ description: 'false : simple déclaration, enregistrée sans accord.' }) @IsBoolean() needsApproval: boolean;
  @ApiProperty({ enum: ['warn', 'block'], description: 'Solde insuffisant : avertir, ou refuser.' }) @IsIn(['warn', 'block']) overdraw: 'warn' | 'block';
  @ApiProperty({ nullable: true, description: 'Jours crédités à la fin de chaque mois ; null : aucun crédit automatique.' })
  @ValidateIf((_, v) => v !== null) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(31) daysPerMonth: number | null;
  @ApiProperty({ nullable: true, description: 'Jours en arrière permis ; 0 : à partir d\'aujourd\'hui ; null : sans limite.' })
  @ValidateIf((_, v) => v !== null) @IsInt() @Min(0) @Max(366) maxDaysBack: number | null;
  @ApiProperty({ description: 'Le responsable voit « absent », sans le type.' }) @IsBoolean() isConfidential: boolean;
}

export class UpdateLeaveTypeDto extends PartialType(CreateLeaveTypeDto, { skipNullProperties: false }) {
  @ApiPropertyOptional() @ValidateIf((_, v) => v !== undefined) @IsBoolean() isActive?: boolean;
}

export class HolidayYearDto {
  @ApiProperty({ example: 2027 }) @Type(() => Number) @IsInt() @Min(2000) @Max(2099) year: number;
}

export class YearParam {
  @ApiProperty({ example: 2026 }) @Type(() => Number) @IsInt() @Min(2000) @Max(2099) year: number;
}

export class YearEndQueryDto {
  @ApiPropertyOptional({ example: 30, description: 'Maximum à garder : calcule les jours au-delà, sans rien écrire.' })
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(999) keepDays?: number;
}

export class LimitCarryOverDto {
  @ApiProperty() @IsUUID() typeId: string;
  @ApiProperty({ example: 30, description: 'Jours gardés au plus ; le reste est retiré du solde.' })
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(999) keepDays: number;
  @ApiProperty({ description: 'Collaborateurs concernés, choisis un à un.' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @ArrayUnique() @IsUUID(undefined, { each: true }) employeeIds: string[];
  @ApiProperty({ example: 'Report limité à 30 jours' }) @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) reason: string;
}

export class HolidayDto {
  @ApiProperty({ example: '2027-04-27' }) @Matches(DAY) @IsISO8601({ strict: true }) date: string;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name: string;
  @ApiPropertyOptional({ default: false }) @IsBoolean() halfDay: boolean = false;
}

export class BalanceQueryDto {
  @ApiPropertyOptional({ description: 'Par défaut : l\'utilisateur connecté.' }) @IsOptional() @IsUUID() employeeId?: string;
}

export class AdjustBalanceDto {
  @ApiProperty() @IsUUID() employeeId: string;
  @ApiProperty() @IsUUID() typeId: string;
  @ApiProperty({ description: 'Jours à ajouter (positif) ou à retirer (négatif).' })
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(-999) @Max(999) @NotEquals(0) days: number;
  @ApiProperty({ example: 'Solde de départ' }) @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) reason: string;
}
