import { Type } from 'class-transformer';
import {
  IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { AccountRiskFlagStatus, AccountRiskFlagType } from '../../domain/entities/account-risk-flag.entity';

export class AdminFlaggedQueryDto {
  @ApiProperty({ required: false, default: 1 })
  @Type(() => Number) @IsInt() @Min(1) @IsOptional()
  page = 1;

  @ApiProperty({ required: false, default: 20 })
  @Type(() => Number) @IsInt() @Min(1) @Max(100) @IsOptional()
  limit = 20;

  @ApiProperty({ required: false, enum: AccountRiskFlagStatus })
  @IsEnum(AccountRiskFlagStatus) @IsOptional()
  status?: AccountRiskFlagStatus;

  @ApiProperty({ required: false, enum: AccountRiskFlagType })
  @IsEnum(AccountRiskFlagType) @IsOptional()
  flagType?: AccountRiskFlagType;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  userId?: string;

  @ApiProperty({ required: false, description: 'Case-insensitive subject email search' })
  @IsString() @MaxLength(120) @IsOptional()
  search?: string;
}

export class CreateAccountRiskFlagDto {
  @ApiProperty()
  @IsUUID()
  userId: string;

  @ApiProperty({ enum: AccountRiskFlagType })
  @IsEnum(AccountRiskFlagType)
  flagType: AccountRiskFlagType;

  @ApiProperty({ example: 'Multiple chargebacks in 30 days' })
  @IsString() @MinLength(1) @MaxLength(1000)
  reason: string;
}

export class ResolveAccountRiskFlagDto {
  @ApiProperty({ example: 'Reviewed; strikes stand at current count' })
  @IsString() @MinLength(1) @MaxLength(1000)
  resolutionNotes: string;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by staff' })
  @IsInt() @Min(1)
  expectedVersion: number;
}
