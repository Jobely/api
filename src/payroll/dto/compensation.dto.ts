import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsISO8601, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const DAY = /^20\d{2}-\d{2}-\d{2}$/;
const AMOUNT = /^\d{1,10}(\.\d{1,3})?$/;

/** Seul « hourly » dépend des heures déclarées. « volunteer » n'a pas de montant. */
export const COMPENSATION_TYPES = ['monthly_salary', 'hourly', 'daily', 'per_mission', 'fixed_contract', 'stipend', 'volunteer'] as const;
export type CompensationType = (typeof COMPENSATION_TYPES)[number];

export class CreateCompensationDto {
  @ApiProperty({ enum: COMPENSATION_TYPES }) @IsIn(COMPENSATION_TYPES) type: CompensationType;
  @ApiPropertyOptional({ example: 'Mission de décembre' }) @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) label?: string;
  @ApiPropertyOptional({ example: '150000', description: 'Dans la devise de l\'entreprise ; absent pour un bénévole.' })
  @IsOptional() @IsString() @Matches(AMOUNT) amount?: string;
  @ApiProperty({ example: '2027-01-01' }) @Matches(DAY) @IsISO8601({ strict: true }) effectiveFrom: string;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(300) reason?: string;
}

export class ChangeCompensationDto {
  @ApiProperty({ example: '175000' }) @IsString() @Matches(AMOUNT) amount: string;
  @ApiProperty({ example: '2027-03-01' }) @Matches(DAY) @IsISO8601({ strict: true }) effectiveFrom: string;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(300) reason?: string;
}

export class EndCompensationDto {
  @ApiPropertyOptional({ example: '2027-06-30', description: 'Dernier jour compris. Absent : jamais appliquée (saisie par erreur).' })
  @IsOptional() @Matches(DAY) @IsISO8601({ strict: true }) endedOn?: string;
}
