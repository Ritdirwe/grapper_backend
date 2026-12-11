import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsInt,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { UserRole, UserStatus } from '../../../domain/value-objects/user-role.vo';
import { VerificationStatus } from '../../domain/value-objects/user-enums.vo';

export class AdminCreateUserDto {
  @ApiProperty({ example: 'user@grapper.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'StrongPass!2026' })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;

  @ApiProperty({ enum: [UserRole.USER, UserRole.PROVIDER], default: UserRole.USER })
  @IsIn([UserRole.USER, UserRole.PROVIDER])
  role: UserRole = UserRole.USER;

  @ApiProperty({ example: 'Jane Doe' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  fullName: string;

  @ApiProperty({ required: false, example: 'Jane' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  displayName?: string;

  @ApiProperty({ required: false, example: '+2348012345678' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phoneNumber?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  country?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  university?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  bio?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  businessName?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  emailVerified?: boolean;

  @ApiProperty({ required: false, enum: VerificationStatus })
  @IsOptional()
  @IsEnum(VerificationStatus)
  verificationStatus?: VerificationStatus;
}

export class AdminDeleteUserDto {
  @ApiProperty({ required: false, enum: UserStatus })
  @IsOptional()
  @IsEnum(UserStatus)
  expectedStatus?: UserStatus;

  @ApiProperty({ example: 'Account removed by administrator' })
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;
}

/**
 * Generic core-account edit. Role and status are deliberately NOT accepted
 * here: they have dedicated audited transitions (status) or protected
 * role-assignment flows, so a generic save can never grant privileges.
 */
export class AdminUpdateUserDto {
  @ApiProperty({ required: false, example: "+2348012345678" })
  @IsOptional()
  @IsString()
  phoneNumber?: string;
}

/** Dedicated audited status transition (suspend/ban/activate). */
export class AdminUserStatusTransitionDto {
  @ApiProperty({ description: 'Status the caller observed; the transition conflicts if it no longer matches' })
  @IsEnum(UserStatus)
  expectedStatus: UserStatus;

  @ApiProperty({ example: 'Repeated fraudulent listings' })
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;
}

/** Dedicated audited strike transition with a mandatory reason. */
export class AdminUserStrikeTransitionDto {
  @ApiProperty({ example: 'Prohibited content after warning' })
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;
}

/** Manual profile verification decision. A reason is required to reject. */
export class AdminUserVerificationTransitionDto {
  @ApiProperty({ required: false, example: 'Document image is unreadable' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

/**
 * Generic profile edit. Privileged profile fields (verificationStatus,
 * strikeCount, isFeatured) are deliberately NOT accepted here; each has a
 * dedicated audited transition with its own permission.
 */
export class AdminUpdateProfileDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  fullName?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  displayName?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  bio?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  avatarUrl?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  coverImageUrl?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  location?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  country?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  website?: string;

  @ApiProperty({ example: 'University of Lagos', required: false })
  @IsOptional()
  @IsString()
  university?: string;
}

export class AdminUserListQueryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiProperty({ enum: UserRole, required: false })
  @IsOptional()
  @IsEnum(UserRole)
  role?: UserRole;

  @ApiProperty({ enum: UserStatus, required: false })
  @IsOptional()
  @IsEnum(UserStatus)
  status?: UserStatus;

  @ApiProperty({ enum: VerificationStatus, required: false })
  @IsOptional()
  @IsEnum(VerificationStatus)
  verificationStatus?: VerificationStatus;

  @ApiProperty({ example: 1, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiProperty({ example: 20, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class AdminUserResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  email: string;

  @ApiProperty({ required: false })
  phoneNumber?: string;

  @ApiProperty({ enum: UserRole })
  role: UserRole;

  @ApiProperty({ enum: UserStatus })
  status: UserStatus;

  @ApiProperty()
  emailVerified: boolean;

  @ApiProperty()
  phoneVerified: boolean;

  @ApiProperty({ required: false })
  lastLoginAt?: Date;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty({ required: false })
  profile?: {
    fullName?: string;
    displayName?: string;
    bio?: string;
    avatarUrl?: string;
    coverImageUrl?: string;
    location?: string;
    country?: string;
    city?: string;
    website?: string;
    university?: string;
    verificationStatus: VerificationStatus;
    strikeCount: number;
    isFeatured: boolean;
  };
}

export class AdminVerificationListQueryDto {
  @ApiProperty({ enum: VerificationStatus, required: false })
  @IsOptional()
  @IsEnum(VerificationStatus)
  status?: VerificationStatus;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  userId?: string;

  @ApiProperty({ example: 1, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiProperty({ example: 20, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  limit?: number = 20;
}

export class AdminReviewVerificationDto {
  @ApiProperty({ enum: VerificationStatus })
  @IsEnum(VerificationStatus)
  status: VerificationStatus;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  reviewNote?: string;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by the reviewer' })
  @IsInt()
  @Min(1)
  expectedVersion: number;
}

export class AdminAssignReviewerDto {
  @ApiProperty()
  @IsUUID()
  reviewerUserId: string;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by the assigner' })
  @IsInt()
  @Min(1)
  expectedVersion: number;
}

export class AdminVerificationResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  userId: string;

  @ApiProperty()
  profileId: string;

  @ApiProperty({ enum: VerificationStatus })
  status: VerificationStatus;

  @ApiProperty()
  credentialType: string;

  @ApiProperty({ required: false, description: 'Flexible credential payload attached to the verification request' })
  credentialData?: Record<string, any>;

  @ApiProperty({ required: false, description: 'Number of stored documents; raw URLs are never serialized to staff lists' })
  documentCount?: number;

  @ApiProperty({ description: 'Optimistic-concurrency version for review decisions' })
  version: number;

  @ApiProperty({ required: false, description: 'Staff user assigned as reviewer, if any' })
  assignedReviewerId?: string;

  @ApiProperty()
  submittedAt: Date;

  @ApiProperty({ required: false })
  reviewedAt?: Date;

  @ApiProperty({ required: false })
  reviewedBy?: string;

  @ApiProperty({ required: false })
  reviewNote?: string;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

export class AdminAssignRoleDto {
  @ApiProperty({ enum: UserRole })
  @IsEnum(UserRole)
  role: UserRole;
}

export class AdminSetPrimaryRoleDto {
  @ApiProperty({ enum: UserRole })
  @IsEnum(UserRole)
  role: UserRole;
}

export class AdminUserRoleAssignmentResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  userId: string;

  @ApiProperty({ enum: UserRole })
  role: UserRole;

  @ApiProperty()
  isPrimary: boolean;

  @ApiProperty({ required: false })
  assignedBy?: string;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
