import {
  IsString,
  IsEnum,
  IsOptional,
  IsUUID,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { TransactionType, PaymentGateway } from '../../domain/value-objects/payment-enums.vo';

export enum PayableEntityType {
  BOOKING = 'booking',
  ORDER = 'order',
}

export class InitializePaymentDto {
  @ApiProperty({ enum: PayableEntityType })
  @IsEnum(PayableEntityType)
  entityType: PayableEntityType;

  @ApiProperty({ example: 'uuid-of-booking-or-order' })
  @IsUUID()
  entityId: string;

  @ApiProperty({ example: 'card', required: false })
  @IsString()
  @IsOptional()
  channel?: string;
}

export class VerifyPaymentDto {
  @ApiProperty({ example: 'T123456789' })
  @IsString()
  reference: string;
}

export class TransactionResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  reference: string;

  @ApiProperty()
  userId: string;

  @ApiProperty({ enum: TransactionType })
  type: TransactionType;

  @ApiProperty()
  amount: number;

  @ApiProperty()
  currency: string;

  @ApiProperty()
  status: string;

  @ApiProperty({ enum: PaymentGateway })
  gateway: PaymentGateway;

  @ApiProperty({ required: false })
  gatewayReference?: string;

  @ApiProperty({ required: false })
  orderId?: string;

  @ApiProperty({ required: false })
  bookingId?: string;

  @ApiProperty({ required: false })
  description?: string;

  @ApiProperty({ required: false })
  paidAt?: Date;

  @ApiProperty({ required: false })
  failedAt?: Date;

  @ApiProperty({ required: false })
  failureReason?: string;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

export class PaymentInitializationResponseDto {
  @ApiProperty()
  reference: string;

  @ApiProperty({ required: false })
  authorizationUrl?: string;

  @ApiProperty({ required: false })
  clientSecret?: string;

  @ApiProperty({ required: false })
  accessCode?: string;

  @ApiProperty({ required: false, enum: PaymentGateway })
  processor?: PaymentGateway;

  @ApiProperty({ required: false, enum: ['redirect', 'sdk', 'embedded'] })
  mode?: 'redirect' | 'sdk' | 'embedded';

  @ApiProperty({ required: false, description: 'Public/publishable key for active gateway SDK' })
  publicKey?: string;
}
