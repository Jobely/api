import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export class ListTimeEntriesDto {
  @ApiProperty({ example: '2026-12-21' }) @Matches(DAY) @IsISO8601({ strict: true }) from: string;
  @ApiProperty({ example: '2026-12-27', description: 'Inclus ; 62 jours au plus.' }) @Matches(DAY) @IsISO8601({ strict: true }) to: string;
  @ApiPropertyOptional({ description: 'Par défaut : l\'utilisateur connecté.' }) @IsOptional() @IsUUID() employeeId?: string;
}

/** Heures locales : le serveur calcule la durée. Une fin avant le début est celle du lendemain. */
class HoursDto {
  @ApiProperty({ example: '2026-12-24', description: 'Jour de début ; 31 jours en arrière au plus, sauf RH et propriétaire saisissant pour un autre.' })
  @Matches(DAY) @IsISO8601({ strict: true }) date: string;
  @ApiProperty({ example: '08:30' }) @Matches(TIME) start: string;
  @ApiProperty({ example: '17:00' }) @Matches(TIME) end: string;
  @ApiPropertyOptional({ default: 0 }) @IsInt() @Min(0) @Max(960) breakMinutes: number = 0;
  @ApiProperty({ type: [String], description: 'Catégories de travail de l\'entreprise : une au moins, trois au plus.' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(3) @ArrayUnique() @IsUUID(undefined, { each: true }) categoryIds: string[];
  @ApiPropertyOptional({ description: 'Projet ou activité, en texte libre ; l\'application propose les catégories à la place.' })
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(120) activity?: string;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(1000) comment?: string;
  @ApiPropertyOptional({ description: 'Obligatoire pour saisir au nom d\'un collaborateur ou répondre à une demande.' })
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) reason?: string;
}

export class DeclareTimeEntryDto extends HoursDto {
  @ApiPropertyOptional({ description: 'Collaborateur pour qui l\'on saisit ; par défaut, soi-même.' })
  @IsOptional() @IsUUID() employeeId?: string;
}

export class CorrectTimeEntryDto extends HoursDto {
  @ApiProperty({ description: 'Version affichée : refus si elle a changé entre-temps.' })
  @Type(() => Number) @IsInt() @Min(1) version: number;
}

export class ReviewListDto {
  @ApiPropertyOptional({ enum: ['pending', 'waiting'], default: 'pending', description: 'À contrôler, ou en attente d\'une réponse du collaborateur.' })
  @IsIn(['pending', 'waiting']) state: 'pending' | 'waiting' = 'pending';
  @ApiPropertyOptional({ default: 50, minimum: 1, maximum: 100 }) @Type(() => Number) @IsInt() @Min(1) @Max(100) limit: number = 50;
  @ApiPropertyOptional({ description: 'Valeur « nextCursor » de la page précédente.' }) @IsOptional() @IsUUID() cursor?: string;
}

export class ConfirmTimeEntryDto {
  @ApiProperty() @Type(() => Number) @IsInt() @Min(1) version: number;
}

export class CancelTimeEntryDto {
  @ApiProperty() @Type(() => Number) @IsInt() @Min(1) version: number;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) reason: string;
}
