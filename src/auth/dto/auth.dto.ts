import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';

const trimLower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Code de l'application d'authentification (6 chiffres) ou code de secours (« ABCDE-FGHIJ »). */
export const SECOND_FACTOR = /^(\d{6}|[A-Za-z2-7]{5}[- ]?[A-Za-z2-7]{5})$/;

/** Mêmes règles que RegisterCompanyDto, pour un mot de passe validé hors DTO. */
export const isStrongPassword = (p: string) => p.length >= 12 && p.length <= 128 && /[A-Z]/.test(p) && /[0-9]/.test(p);

/** Règles alignées sur l'application mobile : 12 caractères min., une majuscule, un chiffre. */
export class RegisterCompanyDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(2) @MaxLength(200) legalName: string;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(2) @MaxLength(120) displayName: string;
  @ApiProperty({ example: 'TG' }) @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z]{2}$/) countryCode: string;
  @ApiProperty({ example: 'XOF' }) @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z]{3}$/) currency: string;
  @ApiProperty({ example: 'Africa/Lome' }) @Transform(trim) @IsString() @MaxLength(64) timezone: string;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(1) @MaxLength(100) ownerFirstName: string;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(1) @MaxLength(100) ownerLastName: string;
  @ApiProperty() @Transform(trimLower) @IsEmail() @MaxLength(254) email: string;
  @ApiProperty() @IsString() @MinLength(12) @MaxLength(128) @Matches(/[A-Z]/) @Matches(/[0-9]/) password: string;
  @ApiProperty({ description: 'Version des conditions d\'utilisation affichées et acceptées (GET /legal/terms).' })
  @IsString() @MinLength(1) @MaxLength(40) termsVersion: string;
  @ApiProperty({ description: 'Version de la politique de confidentialité affichée (GET /legal/privacy-policy).' })
  @IsString() @MinLength(1) @MaxLength(40) privacyPolicyVersion: string;
}

export class LoginDto {
  @ApiProperty() @Transform(trimLower) @IsEmail() @MaxLength(254) email: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128) password: string;
  @ApiPropertyOptional({ description: 'Requis si le compte appartient à plusieurs entreprises.' })
  @IsOptional() @IsUUID() companyId?: string;
  @ApiPropertyOptional({ description: 'Requis après la réponse « mfa_required » : 6 chiffres, ou un code de secours.' })
  @IsOptional() @IsString() @Matches(SECOND_FACTOR) code?: string;
}

export class ChangePasswordDto {
  @ApiPropertyOptional({ description: 'Exigé, sauf si le mot de passe actuel est provisoire (la session vient de le vérifier).' })
  @IsOptional() @IsString() @MinLength(1) @MaxLength(128) currentPassword?: string;
  @ApiProperty() @IsString() @MinLength(12) @MaxLength(128) @Matches(/[A-Z]/) @Matches(/[0-9]/) newPassword: string;
}

export class RequestPasswordResetDto {
  @ApiProperty() @Transform(trimLower) @IsEmail() @MaxLength(254) email: string;
}

export class VerifyPasswordResetDto extends RequestPasswordResetDto {
  @ApiProperty({ example: '042917' }) @IsString() @Matches(/^[0-9]{6}$/) code: string;
}

export class CompletePasswordResetDto {
  @ApiProperty() @IsString() @MinLength(20) @MaxLength(200) resetToken: string;
  @ApiProperty() @IsString() @MinLength(12) @MaxLength(128) @Matches(/[A-Z]/) @Matches(/[0-9]/) newPassword: string;
}

export class ConfirmPasswordDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128) password: string;
}

export class RefreshDto {
  @ApiProperty() @IsString() @MinLength(20) @MaxLength(200) refreshToken: string;
}
