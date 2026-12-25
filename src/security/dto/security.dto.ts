import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsString, Matches } from 'class-validator';
import { SECOND_FACTOR } from '../../auth/dto/auth.dto';

export const MFA_POLICIES = ['off', 'sensitive', 'all'] as const;
export type MfaPolicy = (typeof MFA_POLICIES)[number];

export class ConfirmMfaDto {
  @ApiProperty({ example: '042917' }) @IsString() @Matches(/^\d{6}$/) code: string;
}

export class SecondFactorDto {
  @ApiProperty({ description: '6 chiffres, ou un code de secours.' }) @IsString() @Matches(SECOND_FACTOR) code: string;
}

export class SecurityPolicyDto {
  @ApiProperty({ enum: MFA_POLICIES, description: 'off : conseillée ; sensitive : propriétaire, paie et finance ; all : tout le monde.' })
  @IsIn(MFA_POLICIES) mfaRequired: MfaPolicy;
}
