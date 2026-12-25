import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class MonthParam {
  @ApiProperty({ example: '2026-11' }) @Matches(/^20\d{2}-(0[1-9]|1[0-2])$/) month: string;
}

export class ReopenMonthDto {
  @ApiProperty() @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @MinLength(1) @MaxLength(500) reason: string;
}
