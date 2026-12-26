import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { SECOND_FACTOR } from '../../auth/dto/auth.dto';

export class DeleteAccountDto {
  @ApiProperty() @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value)) @IsEmail() @MaxLength(254) email: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128) password: string;
  @ApiPropertyOptional({ description: 'Exigé après la réponse « mfa_code_required ».' })
  @IsOptional() @IsString() @Matches(SECOND_FACTOR) code?: string;
}
