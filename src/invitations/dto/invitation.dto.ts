import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { SECOND_FACTOR } from '../../auth/dto/auth.dto';

export class InviteEmployeeDto {
  @ApiProperty({ enum: ['email', 'link'], description: 'email : envoi par Jobely ; link : lien renvoyé une seule fois, à partager soi-même.' })
  @IsIn(['email', 'link']) delivery: 'email' | 'link';

  @ApiPropertyOptional({ description: 'Par défaut : e-mail professionnel de la fiche.' })
  @IsOptional() @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail() @MaxLength(254) email?: string;
}

export class PreviewInvitationDto {
  @ApiProperty() @IsString() @MinLength(20) @MaxLength(200) token: string;
}

export class AcceptInvitationDto extends PreviewInvitationDto {
  @ApiProperty({ description: 'Nouveau mot de passe, ou mot de passe actuel si le compte existe déjà.' })
  @IsString() @MinLength(1) @MaxLength(128) password: string;

  @ApiProperty({ description: 'Version de la politique de confidentialité que l\'invité déclare avoir lue (privacyPolicyVersion de l\'aperçu).' })
  @IsString() @MinLength(1) @MaxLength(40) privacyPolicyVersion: string;
  @ApiProperty({ description: 'Version des conditions d\'utilisation acceptées (termsVersion de l\'aperçu).' })
  @IsString() @MinLength(1) @MaxLength(40) termsVersion: string;

  @ApiPropertyOptional({ description: 'Compte existant protégé par la double authentification (sinon 403 mfa_code_required).' })
  @IsOptional() @IsString() @Matches(SECOND_FACTOR) code?: string;
}

export class ConfirmInvitationDto extends PreviewInvitationDto {
  @ApiPropertyOptional({ description: 'Mot de passe actuel, exigé si le compte existe déjà. Sinon un mot de passe provisoire est créé.' })
  @IsOptional() @IsString() @MinLength(1) @MaxLength(128) password?: string;

  @ApiProperty({ description: 'Version de la politique de confidentialité que l\'invité déclare avoir lue.' })
  @IsString() @MinLength(1) @MaxLength(40) privacyPolicyVersion: string;
  @ApiProperty({ description: 'Version des conditions d\'utilisation acceptées (termsVersion de l\'aperçu).' })
  @IsString() @MinLength(1) @MaxLength(40) termsVersion: string;
}
