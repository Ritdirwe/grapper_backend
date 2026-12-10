import { IsIn, IsObject, IsOptional } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CreateExportDto {
  @ApiProperty({ enum: ['transactions', 'audit_logs', 'support_tickets'] })
  @IsIn(['transactions', 'audit_logs', 'support_tickets'])
  entity: string;

  @ApiProperty({ required: false, description: 'Entity-specific filters (status, dates, actor, requestId, reference…)' })
  @IsObject()
  @IsOptional()
  filters?: Record<string, unknown>;
}
