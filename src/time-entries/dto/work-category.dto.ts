import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateWorkCategoryDto {
  @ApiProperty({ example: 'Livraison' }) @Transform(trim) @IsString() @MinLength(1) @MaxLength(60) name: string;
}

export class UpdateWorkCategoryDto extends PartialType(CreateWorkCategoryDto, { skipNullProperties: false }) {
  @ApiPropertyOptional({ description: 'false : n\'est plus proposée, reste dans l\'historique.' })
  @ValidateIf((_, v) => v !== undefined) @IsBoolean() isActive?: boolean;
}
