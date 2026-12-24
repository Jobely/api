import { Controller, Get, Query } from '@nestjs/common';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { privacyPolicy } from './privacy-policy';

@ApiTags('legal')
@Controller('legal')
export class LegalController {
  @Get('privacy-policy')
  @ApiQuery({ name: 'lang', required: false, enum: ['fr', 'en'] })
  privacyPolicy(@Query('lang') lang?: string) { return privacyPolicy(lang); }
}
