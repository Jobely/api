import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { EmailModule } from '../email/email.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { MfaService } from './mfa.service';
import { PasswordResetService } from './password-reset.service';
import { JWT_AUDIENCE, JWT_ISSUER, TokenService } from './token.service';

@Module({
  imports: [
    EmailModule,
    JwtModule.registerAsync({
      inject: [APP_ENV],
      useFactory: (env: AppEnv) => ({
        secret: env.jwtAccessSecret,
        signOptions: { algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: env.accessTokenTtlSeconds },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, MfaService, PasswordResetService, TokenService, JwtAuthGuard],
  exports: [AuthService, MfaService, TokenService, JwtAuthGuard],
})
export class AuthModule {}
