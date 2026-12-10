import { Type } from 'class-transformer';
import {
  IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { ServiceStatus } from '@contexts/marketplace/service-catalog/domain/value-objects/service-enums.vo';
import { PostVisibility } from '@contexts/community/social/domain/value-objects/social-enums.vo';

export class AdminCatalogQueryDto {
  @ApiProperty({ required: false, default: 1 })
  @Type(() => Number) @IsInt() @Min(1) @IsOptional()
  page = 1;

  @ApiProperty({ required: false, default: 20 })
  @Type(() => Number) @IsInt() @Min(1) @Max(100) @IsOptional()
  limit = 20;

  @ApiProperty({ required: false, enum: ['visible', 'hidden', 'removed'] })
  @IsIn(['visible', 'hidden', 'removed'])
  @IsOptional()
  moderationStatus?: string;

  @ApiProperty({ required: false })
  @IsString() @MaxLength(120) @IsOptional()
  search?: string;
}

export class AdminServiceCatalogQueryDto extends AdminCatalogQueryDto {
  @ApiProperty({ required: false, enum: ServiceStatus })
  @IsEnum(ServiceStatus) @IsOptional()
  status?: ServiceStatus;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  categoryId?: string;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  providerId?: string;
}

export class AdminPostCatalogQueryDto extends AdminCatalogQueryDto {
  @ApiProperty({ required: false, enum: PostVisibility })
  @IsEnum(PostVisibility) @IsOptional()
  visibility?: PostVisibility;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  userId?: string;
}

export class AdminCommentCatalogQueryDto extends AdminCatalogQueryDto {
  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  postId?: string;

  @ApiProperty({ required: false })
  @IsUUID() @IsOptional()
  userId?: string;
}

export class ModerateContentDto {
  @ApiProperty({ enum: ['hide', 'restore', 'remove', 'archive'] })
  @IsIn(['hide', 'restore', 'remove', 'archive'])
  action: 'hide' | 'restore' | 'remove' | 'archive';

  @ApiProperty({ example: 'Policy-violating content' })
  @IsString() @MinLength(1) @MaxLength(1000)
  reason: string;

  @ApiProperty({ description: 'Optimistic-concurrency version observed by the moderator' })
  @IsInt() @Min(1)
  expectedVersion: number;
}
