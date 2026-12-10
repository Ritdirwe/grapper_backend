import { Body, Controller, Headers, HttpCode, Post, Req, SetMetadata } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AdminAuthService } from '../application/services/admin-auth.service';
import { LoginDto } from '../application/dto/auth.dto';
import { StaffChallengeDto, StaffVerifyDto, StaffRecoveryDto, StaffRefreshDto, StaffStepUpDto } from '../application/dto/admin-auth.dto';

/** Entry routes use restricted challenges; refresh/logout/step-up authenticate inside the service. */
@ApiTags('Staff authentication')
@SetMetadata('staff-auth-entry', true)
@Controller('admin/auth')
export class AdminAuthController {
  constructor(private readonly auth: AdminAuthService) {}

  @Post('login')
  @HttpCode(200)
  login(@Body() dto: LoginDto, @Req() request: { ip?: string; headers?: { 'user-agent'?: string } }) {
    return this.auth.login(dto, { ipAddress: request.ip, userAgent: request.headers?.['user-agent'] });
  }

  @Post('mfa/enrollment')
  @HttpCode(200)
  enrollment(@Body() dto: StaffChallengeDto) { return this.auth.enrollment(dto.challengeToken); }

  @Post('mfa/enrollment/confirm')
  @HttpCode(200)
  confirm(@Body() dto: StaffVerifyDto) { return this.auth.verify(dto.challengeToken, dto.code, 'enroll'); }

  @Post('mfa/verify')
  @HttpCode(200)
  verify(@Body() dto: StaffVerifyDto) { return this.auth.verify(dto.challengeToken, dto.code); }

  @Post('mfa/recovery')
  @HttpCode(200)
  recovery(@Body() dto: StaffRecoveryDto) { return this.auth.verify(dto.challengeToken, dto.code, 'recovery'); }

  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() dto: StaffRefreshDto) { return this.auth.refresh(dto.refreshToken); }

  @Post('logout')
  @HttpCode(204)
  logout(@Headers('authorization') authorization: string) { return this.auth.logout(authorization || ''); }

  @Post('mfa/enroll-self')
  @HttpCode(200)
  enrollSelf(@Headers('authorization') authorization: string) {
    return this.auth.enrollSelf(authorization || '');
  }

  @Post('mfa/enroll-self/confirm')
  @HttpCode(200)
  confirmEnrollSelf(@Headers('authorization') authorization: string, @Body() dto: StaffStepUpDto) {
    return this.auth.confirmEnrollSelf(authorization || '', dto.code);
  }

  @Post('step-up')
  @HttpCode(200)
  stepUp(@Headers('authorization') authorization: string, @Body() dto: StaffStepUpDto) {
    return this.auth.stepUp(authorization || '', dto.code);
  }
}
