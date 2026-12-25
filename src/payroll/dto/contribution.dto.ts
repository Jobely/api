import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches } from 'class-validator';
import { COMPENSATION_TYPES, CompensationType } from './compensation.dto';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().replace(/ {2,}/g, ' ') : value);
/** Lettres, chiffres et ponctuation courante : ni balise, ni guillemet, ni caractère de contrôle, ni début de formule. */
const NAME = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,:'’()/&%+°-]{0,59}$/u;
const VALUE = /^\d{1,10}(\.\d{1,3})?$/;
const MONTH = /^20\d{2}-(0[1-9]|1[0-2])$/;

export const CONTRIBUTION_MODES = ['percent', 'fixed'] as const;
export const CONTRIBUTION_TYPES = COMPENSATION_TYPES.filter((t) => t !== 'volunteer');

/** Règles complètes à partir de `from`. Jobely ne propose aucun taux. */
export class ContributionDto {
  @ApiProperty({ example: 'Caisse de retraite' }) @Transform(trim) @IsString() @Matches(NAME) name: string;
  @ApiProperty({ enum: CONTRIBUTION_MODES }) @IsIn(CONTRIBUTION_MODES) mode: (typeof CONTRIBUTION_MODES)[number];
  @ApiPropertyOptional({ example: '4.5', description: 'Part retenue au collaborateur : pourcentage, ou montant dans la devise de l\'entreprise.' })
  @IsOptional() @IsString() @Matches(VALUE) employee?: string;
  @ApiPropertyOptional({ example: '12', description: 'Part à la charge de l\'entreprise. Au moins une des deux parts.' })
  @IsOptional() @IsString() @Matches(VALUE) employer?: string;
  @ApiPropertyOptional({ example: '600000', description: 'Montant mensuel au-delà duquel rien n\'est dû (pourcentage seulement).' })
  @IsOptional() @IsString() @Matches(VALUE) ceiling?: string;
  @ApiProperty({ enum: CONTRIBUTION_TYPES, isArray: true, description: 'Rémunérations concernées.' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(CONTRIBUTION_TYPES.length) @ArrayUnique() @IsIn(CONTRIBUTION_TYPES, { each: true }) types: CompensationType[];
  @ApiProperty() @IsBoolean() includeBonuses: boolean;
  @ApiProperty({ type: [String], description: 'Personnes non concernées.' })
  @IsArray() @ArrayMaxSize(500) @ArrayUnique() @IsUUID(undefined, { each: true }) excluded: string[];
  @ApiProperty({ example: '2027-01', description: 'Premier mois concerné. Les paies déjà validées ne changent pas.' }) @IsString() @Matches(MONTH) from: string;
}

export class EndContributionDto {
  @ApiProperty({ example: '2027-06', description: 'Premier mois où elle ne s\'applique plus.' }) @IsString() @Matches(MONTH) from: string;
}
