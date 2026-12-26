import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Types fournis par Jobely, toujours pour toute l'entreprise. Le propriétaire a déjà tout ; « team_leader » se donne sur des groupes. */
export const COMPANY_ROLES = ['hr_manager', 'payroll_manager', 'finance_manager'] as const;
export const TEAM_LEADER = 'team_leader';

/** Droits qu'une entreprise peut cocher : ceux de iam.tickable_rights (migration 046), qui a le dernier mot. */
export const TICKABLE_RIGHTS = ['hours', 'leave', 'employees', 'activities', 'invite'] as const;
export type TickableRight = (typeof TICKABLE_RIGHTS)[number];

const CUSTOM = 'c_[0-9a-f]{32}'; // type créé par l'entreprise

export class GroupRoleDto {
  @ApiProperty({ example: TEAM_LEADER, description: '`team_leader`, ou le code d\'un type de l\'entreprise.' })
  @Matches(new RegExp(`^(${TEAM_LEADER}|${CUSTOM})$`)) code: string;
  @ApiProperty({ type: [String] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ArrayUnique() @IsUUID(undefined, { each: true }) groupIds: string[];
}

export class SetRolesDto {
  @ApiProperty({ isArray: true, type: String, description: 'Toutes les responsabilités de la personne valant pour toute l\'entreprise ; vide : aucune.' })
  @IsArray() @ArrayMaxSize(50) @ArrayUnique() @IsString({ each: true })
  @Matches(new RegExp(`^(${COMPANY_ROLES.join('|')}|${CUSTOM})$`), { each: true }) roles: string[];

  @ApiPropertyOptional({ type: [GroupRoleDto], description: 'Toutes celles limitées à des groupes ; absent : inchangées.' })
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ArrayUnique((g: GroupRoleDto) => g?.code) @ValidateNested({ each: true }) @Type(() => GroupRoleDto)
  groupRoles?: GroupRoleDto[];
}

export class SaveRoleTypeDto {
  @ApiProperty({ example: 'Chef de chantier' }) @Transform(trim) @IsString() @MinLength(1) @MaxLength(60) name: string;
  @ApiProperty({ enum: TICKABLE_RIGHTS, isArray: true, description: 'Au moins un. « invite » comprend « employees ».' })
  @IsArray() @ArrayMinSize(1) @ArrayUnique() @IsIn(TICKABLE_RIGHTS, { each: true }) rights: TickableRight[];
}

export class SetRoleTypeActiveDto {
  @ApiProperty({ description: 'false : les droits s\'arrêtent aussitôt ; ils reviennent avec true.' }) @IsBoolean() active: boolean;
}
