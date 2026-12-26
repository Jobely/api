import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsString, MaxLength, MinLength } from 'class-validator';

export class AskAssistantDto {
  @ApiProperty({ example: 'Qui n\'a pas encore déclaré ses heures ce mois-ci ?' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)) @IsString() @MinLength(1) @MaxLength(1000) text: string;
}

export class AssistantSettingDto {
  @ApiProperty() @IsBoolean() enabled: boolean;
}
