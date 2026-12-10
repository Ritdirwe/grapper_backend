import {
  IsString,
  IsEnum,
  IsOptional,
  MaxLength,
  MinLength,
  IsUUID,
  IsNumber,
  IsInt,
  Min,
  Max,
  IsIn,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import { ReportReason, ReportStatus } from '../../domain/value-objects/moderation-enums.vo';
import { BookingStatus } from '@contexts/marketplace/booking/domain/value-objects/booking-enums.vo';
import { ReviewModerationStatus, ReviewType } from '@contexts/marketplace/reviews/domain/entities/review.entity';

export class CreateReportDto {
  @ApiProperty({ example: 'post' })
  @IsString()
  targetType: string;

  @ApiProperty({ example: 'uuid-of-target' })
  @IsUUID()
  targetId: string;

  @ApiProperty({ enum: ReportReason })
  @IsEnum(ReportReason)
  reason: ReportReason;

  @ApiProperty({ example: 'This post contains hate speech.', required: false, maxLength: 500 })
  @IsString()
  @IsOptional()
  @MaxLength(500)
  description?: string;
}

export class ResolveReportDto {
  @ApiProperty({ enum: [ReportStatus.RESOLVED, ReportStatus.DISMISSED] })
  @IsIn([ReportStatus.RESOLVED, ReportStatus.DISMISSED])
  status: ReportStatus;

  @ApiProperty({ example: 'Target post has been removed.', required: false, maxLength: 1000 })
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  resolutionNotes?: string;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by the moderator' })
  @IsInt()
  @Min(1)
  expectedVersion: number;
}

export class ReportReporterDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ required: false, description: 'Null when the viewer lacks user-management read' })
  email?: string | null;

  @ApiProperty({ description: 'True when reporter identity is masked for this viewer' })
  masked: boolean;
}

export class ReportResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  reporterId: string;

  @ApiProperty()
  targetType: string;

  @ApiProperty()
  targetId: string;

  @ApiProperty({ enum: ReportReason })
  reason: ReportReason;

  @ApiProperty({ required: false })
  description?: string;

  @ApiProperty({ enum: ReportStatus })
  status: ReportStatus;

  @ApiProperty({ required: false })
  resolvedById?: string;

  @ApiProperty({ required: false })
  resolutionNotes?: string;

  @ApiProperty({ required: false })
  resolvedAt?: Date;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiProperty({ description: 'Optimistic-concurrency version for resolution' })
  version: number;

  @ApiProperty({ required: false, type: ReportReporterDto })
  reporter?: ReportReporterDto;
}

export class SystemStatsDto {
  @ApiProperty()
  users: {
    total: number;
    active: number;
    newToday: number;
  };
  @ApiProperty()
  services: {
    total: number;
    active: number;
  };
  @ApiProperty()
  revenue: {
    total: number;
    today: number;
    thisMonth: number;
  };
  @ApiProperty()
  activity: {
    posts: number;
    bookings: number;
    reports: number;
  };

  @ApiProperty()
  bookings: {
    total: number;
    pending: number;
    inProgress: number;
    completed: number;
    disputed: number;
  };

  @ApiProperty()
  payments: {
    totalTransactions: number;
    totalVolume: number;
    pendingPayouts: number;
    completedPayouts: number;
  };
}

export class AdminBookingListDto {
  @ApiProperty({ isArray: true })
  bookings: Record<string, unknown>[];

  @ApiProperty()
  total: number;
}

export class AdminBookingsQueryDto {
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

  @ApiProperty({ required: false, enum: BookingStatus })
  @IsEnum(BookingStatus)
  @IsOptional()
  status?: BookingStatus;

  @ApiProperty({ required: false, example: 'seedpay' })
  @IsString()
  @MaxLength(120)
  @IsOptional()
  search?: string;
}

export class AdminUpdateBookingStatusDto {
  @ApiProperty({ enum: [BookingStatus.CANCELLED, BookingStatus.DISPUTED] })
  @IsIn([BookingStatus.CANCELLED, BookingStatus.DISPUTED])
  status: BookingStatus;

  @ApiProperty({ example: 'Fraud suspected' })
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by staff' })
  @IsInt()
  @Min(1)
  expectedVersion: number;
}

export class AdminPaymentListDto {
  @ApiProperty({ isArray: true })
  transactions: Record<string, unknown>[];

  @ApiProperty()
  total: number;
}

export class AdminDisputeListDto {
  @ApiProperty({ isArray: true })
  disputes: Record<string, unknown>[];

  @ApiProperty()
  total: number;
}

export class ResolveDisputeAdminDto {
  @ApiProperty({ example: 'Provider updated the deliverables and both parties agreed.' })
  @IsString()
  @MaxLength(1000)
  resolution: string;

  @ApiProperty({ required: false, example: 'Refund approved by admin.' })
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  adminNotes?: string;

  @ApiProperty({ required: false, example: 1000 })
  @IsNumber()
  @IsOptional()
  refundAmount?: number;
}

export class AdminReviewsQueryDto {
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

  @ApiProperty({ required: false, enum: ReviewType })
  @IsEnum(ReviewType)
  @IsOptional()
  reviewType?: ReviewType;

  @ApiProperty({ required: false, enum: ['visible', 'hidden', 'removed'] })
  @IsIn(['visible', 'hidden', 'removed'])
  @IsOptional()
  moderationStatus?: string;
}

export class ModerateReviewDto {
  @ApiProperty({ enum: ['hide', 'restore', 'remove'] })
  @IsIn(['hide', 'restore', 'remove'])
  action: 'hide' | 'restore' | 'remove';

  @ApiProperty({ example: 'Policy-violating content' })
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by the moderator' })
  @IsInt()
  @Min(1)
  expectedVersion: number;
}

export class AdminReviewResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  serviceId: string;

  @ApiProperty()
  userId: string;

  @ApiProperty({ enum: ReviewType })
  reviewType: ReviewType;

  @ApiProperty({ required: false })
  bookingId?: string;

  @ApiProperty()
  rating: number;

  @ApiProperty({ required: false })
  comment?: string;

  @ApiProperty({ required: false })
  response?: string;

  @ApiProperty()
  helpfulCount: number;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiProperty({ enum: ['visible', 'hidden', 'removed'] })
  moderationStatus: string;

  @ApiProperty({ required: false })
  moderatedAt?: Date;

  @ApiProperty({ required: false })
  moderatedBy?: string;

  @ApiProperty({ required: false })
  moderationReason?: string;

  @ApiProperty({ required: false, description: 'Author email, only with user-management read' })
  authorEmail?: string | null;

  @ApiProperty({ required: false })
  serviceTitle?: string;

  @ApiProperty()
  version: number;
}

export class AdminReviewListDto {
  @ApiProperty({ isArray: true, type: AdminReviewResponseDto })
  reviews: AdminReviewResponseDto[];

  @ApiProperty()
  total: number;
}

export class OverviewTotalsDto {
  @ApiProperty()
  users: number;

  @ApiProperty()
  profiles: number;

  @ApiProperty()
  posts: number;

  @ApiProperty()
  comments: number;

  @ApiProperty()
  services: number;

  @ApiProperty()
  ads: number;

  @ApiProperty()
  bookings: number;

  @ApiProperty()
  activeSessions: number;
}

export class DailyCountPointDto {
  @ApiProperty()
  day: string;

  @ApiProperty()
  count: number;
}

export class DailySpendPointDto {
  @ApiProperty()
  day: string;

  @ApiProperty()
  spend: number;
}

export class TopUniversityPointDto {
  @ApiProperty()
  university: string;

  @ApiProperty()
  count: number;
}

export class AdminOverviewDto {
  @ApiProperty({ type: OverviewTotalsDto })
  totals: OverviewTotalsDto;

  @ApiProperty({ type: [DailyCountPointDto] })
  postsByDay: DailyCountPointDto[];

  @ApiProperty({ type: [DailyCountPointDto] })
  commentsByDay: DailyCountPointDto[];

  @ApiProperty({ type: [DailySpendPointDto] })
  spendByDay: DailySpendPointDto[];

  @ApiProperty({ type: [TopUniversityPointDto] })
  topUniversities: TopUniversityPointDto[];
}

export class RecountPostCommentsDto {
  @ApiProperty()
  updatedPosts: number;
}
