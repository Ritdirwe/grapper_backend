import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HttpModule } from '@nestjs/axios';
import { Transaction } from './domain/entities/transaction.entity';
import { SavedPaymentMethod } from './domain/entities/saved-payment-method.entity';
import { Payout } from './domain/entities/payout.entity';
import { PayoutMethod } from '@contexts/identity/user-management/domain/entities/payout-method.entity';
import { Profile } from '@contexts/identity/user-management/domain/entities/profile.entity';
import { PaymentService } from './application/services/payment.service';
import { SavedPaymentMethodService } from './application/services/saved-payment-method.service';
import { PayoutService } from './application/services/payout.service';
import { PayoutReleaseService } from './application/services/payout-release.service';
import { PaystackService } from './infrastructure/gateways/paystack.service';
import { StripeService } from './infrastructure/gateways/stripe.service';
import { FlutterwaveService } from './infrastructure/gateways/flutterwave.service';
import { StripeMobileGatewayService } from './infrastructure/gateways/stripe-mobile-gateway.service';
import { PaymentController } from './presentation/payment.controller';
import { SavedPaymentMethodController } from './presentation/saved-payment-method.controller';
import { PayoutController } from './presentation/payout.controller';
import { PayoutRelease } from './domain/entities/payout-release.entity';
import { Refund } from './domain/entities/refund.entity';
import { PayoutEligibilityService } from './application/services/payout-eligibility.service';
import { FinancialOperationsService } from './application/services/financial-operations.service';
import { AdminFinanceReadService } from './application/services/admin-finance-read.service';
import { PaymentWebhookLogService } from './application/services/payment-webhook-log.service';
import { AdminFinanceController } from './presentation/admin-finance.controller';
import { AdminRefundsController } from './presentation/admin-refunds.controller';
import { AdminPayoutsController } from './presentation/admin-payouts.controller';
import { AdminOperationRequest } from '@infrastructure/operations/domain/entities/admin-operation-request.entity';
import { financeOperationModuleRegistration } from '@infrastructure/operations/finance-operation-module-registration';
import { NotificationModule } from '@contexts/community/notification/notification.module';

@Module({
  imports: [TypeOrmModule.forFeature([Transaction, SavedPaymentMethod, Payout, PayoutMethod, PayoutRelease, Profile, Refund, AdminOperationRequest]), HttpModule, NotificationModule, financeOperationModuleRegistration()],
  controllers: [PaymentController, SavedPaymentMethodController, PayoutController, AdminFinanceController, AdminRefundsController, AdminPayoutsController],
  providers: [
    PaymentService,
    SavedPaymentMethodService,
    PayoutService,
    PayoutReleaseService,
    PayoutEligibilityService,
    FinancialOperationsService,
    AdminFinanceReadService,
    PaymentWebhookLogService,
    PaystackService,
    StripeService,
    StripeMobileGatewayService,
    FlutterwaveService,
  ],
  exports: [
    PaymentService,
    SavedPaymentMethodService,
    PayoutService,
    PayoutReleaseService,
    PayoutEligibilityService,
    FinancialOperationsService,
    PaystackService,
    StripeService,
    StripeMobileGatewayService,
    FlutterwaveService,
  ],
})
export class PaymentModule {}
