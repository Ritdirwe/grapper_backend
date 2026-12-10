import { Type } from 'class-transformer';
import {
  ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID,
  Max, MaxLength, Min, MinLength,
} from 'class-validator';
import { STAFF_PERMISSIONS, STAFF_ROLES } from '@common/authz/staff-permissions.catalogue';

export class AdminStaffQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit = 20;
}

export class AdminStaffCommandDto {
  @IsString() @MinLength(1) @MaxLength(1000)
  reason: string;

  @IsInt() @Min(0)
  expectedRevision: number;

  @IsOptional() @IsUUID()
  operationId?: string;
}

export class AdminStaffRolesDto extends AdminStaffCommandDto {
  @IsArray() @ArrayUnique() @IsIn(STAFF_ROLES, { each: true })
  roles: string[];
}

export class AdminStaffPermissionsDto extends AdminStaffCommandDto {
  @IsArray() @ArrayUnique() @IsIn(STAFF_PERMISSIONS, { each: true })
  permissions: string[];
}

export class AdminStaffMfaRequirementDto extends AdminStaffCommandDto {
  @IsBoolean()
  required: boolean;
}
