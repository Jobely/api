import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { join } from 'path';
import type { AppEnv } from './config/env';

/** Configuration commune à main.ts et aux tests e2e. */
export function configureApp(app: NestExpressApplication, env: AppEnv): void {
  app.set('trust proxy', 1); // derrière le proxy Railway : IP client correcte pour la limitation de débit
  app.disable('x-powered-by');
  app.use(helmet());
  // Page web de l'invitation : fichiers statiques, le jeton reste dans le fragment de l'adresse.
  app.useStaticAssets(join(__dirname, 'invitations', 'page'), {
    prefix: '/invitation',
    setHeaders: (res) => {
      // Sans « upgrade-insecure-requests » (défaut de helmet), qui casserait la page en http local.
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      res.setHeader('Cache-Control', 'no-cache');
    },
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      // Ne renvoie jamais les valeurs saisies (mots de passe) : uniquement champ + règles.
      exceptionFactory: (errors) =>
        new BadRequestException({
          code: 'validation_error',
          message: 'Données invalides.',
          fields: errors.map((e) => ({ field: e.property, rules: Object.keys(e.constraints ?? {}) })),
        }),
    }),
  );
  if (env.corsOrigins.length > 0) app.enableCors({ origin: env.corsOrigins });

  if (env.swaggerEnabled) {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Jobly API').setVersion('0.1').addBearerAuth().build(),
    );
    SwaggerModule.setup('docs', app, doc);
  }
}
