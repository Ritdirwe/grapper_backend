import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class AdminIncidentsQueryDto {
  @ApiProperty({ required: false, enum: ['open', 'acknowledged', 'resolved'] })
  @IsIn(['open', 'acknowledged', 'resolved'])
  @IsOptional()
  status?: string;

  @ApiProperty({ required: false, enum: ['warning', 'error', 'critical'] })
  @IsIn(['warning', 'error', 'critical'])
  @IsOptional()
  severity?: string;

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

export class TransitionIncidentDto {
  @ApiProperty({ enum: ['acknowledge', 'resolve'] })
  @IsIn(['acknowledge', 'resolve'])
  action: 'acknowledge' | 'resolve';

  @ApiProperty({ required: false, minLength: 3, maxLength: 1000, description: 'Required to resolve; optional when acknowledging' })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  @IsOptional()
  note?: string;
}
