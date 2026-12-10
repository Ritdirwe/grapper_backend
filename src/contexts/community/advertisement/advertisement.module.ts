import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Advertisement } from './domain/entities/advertisement.entity';
import { AdImpression } from './domain/entities/ad-impression.entity';
import { AdClick } from './domain/entities/ad-click.entity';
import { AdService } from './application/services/ad.service';
import { AdminAdsService } from './application/services/admin-ads.service';
import { AdController } from './presentation/ad.controller';
import { AdPublicController } from './presentation/ad-public.controller';
import { AdminAdsController } from './presentation/admin-ads.controller';
import { AdminModule } from '@contexts/ops/admin/admin.module';
import { AuditModule } from '@infrastructure/audit/audit.module';
import { NotificationModule } from '@contexts/community/notification/notification.module';

@Module({
  imports: [TypeOrmModule.forFeature([Advertisement, AdImpression, AdClick]), AdminModule, AuditModule, NotificationModule],
  controllers: [AdController, AdPublicController, AdminAdsController],
  providers: [AdService, AdminAdsService],
  exports: [AdService],
})
export class AdvertisementModule {}
