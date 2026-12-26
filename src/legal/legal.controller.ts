import { Controller, Get, Query } from '@nestjs/common';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { privacyPolicy } from './privacy-policy';
import { terms } from './terms';

@ApiTags('legal')
@Controller('legal')
export class LegalController {
  @Get('privacy-policy')
  @ApiQuery({ name: 'lang', required: false, enum: ['fr', 'en'] })
  privacyPolicy(@Query('lang') lang?: string) { return privacyPolicy(lang); }

  @Get('terms')
  @ApiQuery({ name: 'lang', required: false, enum: ['fr', 'en'] })
  terms(@Query('lang') lang?: string) { return terms(lang); }
}
