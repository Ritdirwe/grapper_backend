import { IsObject, IsString, MaxLength, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * General-settings save: allowlisted keys only (enforced in the service),
 * each with its current version for optimistic concurrency.
 */
export class UpdateGeneralSettingsDto {
  @ApiProperty({ example: { 'ads.review_required': false }, description: 'Allowlisted key -> new value' })
  @IsObject()
  values: Record<string, unknown>;

  @ApiProperty({ example: { 'ads.review_required': 1 }, description: 'Allowlisted key -> expected current version (0 when unset)' })
  @IsObject()
  expectedVersions: Record<string, number>;

  @ApiProperty({ example: 'Switch ad review policy for launch', minLength: 3, maxLength: 1000 })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason: string;
}
