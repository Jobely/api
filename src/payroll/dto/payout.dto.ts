import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsISO8601, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { PAYOUT_METHODS, PayoutMethod } from '../payouts';
import { PaySheetParam } from './pay-month.dto';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const AMOUNT = /^\d{1,10}(\.\d{1,3})?$/;

export class PayoutParam extends PaySheetParam {
  @ApiProperty() @IsUUID() id: string;
}

export class PayoutItemDto {
  @ApiProperty() @IsUUID() employeeId: string;
  @ApiProperty({ example: '150000', description: 'Reste à payer affiché : refusé s\'il a changé depuis (évite un versement noté deux fois).' })
  @IsString() @Matches(AMOUNT) remaining: string;
  @ApiProperty({ example: '150000', description: 'Montant versé, au plus le reste à payer.' }) @IsString() @Matches(AMOUNT) amount: string;
}

export class AddPayoutsDto {
  @ApiProperty({ type: [PayoutItemDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ArrayUnique((i: PayoutItemDto) => i?.employeeId) @ValidateNested({ each: true }) @Type(() => PayoutItemDto)
  items: PayoutItemDto[];
  @ApiProperty({ example: '2026-11-30' }) @Matches(/^20\d{2}-\d{2}-\d{2}$/) @IsISO8601({ strict: true }) paidOn: string;
  @ApiProperty({ enum: PAYOUT_METHODS }) @IsIn(PAYOUT_METHODS) method: PayoutMethod;
  @ApiPropertyOptional({ example: 'VIR-2026-118', description: 'Visible par la personne.' })
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) reference?: string;
}

export class CancelPayoutDto {
  @ApiProperty({ example: 'Saisi deux fois' }) @Transform(trim) @IsString() @MinLength(1) @MaxLength(300) reason: string;
}

export const DOCUMENT_LANGS = ['fr', 'en'] as const;
export type DocumentLang = (typeof DOCUMENT_LANGS)[number];
export class DocumentQuery {
  @ApiPropertyOptional({ enum: DOCUMENT_LANGS, default: 'fr' }) @IsOptional() @IsIn(DOCUMENT_LANGS) lang: DocumentLang = 'fr';
}
export const EXPORT_CONTENTS = ['pays', 'payouts'] as const;
export class ExportQuery extends DocumentQuery {
  @ApiProperty({ enum: EXPORT_CONTENTS, description: 'pays : une ligne par élément de paie ; payouts : une ligne par versement.' })
  @IsIn(EXPORT_CONTENTS) content: (typeof EXPORT_CONTENTS)[number];
}
