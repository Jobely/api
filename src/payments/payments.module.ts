import { Module } from '@nestjs/common';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { FedaPayProvider } from './fedapay-provider';
import { PaymentProvider, UnconfiguredPaymentProvider } from './payment-provider';
import { PaymentWebhookController, TestPaymentController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { TestPaymentProvider } from './test-payment-provider';

@Module({
  controllers: [PaymentWebhookController, TestPaymentController],
  providers: [
    PaymentsService,
    {
      provide: PaymentProvider,
      inject: [APP_ENV],
      // Nouveau prestataire : une classe PaymentProvider, une ligne ici et ses variables dans env.ts.
      useFactory: (env: AppEnv): PaymentProvider => {
        switch (env.paymentProvider) {
          case 'fedapay': return new FedaPayProvider(env.fedapay!);
          case 'test': return new TestPaymentProvider(env.publicApiUrl!);
          case 'none': return new UnconfiguredPaymentProvider();
        }
      },
    },
  ],
  exports: [PaymentsService, PaymentProvider],
})
export class PaymentsModule {}
