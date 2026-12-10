import {
  ArrayMaxSize, ArrayUnique, IsArray, IsIn, IsInt, IsString, MaxLength, Min, MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class AdminStaffChangeRequestDto {
  @ApiProperty({ enum: ['staff.roles.set', 'staff.permissions.set'] })
  @IsIn(['staff.roles.set', 'staff.permissions.set'])
  kind: 'staff.roles.set' | 'staff.permissions.set';

  @ApiProperty({ description: 'User UUID for roles; fixed staff role key for permissions' })
  @IsString() @MinLength(1) @MaxLength(100)
  targetId: string;

  @ApiProperty({ minimum: 0 })
  @IsInt() @Min(0)
  expectedRevision: number;

  @ApiProperty()
  @IsString() @MinLength(1) @MaxLength(1000)
  reason: string;

  @ApiProperty({ type: [String] })
  @IsArray() @ArrayUnique() @ArrayMaxSize(100) @IsString({ each: true })
  values: string[];
}

export class AdminStaffChangeApprovalDto {
  @ApiProperty({ minimum: 1 })
  @IsInt() @Min(1)
  expectedVersion: number;
}

export class AdminStaffChangeRejectionDto extends AdminStaffChangeApprovalDto {
  @ApiProperty()
  @IsString() @MinLength(1) @MaxLength(1000)
  reason: string;
}
