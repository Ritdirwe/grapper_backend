import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { User } from './domain/entities/user.entity';
import { RefreshToken } from './domain/entities/refresh-token.entity';
import { VerificationCode } from './domain/entities/verification-code.entity';
import { Profile } from '@contexts/identity/user-management/domain/entities/profile.entity';
import { AuthActivity } from './domain/entities/auth-activity.entity';
import { AuthService } from './application/services/auth.service';
import { AuthActivityService } from './application/services/auth-activity.service';
import { PasswordHasherService } from './domain/services/password-hasher.service';
import { JwtStrategy } from './infrastructure/strategies/jwt.strategy';
import { AuthController } from './presentation/auth.controller';
import { AdminAuthService } from './application/services/admin-auth.service';
import { StaffMfaAdapter } from './infrastructure/staff-mfa.adapter';
import { StaffSession } from './domain/entities/staff-session.entity';
import { StaffChallenge } from './domain/entities/staff-challenge.entity';
import { AdminAuthController } from './presentation/admin-auth.controller';
import { APP_GUARD } from '@nestjs/core';
import { BackofficeBoundaryGuard } from '@common/guards/backoffice-boundary.guard';
import { STAFF_SESSION_AUTHENTICATOR } from '@shared/contracts/staff-session.contract';

@Module({
  imports: [
    TypeOrmModule.forFeature([User, RefreshToken, VerificationCode, Profile, AuthActivity, StaffSession, StaffChallenge]),
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: configService.get<string>('jwt.secret'),
        signOptions: {
          expiresIn: (configService.get<string>('jwt.expiresIn') || '7d') as any,
        },
      }),
    }),
  ],
  controllers: [AuthController, AdminAuthController],
  providers: [
    AuthService, AuthActivityService, PasswordHasherService, JwtStrategy, AdminAuthService, StaffMfaAdapter,
    { provide: STAFF_SESSION_AUTHENTICATOR, useExisting: AdminAuthService },
    { provide: APP_GUARD, useClass: BackofficeBoundaryGuard },
  ],
  exports: [AuthService, AuthActivityService, PasswordHasherService, AdminAuthService],
})
export class IdentityModule {}
