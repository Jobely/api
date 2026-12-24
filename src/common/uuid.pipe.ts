import { BadRequestException, Injectable, ParseUUIDPipe } from '@nestjs/common';

/** Paramètre de route UUID, avec la même forme d'erreur que le reste de l'API. */
@Injectable()
export class UuidPipe extends ParseUUIDPipe {
  constructor() {
    super({
      exceptionFactory: () => new BadRequestException({
        code: 'validation_error', message: 'Données invalides.', fields: [{ field: 'id', rules: ['isUuid'] }],
      }),
    });
  }
}
