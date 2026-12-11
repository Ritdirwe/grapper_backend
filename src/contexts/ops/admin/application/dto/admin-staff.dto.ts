import { Type } from 'class-transformer';
import {
  ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID,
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

export class AdminCreateStaffDto {
  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  fullName: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  phoneNumber?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsIn(STAFF_ROLES, { each: true })
  roles: string[];

  @IsOptional()
  @IsBoolean()
  mfaRequired?: boolean;

  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;
}

export class AdminUpdateStaffDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  fullName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  phoneNumber?: string;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(STAFF_ROLES, { each: true })
  roles?: string[];

  @IsOptional()
  @IsBoolean()
  mfaRequired?: boolean;

  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;
}

export class AdminStaffStatusDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;
}

export class AdminGlobalMfaPolicyDto {
  @IsBoolean()
  required: boolean;

  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason: string;
}
