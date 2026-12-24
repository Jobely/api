import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsUUID, ValidateIf } from 'class-validator';

export class ChangeSubscriptionDto {
  @ApiProperty() @IsUUID() planId: string;
  @ApiProperty({ enum: ['month', 'year'] }) @IsIn(['month', 'year']) interval: 'month' | 'year';
}

/** Sans formule ni période : devis du renouvellement. L'une ne va pas sans l'autre. */
export class QuoteSubscriptionDto {
  @ApiProperty({ required: false }) @ValidateIf((o) => o.planId !== undefined || o.interval !== undefined) @IsUUID() planId?: string;
  @ApiProperty({ required: false, enum: ['month', 'year'] }) @ValidateIf((o) => o.planId !== undefined || o.interval !== undefined)
  @IsIn(['month', 'year']) interval?: 'month' | 'year';
}
