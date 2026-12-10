import { ApiProperty } from '@nestjs/swagger';

export class PublicProviderProfileDto {
  @ApiProperty({ required: false })
  businessName?: string;

  @ApiProperty()
  rating: number;

  @ApiProperty()
  reviewCount: number;

  @ApiProperty({ isArray: true })
  skills: string[];
}

export class PublicProfileDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  displayName: string;

  @ApiProperty({ required: false })
  avatarUrl?: string;

  @ApiProperty({ required: false, type: PublicProviderProfileDto })
  provider?: PublicProviderProfileDto;
}
