import {
  IsEnum,
  IsInt,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import {
  SupportTicketCategory,
  SupportTicketPriority,
  SupportTicketSenderRole,
  SupportTicketStatus,
} from '../../domain/value-objects/support-ticket-enums.vo';

export class CreateSupportTicketDto {
  @ApiProperty({ enum: SupportTicketCategory })
  @IsEnum(SupportTicketCategory)
  category: SupportTicketCategory;

  @ApiProperty({ required: false, example: 'uuid-or-reference-of-target-resource' })
  @IsString()
  @IsOptional()
  @MaxLength(120)
  targetId?: string;

  @ApiProperty({ example: 'Payment was deducted but order is still pending', maxLength: 180 })
  @IsString()
  @MinLength(6)
  @MaxLength(180)
  subject: string;

  @ApiProperty({ example: 'I completed checkout but transaction succeeded without updating my order.' })
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  description: string;

  @ApiProperty({ enum: SupportTicketPriority, required: false, default: SupportTicketPriority.NORMAL })
  @IsEnum(SupportTicketPriority)
  @IsOptional()
  priority?: SupportTicketPriority;
}

export class AddSupportTicketMessageDto {
  @ApiProperty({ example: 'Please share your transaction reference so we can verify your payment.' })
  @IsString()
  @MinLength(2)
  @MaxLength(2000)
  message: string;

  @ApiProperty({ required: false, isArray: true, example: ['https://example.com/evidence.png'] })
  @IsOptional()
  attachments?: string[];

  @ApiProperty({ required: false, default: false })
  @IsOptional()
  isInternalNote?: boolean;
}

export class UpdateSupportTicketStatusDto {
  @ApiProperty({ enum: SupportTicketStatus })
  @IsEnum(SupportTicketStatus)
  status: SupportTicketStatus;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by staff' })
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiProperty({ required: false, example: 'Customer confirmed resolution' })
  @IsString()
  @MaxLength(1000)
  @IsOptional()
  reason?: string;
}

export class AssignSupportTicketDto {
  @ApiProperty({ required: false, description: 'Active staff user UUID, or null to unassign' })
  @IsUUID()
  @IsOptional()
  assigneeUserId?: string | null;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by staff' })
  @IsInt()
  @Min(1)
  expectedVersion: number;
}

export class EscalateSupportTicketDto {
  @ApiProperty({ example: 'SLA breach risk: no public reply for 48h' })
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by staff' })
  @IsInt()
  @Min(1)
  expectedVersion: number;
}

export class UpdateSupportTicketPriorityDto {
  @ApiProperty({ enum: SupportTicketPriority })
  @IsEnum(SupportTicketPriority)
  priority: SupportTicketPriority;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by staff' })
  @IsInt()
  @Min(1)
  expectedVersion: number;

  @ApiProperty({ required: false })
  @IsString()
  @MaxLength(1000)
  @IsOptional()
  reason?: string;
}

export class SupportTicketQueryDto {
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

  @ApiProperty({ required: false, enum: SupportTicketStatus })
  @IsEnum(SupportTicketStatus)
  @IsOptional()
  status?: SupportTicketStatus;

  @ApiProperty({ required: false, enum: SupportTicketCategory })
  @IsEnum(SupportTicketCategory)
  @IsOptional()
  category?: SupportTicketCategory;

  @ApiProperty({ required: false, example: 'payment pending' })
  @IsString()
  @IsOptional()
  @MaxLength(120)
  search?: string;

  @ApiProperty({ required: false, enum: SupportTicketPriority })
  @IsEnum(SupportTicketPriority)
  @IsOptional()
  priority?: SupportTicketPriority;

  @ApiProperty({ required: false, description: 'Staff UUID or the literal "unassigned"' })
  @IsString()
  @IsOptional()
  @MaxLength(120)
  assignedTo?: string;

  @ApiProperty({ required: false, enum: ['recent', 'priority', 'oldest_open'], default: 'recent' })
  @IsIn(['recent', 'priority', 'oldest_open'])
  @IsOptional()
  sort?: 'recent' | 'priority' | 'oldest_open';
}

export class SupportTicketMessageResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: SupportTicketSenderRole })
  senderRole: SupportTicketSenderRole;

  @ApiProperty({ required: false })
  senderId?: string;

  @ApiProperty()
  message: string;

  @ApiProperty({ isArray: true, required: false })
  attachments?: string[];

  @ApiProperty({ default: false })
  isInternalNote: boolean;

  @ApiProperty()
  createdAt: Date;
}

export class SupportTicketResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  ticketNumber: string;

  @ApiProperty({ enum: SupportTicketCategory })
  category: SupportTicketCategory;

  @ApiProperty({ required: false })
  targetId?: string;

  @ApiProperty()
  subject: string;

  @ApiProperty()
  description: string;

  @ApiProperty({ enum: SupportTicketPriority })
  priority: SupportTicketPriority;

  @ApiProperty({ enum: SupportTicketStatus })
  status: SupportTicketStatus;

  @ApiProperty()
  creatorId: string;

  @ApiProperty({ required: false })
  lastReplyAt?: Date;

  @ApiProperty({ required: false })
  closedAt?: Date;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiProperty({ required: false })
  assignedTo?: string;

  @ApiProperty()
  escalationLevel: number;

  @ApiProperty({ required: false })
  escalatedAt?: Date;

  @ApiProperty()
  version: number;

  @ApiProperty({ required: false })
  firstResponseAt?: Date;

  @ApiProperty({ required: false })
  lastPublicReplyAt?: Date;
}

export class SupportTicketDetailResponseDto {
  @ApiProperty({ type: SupportTicketResponseDto })
  ticket: SupportTicketResponseDto;

  @ApiProperty({ isArray: true, type: SupportTicketMessageResponseDto })
  messages: SupportTicketMessageResponseDto[];
}

export class SupportTicketListResponseDto {
  @ApiProperty({ isArray: true, type: SupportTicketResponseDto })
  tickets: SupportTicketResponseDto[];

  @ApiProperty()
  total: number;
}
