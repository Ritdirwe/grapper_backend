import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PaymentModule } from '@contexts/billing/payment/payment.module';
import { Profile } from '@contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '@contexts/identity/user-management/domain/entities/provider-profile.entity';
import { PayoutMethod } from '@contexts/identity/user-management/domain/entities/payout-method.entity';
import { UserPreferences } from '@contexts/identity/user-management/domain/entities/user-preferences.entity';
import { UserFollow } from '@contexts/identity/user-management/domain/entities/user-follow.entity';
import { UserSearch } from '@contexts/identity/user-management/domain/entities/user-search.entity';
import { VerificationRequest } from '@contexts/identity/user-management/domain/entities/verification-request.entity';
import { StrikeEvent } from '@contexts/identity/user-management/domain/entities/strike-event.entity';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '@contexts/identity/domain/entities/refresh-token.entity';
import { PasswordHasherService } from '@contexts/identity/domain/services/password-hasher.service';
import { ProfileService } from '@contexts/identity/user-management/application/services/profile.service';
import { ProfileReadService } from '@contexts/identity/user-management/application/services/profile-read.service';
import { ProviderProfileService } from '@contexts/identity/user-management/application/services/provider-profile.service';
import { PayoutMethodService } from '@contexts/identity/user-management/application/services/payout-method.service';
import { PreferencesService } from '@contexts/identity/user-management/application/services/preferences.service';
import { FollowService } from '@contexts/identity/user-management/application/services/follow.service';
import { AdminUserService } from '@contexts/identity/user-management/application/services/admin-user.service';
import { AdminVerificationDocumentsService } from '@contexts/identity/user-management/application/services/admin-verification-documents.service';
import { UserSearchService } from '@contexts/identity/user-management/application/services/user-search.service';
import { PROFILE_READ_CONTRACT } from '@shared/contracts/profile-read.contract';
import { ProfileController } from '@contexts/identity/user-management/presentation/profile.controller';
import { ProviderProfileController } from '@contexts/identity/user-management/presentation/provider-profile.controller';
import { PayoutMethodController } from '@contexts/identity/user-management/presentation/payout-method.controller';
import { PreferencesController } from '@contexts/identity/user-management/presentation/preferences.controller';
import { FollowController } from '@contexts/identity/user-management/presentation/follow.controller';
import { AdminUserController } from '@contexts/identity/user-management/presentation/admin-user.controller';
import { UserSearchController } from '@contexts/identity/user-management/presentation/user-search.controller';
import { AuditModule } from '@infrastructure/audit/audit.module';
import { NotificationModule } from '@contexts/community/notification/notification.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Profile,
      ProviderProfile,
      PayoutMethod,
      UserPreferences,
      UserFollow,
      UserSearch,
      VerificationRequest,
      StrikeEvent,
      User,
      RefreshToken,
    ]),
    PaymentModule,
    AuditModule,
    NotificationModule,
  ],
  controllers: [
    ProfileController,
    ProviderProfileController,
    PayoutMethodController,
    PreferencesController,
    FollowController,
    AdminUserController,
    UserSearchController,
  ],
  providers: [
    PasswordHasherService,
    ProfileService,
    ProfileReadService,
    {
      provide: PROFILE_READ_CONTRACT,
      useExisting: ProfileReadService,
    },
    ProviderProfileService,
    PayoutMethodService,
    PreferencesService,
    FollowService,
    AdminUserService,
    AdminVerificationDocumentsService,
    UserSearchService,
  ],
  exports: [
    ProfileService,
    ProfileReadService,
    PROFILE_READ_CONTRACT,
    ProviderProfileService,
    PayoutMethodService,
    PreferencesService,
    FollowService,
    AdminUserService,
    AdminVerificationDocumentsService,
    UserSearchService,
  ],
})
export class UserManagementModule {}
