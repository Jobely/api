import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** État complet d'un groupe : les listes remplacent celles d'avant. */
export class SaveGroupDto {
  @ApiProperty({ example: 'Équipe Atelier' }) @Transform(trim) @IsString() @MinLength(1) @MaxLength(60) name: string;

  @ApiProperty({ type: [String], description: 'Personnes du groupe : au moins une. Une personne peut être dans plusieurs groupes.' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ArrayUnique() @IsUUID(undefined, { each: true }) memberIds: string[];

  @ApiProperty({ type: [String], description: 'Chefs d\'équipe, ayant un compte ; vide : les RH et le propriétaire valident.' })
  @IsArray() @ArrayMaxSize(20) @ArrayUnique() @IsUUID(undefined, { each: true }) leaderIds: string[];
}
