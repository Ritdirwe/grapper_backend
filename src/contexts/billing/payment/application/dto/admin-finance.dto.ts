import { Type } from 'class-transformer';
import {
  IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { PaymentGateway, TransactionStatus, TransactionType } from '../../domain/value-objects/payment-enums.vo';
import { PayoutStatus } from '../../domain/entities/payout.entity';
import { PayoutReleaseSourceType } from '../../domain/entities/payout-release.entity';

export class AdminTransactionsQueryDto {
  @ApiProperty({ required: false, default: 1 })
  @Type(() => Number) @IsInt() @Min(1) @IsOptional()
  page = 1;

  @ApiProperty({ required: false, default: 20 })
  @Type(() => Number) @IsInt() @Min(1) @Max(100) @IsOptional()
  limit = 20;

  @ApiProperty({ required: false, enum: TransactionStatus })
  @IsIn(Object.values(TransactionStatus)) @IsOptional()
  status?: TransactionStatus;

  @ApiProperty({ required: false, enum: TransactionType })
  @IsIn(Object.values(TransactionType)) @IsOptional()
  type?: TransactionType;

  @ApiProperty({ required: false, enum: PaymentGateway })
  @IsIn(Object.values(PaymentGateway)) @IsOptional()
  gateway?: PaymentGateway;

  @ApiProperty({ required: false })
  @IsString() @MaxLength(120) @IsOptional()
  reference?: string;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  userId?: string;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  bookingId?: string;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  orderId?: string;

  @ApiProperty({ required: false, description: 'ISO date, inclusive' })
  @IsString() @IsOptional()
  from?: string;

  @ApiProperty({ required: false, description: 'ISO date, exclusive' })
  @IsString() @IsOptional()
  to?: string;
}

export class AdminFinanceSummaryQueryDto {
  @ApiProperty({ required: false })
  @IsString() @IsOptional()
  from?: string;

  @ApiProperty({ required: false })
  @IsString() @IsOptional()
  to?: string;
}

export class RequestRefundDto {
  @ApiProperty()
  @IsUUID()
  transactionId: string;

  @ApiProperty({ example: '150.00', description: 'Major-unit decimal string in transaction currency' })
  @IsString() @MinLength(1) @MaxLength(32)
  amount: string;

  @ApiProperty({ required: false })
  @IsString() @MaxLength(8) @IsOptional()
  currency?: string;

  @ApiProperty({ example: 'Service not delivered' })
  @IsString() @MinLength(1) @MaxLength(1000)
  reason: string;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  disputeId?: string;
}

export class DecideFinanceOperationDto {
  @ApiProperty({ description: 'Operation version observed by the checker' })
  @IsInt() @Min(1)
  expectedVersion: number;

  @ApiProperty({ required: false })
  @IsString() @MaxLength(1000) @IsOptional()
  reason?: string;
}

export class RequestPayoutReleaseDto {
  @ApiProperty()
  @IsUUID()
  providerId: string;

  @ApiProperty({ enum: PayoutReleaseSourceType })
  @IsEnum(PayoutReleaseSourceType)
  sourceType: PayoutReleaseSourceType;

  @ApiProperty()
  @IsUUID()
  sourceId: string;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  milestoneId?: string;

  @ApiProperty({ example: '150.00' })
  @IsString() @MinLength(1) @MaxLength(32)
  grossAmount: string;

  @ApiProperty({ required: false, example: '0' })
  @IsString() @MaxLength(32) @IsOptional()
  penaltyAmount?: string;

  @ApiProperty({ required: false })
  @IsString() @MaxLength(500) @IsOptional()
  penaltyReason?: string;

  @ApiProperty({ required: false })
  @IsString() @MaxLength(1000) @IsOptional()
  reason?: string;

  @ApiProperty({ required: false })
  @IsInt() @Min(0) @Max(100) @IsOptional()
  progressPercent?: number;
}

export class AdminPayoutsQueryDto {
  @ApiProperty({ required: false, default: 1 })
  @Type(() => Number) @IsInt() @Min(1) @IsOptional()
  page = 1;

  @ApiProperty({ required: false, default: 20 })
  @Type(() => Number) @IsInt() @Min(1) @Max(100) @IsOptional()
  limit = 20;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  providerId?: string;

  @ApiProperty({ required: false, enum: PayoutStatus })
  @IsIn(Object.values(PayoutStatus)) @IsOptional()
  status?: PayoutStatus;
}

export class AdminWebhookDeliveriesQueryDto {
  @ApiProperty({ required: false })
  @IsString() @MaxLength(24) @IsOptional()
  gateway?: string;

  @ApiProperty({ required: false, enum: ['payment', 'payout'] })
  @IsIn(['payment', 'payout']) @IsOptional()
  subject?: 'payment' | 'payout';

  @ApiProperty({ required: false, enum: ['returned', 'error'] })
  @IsIn(['returned', 'error']) @IsOptional()
  outcome?: 'returned' | 'error';

  @ApiProperty({ required: false })
  @IsString() @MaxLength(32) @IsOptional()
  referenceSuffix?: string;

  @ApiProperty({ required: false, enum: ['true', 'false'] })
  @IsIn(['true', 'false']) @IsOptional()
  reviewed?: 'true' | 'false';

  @ApiProperty({ required: false, default: 100 })
  @Type(() => Number) @IsInt() @Min(1) @Max(200) @IsOptional()
  limit = 100;
}

export class ReviewWebhookDeliveryDto {
  @ApiProperty({ required: false })
  @IsString() @MaxLength(500) @IsOptional()
  note?: string;
}

export class RectifyTransactionDto {
  @ApiProperty({ example: 'Customer charged on Paystack; webhook missed during gateway timeout' })
  @IsString() @MinLength(5) @MaxLength(500)
  reason: string;

  @ApiProperty({ required: false, enum: ['complete_from_gateway', 'mark_failed'], default: 'complete_from_gateway' })
  @IsIn(['complete_from_gateway', 'mark_failed']) @IsOptional()
  action?: 'complete_from_gateway' | 'mark_failed';
}
