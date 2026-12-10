import { Type } from 'class-transformer';
import {
  IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { AdStatus } from '../../domain/value-objects/ad-enums.vo';

export class AdminAdsQueryDto {
  @ApiProperty({ required: false, enum: AdStatus })
  @IsEnum(AdStatus)
  @IsOptional()
  status?: AdStatus;

  @ApiProperty({ required: false, description: 'Advertiser user UUID' })
  @IsUUID()
  @IsOptional()
  advertiserId?: string;

  @ApiProperty({ required: false, description: 'Title search (case-insensitive)' })
  @IsString()
  @MaxLength(200)
  @IsOptional()
  search?: string;

  @ApiProperty({ required: false, example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page?: number;

  @ApiProperty({ required: false, example: 20 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit?: number;
}

export class ReviewAdDto {
  @ApiProperty({ enum: ['approve', 'reject'] })
  @IsIn(['approve', 'reject'])
  decision: 'approve' | 'reject';

  @ApiProperty({ example: 1, description: 'Current advertisement version; stale decisions conflict with 409' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiProperty({ required: false, minLength: 3, maxLength: 1000, description: 'Required when rejecting' })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  @IsOptional()
  reason?: string;
}

export class SetAdStatusDto {
  @ApiProperty({ enum: ['pause', 'resume', 'end'] })
  @IsIn(['pause', 'resume', 'end'])
  action: 'pause' | 'resume' | 'end';

  @ApiProperty({ example: 1, description: 'Current advertisement version; stale actions conflict with 409' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiProperty({ required: false, minLength: 3, maxLength: 1000, description: 'Required for pause and end' })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  @IsOptional()
  reason?: string;
}
