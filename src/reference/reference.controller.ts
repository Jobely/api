import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { apiError } from '../common/api-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';

/** Devise de travail par défaut de chaque pays proposé à l'inscription (codes de billing.currency). */
const COUNTRIES_BY_CURRENCY: Record<string, string> = {
  XOF: 'BJ BF CI GW ML NE SN TG', XAF: 'CM CF TD CG GA GQ', GNF: 'GN', RWF: 'RW', MAD: 'MA', DZD: 'DZ', TND: 'TN', EGP: 'EG',
  NGN: 'NG', GHS: 'GH', KES: 'KE', CDF: 'CD', ZAR: 'ZA', USD: 'US', GBP: 'GB', CHF: 'CH LI', CAD: 'CA',
  EUR: 'AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MC MT NL PT SI SK',
};

const timeZones = (code: string) => (new Intl.Locale(`und-${code}`) as unknown as { timeZones: string[] }).timeZones;

/** Données publiques : formulaire d'inscription et contact. */
@ApiTags('reference')
@Controller('reference')
export class ReferenceController {
  constructor(@Inject(APP_ENV) private readonly env: AppEnv) {}

  /** L'application ouvre la messagerie de l'appareil : l'API n'envoie aucun message. */
  @Get('contact')
  contact() {
    if (!this.env.contactEmail) throw apiError.notConfigured('contact_not_configured');
    return { email: this.env.contactEmail };
  }

  @Get('countries')
  @ApiQuery({ name: 'lang', required: false, enum: ['fr', 'en'] })
  countries(@Query('lang') lang?: string) {
    const locale = lang === 'en' ? 'en' : 'fr';
    const names = new Intl.DisplayNames(locale, { type: 'region' });
    return {
      items: Object.entries(COUNTRIES_BY_CURRENCY)
        .flatMap(([currency, codes]) => codes.split(' ').map((code) => ({ code, name: names.of(code)!, currency, timeZones: timeZones(code) })))
        .sort((a, b) => a.name.localeCompare(b.name, locale)),
    };
  }
}
