import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Informations de sa fiche dont on peut demander la correction ; mêmes noms que dans UpdateEmployeeDto. */
export const CORRECTABLE = ['firstName', 'lastName', 'jobTitle', 'workEmail', 'workPhone', 'employeeNumber', 'hiredOn'] as const;
export type CorrectableField = (typeof CORRECTABLE)[number];

export class CreateDataRequestDto {
  @ApiPropertyOptional({ enum: CORRECTABLE, description: 'Absent : demande libre, avec un message.' })
  @IsOptional() @IsIn(CORRECTABLE) field?: CorrectableField;
  @ApiPropertyOptional({ nullable: true, description: 'Bonne valeur ; `null` ou absente : information à effacer.' })
  @IsOptional() @IsString() @MaxLength(254) value?: string | null;
  @ApiPropertyOptional({ description: 'Obligatoire pour une demande libre.' })
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(1000) message?: string;
}

export const REQUEST_STATES = ['open', 'closed'] as const;
export class ListDataRequestsDto {
  @ApiPropertyOptional({ enum: REQUEST_STATES, default: 'open' }) @IsOptional() @IsIn(REQUEST_STATES) state: (typeof REQUEST_STATES)[number] = 'open';
}

export class AcceptDataRequestDto {
  @ApiPropertyOptional({ description: 'Lu par la personne.' }) @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) answer?: string;
}
export class RefuseDataRequestDto {
  @ApiProperty({ description: 'Motif, lu par la personne.' }) @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) answer: string;
}
