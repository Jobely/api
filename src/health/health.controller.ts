import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { DbService } from '../database/db.service';

@Controller('health')
@SkipThrottle()
export class HealthController {
  constructor(private readonly db: DbService) {}

  @Get()
  async check() {
    try {
      await this.db.ping();
      return { status: 'ok' };
    } catch {
      throw new ServiceUnavailableException({ code: 'db_unavailable', message: 'Service indisponible.' });
    }
  }
}
