import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsISO8601, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const DAY = /^20\d{2}-\d{2}-\d{2}$/;

export class PreviewLeaveDto {
  @ApiProperty() @IsUUID() typeId: string;
  @ApiProperty({ example: '2027-01-04' }) @Matches(DAY) @IsISO8601({ strict: true }) start: string;
  @ApiProperty({ example: '2027-01-08', description: 'Inclus.' }) @Matches(DAY) @IsISO8601({ strict: true }) end: string;
  @ApiPropertyOptional({ default: false, description: 'Commence l\'après-midi du premier jour.' }) @IsBoolean() startHalf: boolean = false;
  @ApiPropertyOptional({ default: false, description: 'Finit à midi le dernier jour.' }) @IsBoolean() endHalf: boolean = false;
  @ApiPropertyOptional({ description: 'Collaborateur pour qui l\'on saisit ; par défaut, soi-même.' }) @IsOptional() @IsUUID() employeeId?: string;
}

export class SubmitLeaveDto extends PreviewLeaveDto {
  @ApiPropertyOptional({ description: 'Obligatoire pour saisir au nom d\'un collaborateur.' })
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) comment?: string;
}

export class LeaveListDto {
  @ApiPropertyOptional({ description: 'Par défaut : l\'utilisateur connecté.' }) @IsOptional() @IsUUID() employeeId?: string;
}

export class AbsencesDto {
  @ApiProperty({ example: '2027-01-01' }) @Matches(DAY) @IsISO8601({ strict: true }) from: string;
  @ApiProperty({ example: '2027-01-31', description: 'Inclus ; 92 jours au plus.' }) @Matches(DAY) @IsISO8601({ strict: true }) to: string;
}

export class ApproveLeaveDto {
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) comment?: string;
}

export class LeaveReasonDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) reason: string;
}

export class CancelLeaveDto {
  @ApiPropertyOptional({ description: 'Obligatoire pour annuler une absence déjà accordée ou déclarée.' })
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) reason?: string;
}
