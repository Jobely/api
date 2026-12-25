import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsISO8601, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { CreateEmployeeDto } from './create-employee.dto';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const provided = (_: unknown, value: unknown) => value !== undefined;

/** Champ absent : inchangé. Champ facultatif à null : effacé. Le nom et le prénom ne peuvent pas être effacés. */
export class UpdateEmployeeDto extends PartialType(OmitType(CreateEmployeeDto, ['firstName', 'lastName'] as const)) {
  @ApiPropertyOptional() @ValidateIf(provided) @Transform(trim) @IsString() @MinLength(1) @MaxLength(100) firstName?: string;
  @ApiPropertyOptional() @ValidateIf(provided) @Transform(trim) @IsString() @MinLength(1) @MaxLength(100) lastName?: string;
}

export class SetManagerDto {
  @ApiProperty({ nullable: true, type: String, description: 'Collaborateur ayant un compte ; null : aucun responsable.' })
  @ValidateIf((o: SetManagerDto) => o.managerId !== null) @IsUUID() managerId: string | null;
}

/** Aussi pour l'aperçu d'un départ. */
export class ArchiveEmployeeDto {
  @ApiPropertyOptional({ example: '2026-12-31', description: 'Date de départ, au plus tard aujourd\'hui (valeur par défaut).' })
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsISO8601({ strict: true }) leftOn?: string;
}
