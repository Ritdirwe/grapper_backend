import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ModerationReport } from './domain/entities/moderation-report.entity';
import { Review } from '@contexts/marketplace/reviews/domain/entities/review.entity';
import { SupportTicket } from './domain/entities/support-ticket.entity';
import { SupportTicketMessage } from './domain/entities/support-ticket-message.entity';
import { AdminPenaltySetting } from './domain/entities/admin-penalty-setting.entity';
import { AdminGeneralSetting } from './domain/entities/admin-general-setting.entity';
import { AdminSettingsService } from './application/services/admin-settings.service';
import { AdminSettingsController } from './presentation/admin-settings.controller';
import { AdminExportJob } from './domain/entities/admin-export-job.entity';
import { IncidentGroup } from './domain/entities/incident-group.entity';
import { IncidentOccurrence } from './domain/entities/incident-occurrence.entity';
import { AdminWorkloadService } from './application/services/admin-workload.service';
import { AdminExportService } from './application/services/admin-export.service';
import { AdminIncidentsService } from './application/services/admin-incidents.service';
import { AdminIntegrationsService } from './application/services/admin-integrations.service';
import { AdminDashboardController } from './presentation/admin-dashboard.controller';
import { AdminExportsController } from './presentation/admin-exports.controller';
import { AdminIncidentsController } from './presentation/admin-incidents.controller';
import { AdminIntegrationsController } from './presentation/admin-integrations.controller';
import { RedactedExceptionFilter } from '@common/filters/redacted-exception.filter';
import { APP_FILTER } from '@nestjs/core';
import { AdminService } from './application/services/admin.service';
import { SupportTicketService } from './application/services/support-ticket.service';
import { AdminPenaltySettingsService } from './application/services/admin-penalty-settings.service';
import { AdminController } from './presentation/admin.controller';
import { ModerationController } from './presentation/moderation.controller';
import { AdminOverviewController } from './presentation/admin-overview.controller';
import { AdminPermissionsController } from './presentation/admin-permissions.controller';
import { SupportTicketsController } from './presentation/support-tickets.controller';
import { AdminSupportTicketsController } from './presentation/admin-support-tickets.controller';
import { AdminPenaltySettingsController } from './presentation/admin-penalty-settings.controller';
import { ReportingModule } from '../reporting/reporting.module';
import { AdminMeController } from './presentation/admin-me.controller';
import { AdminStaffController } from './presentation/admin-staff.controller';
import { StaffManagementReadService } from './application/services/staff-management-read.service';
import { StaffLifecycleService } from './application/services/staff-lifecycle.service';
import { PasswordHasherService } from '@contexts/identity/domain/services/password-hasher.service';
import { AdminStaffChangeRequestsController } from './presentation/admin-staff-change-requests.controller';
import { AdminUserContextController } from './presentation/admin-user-context.controller';
import { AdminUserContextService } from './application/services/admin-user-context.service';
import { AdminCatalogController } from './presentation/admin-catalog.controller';
import { AdminContentController } from './presentation/admin-content.controller';
import { AdminCatalogReadService } from './application/services/admin-catalog-read.service';
import { AdminFlaggedController } from './presentation/admin-flagged.controller';
import { AccountRiskFlagsService } from './application/services/account-risk-flags.service';
import { AccountRiskFlag } from './domain/entities/account-risk-flag.entity';
import { Service } from '@contexts/marketplace/service-catalog/domain/entities/service.entity';
import { Post } from '@contexts/community/social/domain/entities/post.entity';
import { Comment } from '@contexts/community/social/domain/entities/comment.entity';
import { AuditModule } from '@infrastructure/audit/audit.module';
import { AdminBookingOperationsService } from '@contexts/marketplace/booking/application/services/admin-booking-operations.service';
import { Booking } from '@contexts/marketplace/booking/domain/entities/booking.entity';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { ReviewsModule } from '@contexts/marketplace/reviews/reviews.module';
import { NotificationModule } from '@contexts/community/notification/notification.module';
import { BOOKING_OPERATIONS_CONTRACT } from '@shared/contracts/booking-operations.contract';

@Module({
  imports: [AuditModule, NotificationModule, ReviewsModule, TypeOrmModule.forFeature([ModerationReport, Review, SupportTicket, SupportTicketMessage, AdminPenaltySetting, AdminGeneralSetting, AdminExportJob, IncidentGroup, IncidentOccurrence, Booking, User, Service, Post, Comment, AccountRiskFlag]), ReportingModule],
  controllers: [
    AdminMeController,
    AdminStaffController,
    AdminStaffChangeRequestsController,
    AdminUserContextController,
    AdminCatalogController,
    AdminContentController,
    AdminFlaggedController,
    AdminController,
    ModerationController,
    AdminOverviewController,
    AdminPermissionsController,
    SupportTicketsController,
    AdminSupportTicketsController,
    AdminPenaltySettingsController,
    AdminSettingsController,
    AdminDashboardController,
    AdminExportsController,
    AdminIncidentsController,
    AdminIntegrationsController,
  ],
  providers: [
    AdminService, SupportTicketService, AdminPenaltySettingsService, AdminSettingsService,
    AdminWorkloadService, AdminExportService, AdminIncidentsService, AdminIntegrationsService,
    { provide: APP_FILTER, useClass: RedactedExceptionFilter },
    StaffManagementReadService,
    StaffLifecycleService,
    PasswordHasherService,
    AdminUserContextService, AdminBookingOperationsService, AdminCatalogReadService, AccountRiskFlagsService,
    { provide: BOOKING_OPERATIONS_CONTRACT, useExisting: AdminBookingOperationsService },
  ],
  exports: [AdminService, SupportTicketService, AdminPenaltySettingsService, AdminSettingsService],
})
export class AdminModule {}
