import { Type } from 'class-transformer';
import { IsArray, IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class AdminWaitlistQueryDto {
  @ApiProperty({ required: false, enum: ['pending', 'promoted'], description: 'pending = not yet converted' })
  @IsIn(['pending', 'promoted'])
  @IsOptional()
  status?: string;

  @ApiProperty({ required: false, enum: ['user', 'provider'] })
  @IsIn(['user', 'provider'])
  @IsOptional()
  role?: string;

  @ApiProperty({ required: false, description: 'Email or name search (case-insensitive)' })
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

export class AdminCreateWaitlistEntryDto {
  @ApiProperty({ example: 'person@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ required: false })
  @IsString()
  @MaxLength(30)
  @IsOptional()
  phoneNumber?: string;

  @ApiProperty({ enum: ['user', 'provider'] })
  @IsIn(['user', 'provider'])
  role: string;

  @ApiProperty({ required: false })
  @IsString()
  @MaxLength(200)
  @IsOptional()
  fullName?: string;

  @ApiProperty({ required: false, description: 'Provider entries only' })
  @IsString()
  @MaxLength(200)
  @IsOptional()
  businessName?: string;

  @ApiProperty({ required: false, type: [String], description: 'Provider entries only' })
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  skills?: string[];

  @ApiProperty({ example: 'Met at campus outreach; wants early access', minLength: 3, maxLength: 1000 })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason: string;
}
