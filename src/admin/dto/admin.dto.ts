import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  Allow, ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsISO31661Alpha2, IsOptional, IsString, IsUUID,
  Matches, Max, MaxLength, Min, MinLength, ValidateIf,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** Champ absent accepté, mais null refusé. */
const Provided = () => ValidateIf((_o, v) => v !== undefined);

export class AdminLoginDto {
  @ApiProperty() @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail() @MaxLength(254) email: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128) password: string;
  @ApiProperty({ example: '123456' }) @Matches(/^\d{6}$/) code: string;
}

export class ResetMfaDto {
  @ApiProperty() @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail() @MaxLength(254) email: string;
  @ApiProperty({ description: 'Comment l\'identité a été vérifiée ; gardé dans le journal.' })
  @Transform(trim) @IsString() @MinLength(10) @MaxLength(300) reason: string;
}

export class CreatePlanDto {
  @ApiProperty({ example: 'business' }) @Matches(/^[a-z0-9_-]{2,40}$/) code: string;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name: string;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MaxLength(500) description?: string;
  @ApiPropertyOptional({ default: false, description: 'Visible par les entreprises.' }) @Provided() @IsBoolean() isPublic: boolean = false;
  @ApiPropertyOptional({ default: 0 }) @Provided() @IsInt() @Min(0) @Max(10_000) sortOrder: number = 0;
}

export class UpdatePlanDto {
  @ApiPropertyOptional() @Provided() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @Transform(trim) @IsString() @MaxLength(500) description?: string | null;
  @ApiPropertyOptional() @Provided() @IsBoolean() isPublic?: boolean;
  @ApiPropertyOptional({ description: 'false : plus aucune nouvelle souscription ; les abonnés actuels la gardent.' })
  @Provided() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional() @Provided() @IsInt() @Min(0) @Max(10_000) sortOrder?: number;
}

export class SetEntitlementDto {
  @ApiProperty({ description: 'Entier (null = illimité), booléen ou texte, selon le droit.', nullable: true }) @Allow() value: unknown;
}

export class SetPriceDto {
  @ApiProperty() @IsUUID() regionId: string;
  @ApiProperty({ enum: ['month', 'year'] }) @IsIn(['month', 'year']) interval: 'month' | 'year';
  @ApiProperty({ example: '5000', description: 'Montant dans la devise de la région : « 5000 » en XOF, « 19.90 » en EUR.' })
  @Matches(/^\d{1,10}(\.\d{1,3})?$/) amount: string;
}

export class CreateRegionDto {
  @ApiProperty({ example: 'zone-euro' }) @Matches(/^[a-z0-9_-]{2,40}$/) code: string;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name: string;
  @ApiProperty({ example: 'EUR', description: 'Non modifiable ensuite : créer une autre région pour changer de devise.' }) @Matches(/^[A-Z]{3}$/) currency: string;
  @ApiPropertyOptional({ example: ['FR', 'BE'] }) @Provided() @IsArray() @ArrayMaxSize(250) @ArrayUnique() @IsISO31661Alpha2({ each: true }) countries: string[] = [];
}

export class UpdateRegionDto {
  @ApiPropertyOptional() @Provided() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @ApiPropertyOptional() @Provided() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional({ description: 'Remplace la liste complète des pays.' })
  @Provided() @IsArray() @ArrayMaxSize(250) @ArrayUnique() @IsISO31661Alpha2({ each: true }) countries?: string[];
}

export class UpdateSettingsDto {
  @ApiPropertyOptional() @Provided() @IsUUID() trialPlanId?: string;
  @ApiPropertyOptional() @Provided() @IsInt() @Min(1) @Max(365) trialDays?: number;
  @ApiPropertyOptional() @Provided() @IsInt() @Min(0) @Max(60) graceDays?: number;
  @ApiPropertyOptional({ nullable: true, description: 'null : abonnement indisponible dans les pays non répertoriés.' })
  @IsOptional() @IsUUID() defaultRegionId?: string | null;
}
