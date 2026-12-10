import { IsString, Matches } from 'class-validator';

export class StaffChallengeDto {
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  challengeToken: string;
}

export class StaffVerifyDto extends StaffChallengeDto {
  @IsString()
  @Matches(/^\d{6}$/)
  code: string;
}

export class StaffRecoveryDto extends StaffChallengeDto {
  @IsString()
  @Matches(/^[a-f0-9]{32}$/)
  code: string;
}

export class StaffRefreshDto {
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  refreshToken: string;
}

export class StaffStepUpDto {
  @IsString()
  @Matches(/^\d{6}$/)
  code: string;
}
