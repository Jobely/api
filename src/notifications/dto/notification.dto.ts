import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';

export class ListNotificationsDto {
  @ApiPropertyOptional({ description: '`true` : seulement les non lues.' })
  @IsOptional() @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value)) @IsBoolean() unread?: boolean;
  @ApiPropertyOptional({ description: '`nextCursor` de la page précédente.' }) @IsOptional() @IsUUID() cursor?: string;
  @ApiPropertyOptional({ default: 30, maximum: 100 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit: number = 30;
}

export class ReadAllDto {
  @ApiProperty({ description: 'La plus récente affichée : celles arrivées depuis restent non lues.' }) @IsUUID() lastId: string;
}

export class NotificationParam {
  @ApiProperty() @IsUUID() id: string;
}

export class RegisterDeviceDto {
  @ApiProperty({ description: 'Identifiant d\'installation Firebase (FID) de ce téléphone.' }) @Matches(/^[A-Za-z0-9_-]{10,200}$/) installationId: string;
  @ApiProperty({ enum: ['android', 'ios'] }) @IsIn(['android', 'ios']) platform: 'android' | 'ios';
  @ApiProperty({ enum: ['fr', 'en'], description: 'Langue de l\'application.' }) @IsIn(['fr', 'en']) locale: 'fr' | 'en';
}
