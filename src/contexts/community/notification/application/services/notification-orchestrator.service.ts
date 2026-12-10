import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { UserPreferences } from '@contexts/identity/user-management/domain/entities/user-preferences.entity';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { NotificationCategory, NotificationEventDto } from '../dto/notification-event.dto';
import { NotificationService } from './notification.service';
import { EmailService } from '@infrastructure/email/email.service';

@Injectable()
export class NotificationOrchestratorService {
  private readonly logger = new Logger(NotificationOrchestratorService.name);

  constructor(
    private readonly notificationService: NotificationService,
    @InjectRepository(UserPreferences)
    private readonly preferencesRepository: Repository<UserPreferences>,
    @Optional() @InjectRepository(User)
    private readonly userRepository?: Repository<User>,
    @Optional()
    private readonly emailService?: EmailService,
  ) {}

  async notifyUser(userId: string, event: NotificationEventDto): Promise<void> {
    const preferences = await this.getOrCreatePreferences(userId);
    const categoryAllowed = this.categoryAllowed(preferences, event.category);
    const pushAllowed = Boolean(preferences.pushNotifications) && categoryAllowed;
    const emailAllowed = Boolean(preferences.emailNotifications) && categoryAllowed;

    if (!pushAllowed && !emailAllowed) {
      return;
    }

    const actionUrl = event.deepLink || event.data?.actionUrl;

    if (pushAllowed) {
      await this.notificationService.createAndDispatch(userId, event.type || event.category, event.title, event.body, {
        entityType: event.data?.entityType,
        entityId: event.data?.entityId,
        actionUrl,
        actorId: event.data?.actorId,
      });
    }

    if (emailAllowed && this.emailService) {
      try {
        const recipient = await this.userRepository?.findOne({ where: { id: userId } });
        const to = recipient?.email;
        if (to) {
          await this.emailService.sendNotificationEmail({
            to,
            category: event.category,
            title: event.title,
            body: event.body,
            actionUrl,
          });
        }
      } catch (error) {
        // Email failures must never break the business transaction that triggered the notification.
        this.logger.warn(
          `Notification email failed for user ${userId}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
  }

  async notifyBookingConfirmed(userId: string, title: string, body: string, data?: Record<string, any>): Promise<void> {
    return this.notifyUser(userId, { category: NotificationCategory.BOOKING, title, body, data });
  }

  async notifyPayment(userId: string, title: string, body: string, data?: Record<string, any>): Promise<void> {
    return this.notifyUser(userId, { category: NotificationCategory.PAYMENT, title, body, data });
  }

  async notifyMessage(userId: string, title: string, body: string, data?: Record<string, any>): Promise<void> {
    return this.notifyUser(userId, { category: NotificationCategory.MESSAGE, title, body, data });
  }

  async notifyReview(userId: string, title: string, body: string, data?: Record<string, any>): Promise<void> {
    return this.notifyUser(userId, { category: NotificationCategory.REVIEW, title, body, data });
  }

  async notifySystem(userId: string, title: string, body: string, data?: Record<string, any>): Promise<void> {
    return this.notifyUser(userId, { category: NotificationCategory.SYSTEM, title, body, data });
  }

  private categoryAllowed(preferences: UserPreferences, category: NotificationCategory): boolean {
    switch (category) {
      case NotificationCategory.BOOKING:
        return preferences.bookingReminders;
      case NotificationCategory.MESSAGE:
        return preferences.messageNotifications;
      case NotificationCategory.REVIEW:
        return preferences.reviewNotifications;
      case NotificationCategory.PAYMENT:
        return preferences.paymentNotifications;
      case NotificationCategory.SYSTEM:
      default:
        return true;
    }
  }

  private async getOrCreatePreferences(userId: string): Promise<UserPreferences> {
    let preferences = await this.preferencesRepository.findOne({ where: { userId } });

    if (!preferences) {
      preferences = this.preferencesRepository.create({ userId });
      await this.preferencesRepository.save(preferences);
    }

    return preferences;
  }
}
