import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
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
