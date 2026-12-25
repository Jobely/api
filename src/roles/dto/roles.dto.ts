import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsIn } from 'class-validator';

/** Responsabilités attribuables. « team_leader » suit la hiérarchie (reporting-line.ts) ; le propriétaire a déjà tout. */
export const ASSIGNABLE_ROLES = ['hr_manager', 'payroll_manager', 'finance_manager'] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

export class SetRolesDto {
  @ApiProperty({ enum: ASSIGNABLE_ROLES, isArray: true, description: 'Toutes les responsabilités de la personne ; vide : aucune.' })
  @IsArray() @ArrayMaxSize(ASSIGNABLE_ROLES.length) @ArrayUnique() @IsIn(ASSIGNABLE_ROLES, { each: true }) roles: AssignableRole[];
}
