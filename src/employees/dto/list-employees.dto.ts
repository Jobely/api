import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export const EMPLOYEE_STATUSES = ['pending', 'active', 'on_leave', 'suspended', 'archived'] as const;
export type EmployeeStatus = (typeof EMPLOYEE_STATUSES)[number];

export class ListEmployeesDto {
  @ApiPropertyOptional({ description: 'Nom, prénom, e-mail professionnel ou matricule ; plusieurs mots possibles.' })
  @IsOptional() @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @MaxLength(100) search?: string;

  @ApiPropertyOptional({ enum: EMPLOYEE_STATUSES, description: 'Par défaut : tous sauf les archivés.' })
  @IsOptional() @IsIn(EMPLOYEE_STATUSES) status?: EmployeeStatus;

  @ApiPropertyOptional({ default: 25, minimum: 1, maximum: 100 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit: number = 25;

  @ApiPropertyOptional({ description: 'Valeur « nextCursor » de la page précédente.' })
  @IsOptional() @IsUUID() cursor?: string;
}
