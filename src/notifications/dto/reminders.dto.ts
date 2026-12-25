import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsIn, IsInt, IsUUID, Max, Min, ValidateIf } from 'class-validator';

const notNull = (_: object, v: unknown) => v !== null;

export class RemindersDto {
  @ApiProperty({ enum: ['off', 'daily', 'weekly'], description: 'Heures non déclarées : la veille ouvrée, ou la semaine passée.' })
  @IsIn(['off', 'daily', 'weekly']) hours: 'off' | 'daily' | 'weekly';
  @ApiProperty({ type: Number, nullable: true, minimum: 1, maximum: 30, description: 'Demandes et heures en attente depuis ce nombre de jours ; `null` : jamais.' })
  @ValidateIf(notNull) @IsInt() @Min(1) @Max(30) reviewAfterDays: number | null;
  @ApiProperty({ type: Number, nullable: true, minimum: 1, maximum: 28, description: 'Jour du mois à partir duquel rappeler de clôturer le mois précédent ; `null` : jamais.' })
  @ValidateIf(notNull) @IsInt() @Min(1) @Max(28) closeDay: number | null;
  @ApiProperty({ minimum: 7, maximum: 19, description: 'Heure d\'envoi, à l\'heure de l\'entreprise.' }) @IsInt() @Min(7) @Max(19) sendHour: number;
  @ApiProperty({ type: [String], description: 'Personnes sans rappel d\'heures.' })
  @IsArray() @ArrayMaxSize(500) @ArrayUnique() @IsUUID(undefined, { each: true }) excluded: string[];
}
