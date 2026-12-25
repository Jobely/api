import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class RequestEmailCodeDto {
  @ApiPropertyOptional({ description: 'Adresse qui doit remplacer une adresse mal saisie ; absente : l\'adresse actuelle.' })
  @IsOptional() @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value)) @IsEmail() @MaxLength(254) email?: string;
}

export class ConfirmEmailDto {
  @ApiProperty({ example: '042917' }) @IsString() @Matches(/^[0-9]{6}$/) code: string;
}
