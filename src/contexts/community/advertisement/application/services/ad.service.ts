import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual, MoreThanOrEqual, IsNull, Or } from 'typeorm';
import { Advertisement } from '../../domain/entities/advertisement.entity';
import { AdImpression } from '../../domain/entities/ad-impression.entity';
import { AdClick } from '../../domain/entities/ad-click.entity';
import {
  CreateAdDto,
  UpdateAdDto,
  AdResponseDto,
  AdTrackDto,
} from '../dto/ad.dto';
import { AdStatus, AdType } from '../../domain/value-objects/ad-enums.vo';
import { AdminSettingsService } from '@contexts/ops/admin/application/services/admin-settings.service';
import { CURRENCY_EXPONENTS } from '@contexts/billing/payment/domain/services/money.service';

@Injectable()
export class AdService {
  constructor(
    @InjectRepository(Advertisement)
    private adRepository: Repository<Advertisement>,
    @InjectRepository(AdImpression)
    private impressionRepository: Repository<AdImpression>,
    @InjectRepository(AdClick)
    private clickRepository: Repository<AdClick>,
    @Optional()
    private readonly settings?: AdminSettingsService,
  ) {}

  async create(userId: string, dto: CreateAdDto): Promise<AdResponseDto> {
    const currency = dto.currency
      ? dto.currency.toUpperCase()
      : await this.settings?.getDefaultCurrency() ?? 'NGN';
    if (!Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, currency)) {
      throw new UnprocessableEntityException(`Unsupported ad currency: ${currency}`);
    }
    const ad = this.adRepository.create({
      userId,
      title: dto.title,
      content: dto.content,
      mediaUrls: dto.mediaUrls,
      ctaUrl: dto.ctaUrl,
      adType: dto.adType,
      budget: dto.budget,
      remainingBudget: dto.budget,
      currency,
      version: 1,
      costPerClick: dto.costPerClick || 0.1, // Default costs
      costPerImpression: dto.costPerImpression || 0.005,
      targetingRules: dto.targetingRules,
      startDate: new Date(dto.startDate),
      endDate: dto.endDate ? new Date(dto.endDate) : null,
      status: AdStatus.DRAFT,
    });

    await this.adRepository.save(ad);
    return this.mapToResponseDto(ad);
  }

  async findAll(userId: string): Promise<AdResponseDto[]> {
    const ads = await this.adRepository.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    return ads.map(ad => this.mapToResponseDto(ad));
  }

  async findById(id: string, userId: string): Promise<AdResponseDto> {
    const ad = await this.adRepository.findOne({ where: { id } });

    if (!ad) {
      throw new NotFoundException('Advertisement not found');
    }

    if (ad.userId !== userId) {
      throw new ForbiddenException('You can only view your own advertisements');
    }

    return this.mapToResponseDto(ad);
  }

  async update(id: string, userId: string, dto: UpdateAdDto): Promise<AdResponseDto> {
    const ad = await this.adRepository.findOne({ where: { id } });

    if (!ad) {
      throw new NotFoundException('Advertisement not found');
    }

    if (ad.userId !== userId) {
      throw new ForbiddenException('You can only edit your own advertisements');
    }

    if (dto.status !== undefined && dto.status !== ad.status) {
      throw new ForbiddenException('Advertisement activation is controlled by verified billing and moderation');
    }
    if (dto.budget !== undefined) {
      throw new ForbiddenException('Advertisement budget is controlled by verified billing');
    }

    const creativeChanged =
      (dto.title !== undefined && dto.title !== ad.title) ||
      (dto.content !== undefined && dto.content !== ad.content) ||
      (dto.ctaUrl !== undefined && dto.ctaUrl !== ad.ctaUrl) ||
      (dto.mediaUrls !== undefined && JSON.stringify(dto.mediaUrls) !== JSON.stringify(ad.mediaUrls ?? []));

    if (dto.title !== undefined) ad.title = dto.title;
    if (dto.content !== undefined) ad.content = dto.content;
    if (dto.mediaUrls !== undefined) ad.mediaUrls = dto.mediaUrls;
    if (dto.ctaUrl !== undefined) ad.ctaUrl = dto.ctaUrl;
    if (dto.targetingRules !== undefined) ad.targetingRules = dto.targetingRules;

    if (creativeChanged) {
      if (ad.status === AdStatus.ACTIVE || ad.status === AdStatus.PAUSED) {
        // Edited approved creative requires re-review; delivery stops until then.
        ad.status = AdStatus.PENDING_REVIEW;
        ad.submittedAt = new Date();
      } else if (ad.status === AdStatus.REJECTED) {
        // Rejected creative must be revised and resubmitted.
        ad.status = AdStatus.DRAFT;
      }
    }
    ad.version = (ad.version ?? 1) + 1;

    await this.adRepository.save(ad);
    return this.mapToResponseDto(ad);
  }

  /**
   * Owner submits a draft (or rejected ad) for staff review. When the
   * ads.review_required operational setting is off, submission activates
   * directly under that policy instead of waiting for review.
   */
  async submitForReview(id: string, userId: string): Promise<AdResponseDto> {
    const ad = await this.adRepository.findOne({ where: { id } });
    if (!ad) {
      throw new NotFoundException('Advertisement not found');
    }
    if (ad.userId !== userId) {
      throw new ForbiddenException('You can only submit your own advertisements');
    }
    if (ad.status !== AdStatus.DRAFT && ad.status !== AdStatus.REJECTED) {
      throw new UnprocessableEntityException(`Cannot submit an advertisement in status ${ad.status} for review`);
    }
    const reviewRequired = await this.settings?.isAdReviewRequired() ?? true;
    ad.submittedAt = new Date();
    ad.version = (ad.version ?? 1) + 1;
    if (reviewRequired) {
      ad.status = AdStatus.PENDING_REVIEW;
    } else {
      ad.status = AdStatus.ACTIVE;
      ad.reviewedAt = new Date();
      ad.reviewedBy = undefined;
    }
    await this.adRepository.save(ad);
    return this.mapToResponseDto(ad);
  }

  async delete(id: string, userId: string): Promise<void> {
    const ad = await this.adRepository.findOne({ where: { id } });

    if (!ad) {
      throw new NotFoundException('Advertisement not found');
    }

    if (ad.userId !== userId) {
      throw new ForbiddenException('You can only delete your own advertisements');
    }

    await this.adRepository.remove(ad);
  }

  async getFeed(page = 1, limit = 20): Promise<{ data: AdResponseDto[]; meta: { page: number; limit: number; total: number; totalPages: number } }> {
    const skip = (page - 1) * limit;
    const now = new Date();

    const [ads, total] = await this.adRepository
      .createQueryBuilder('ad')
      .where('ad.status = :status', { status: AdStatus.ACTIVE })
      .andWhere('ad.remainingBudget > 0')
      .andWhere('ad.startDate <= :now', { now })
      .andWhere('(ad.endDate IS NULL OR ad.endDate >= :now)', { now })
      .orderBy('ad.createdAt', 'DESC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    const data = ads.map(ad => this.mapToResponseDto(ad));
    const totalPages = Math.ceil(total / limit);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async getRecommendedAds(userId: string, adType: AdType, limit = 5): Promise<AdResponseDto[]> {
    const now = new Date();

    // Very simple targeting for now: get active ads that still have budget
    const ads = await this.adRepository
      .createQueryBuilder('ad')
      .where('ad.status = :status', { status: AdStatus.ACTIVE })
      .andWhere('ad.remainingBudget > 0')
      .andWhere('ad.adType = :adType', { adType })
      .andWhere('ad.startDate <= :now', { now })
      .andWhere('(ad.endDate IS NULL OR ad.endDate >= :now)', { now })
      .orderBy('RANDOM()') // Shuffle for variety
      .take(limit)
      .getMany();

    return ads.map(ad => this.mapToResponseDto(ad));
  }

  async trackImpression(adId: string, viewerId: string | null, dto: AdTrackDto): Promise<void> {
    if (!viewerId && !dto.deviceKey) return;
    if (await this.isDuplicateEvent(this.impressionRepository, adId, viewerId, dto.deviceKey)) return;
    const ad = await this.adRepository.findOne({ where: { id: adId } });
    if (!ad || !ad.isActive()) return;
    const cost = Number(ad.costPerImpression);
    const affected = await this.deductBudgetAtomically(adId, cost, 'total_impressions');
    if (affected) {
      const impression = this.impressionRepository.create({
        adId,
        userId: viewerId,
        ipAddress: dto.ipAddress,
        userAgent: dto.userAgent,
        deviceKey: dto.deviceKey,
        cost,
      });

      await Promise.all([
        this.impressionRepository.save(impression),
      ]);
    }
  }

  async trackClick(adId: string, clickerId: string | null, dto: AdTrackDto): Promise<void> {
    if (!clickerId && !dto.deviceKey) return;
    if (await this.isDuplicateEvent(this.clickRepository, adId, clickerId, dto.deviceKey)) return;
    const ad = await this.adRepository.findOne({ where: { id: adId } });
    if (!ad || !ad.isActive()) return;
    const cost = Number(ad.costPerClick);
    const affected = await this.deductBudgetAtomically(adId, cost, 'total_clicks');
    if (affected) {
      const click = this.clickRepository.create({
        adId,
        userId: clickerId,
        ipAddress: dto.ipAddress,
        userAgent: dto.userAgent,
        deviceKey: dto.deviceKey,
        cost,
      });

      await Promise.all([
        this.clickRepository.save(click),
      ]);
    }
  }

  private async isDuplicateEvent(repository: Repository<AdImpression | AdClick>, adId: string, userId: string | null, deviceKey?: string): Promise<boolean> {
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const event = await repository.createQueryBuilder('event')
      .where('event.ad_id = :adId', { adId })
      .andWhere('event.created_at >= :since', { since })
      .andWhere(userId ? 'event.user_id = :userId' : 'event.device_key = :deviceKey', { userId, deviceKey })
      .getOne();
    return Boolean(event);
  }

  private async deductBudgetAtomically(
    adId: string,
    cost: number,
    counter: 'total_impressions' | 'total_clicks',
  ): Promise<boolean> {
    const result = await this.adRepository
      .createQueryBuilder()
      .update(Advertisement)
      .set({
        remainingBudget: () => `remaining_budget - ${Number(cost)}`,
        ...(counter === 'total_impressions'
          ? { totalImpressions: () => 'total_impressions + 1' }
          : { totalClicks: () => 'total_clicks + 1' }),
      })
      .where('id = :adId', { adId })
      .andWhere('status = :status', { status: AdStatus.ACTIVE })
      .andWhere('remaining_budget >= :cost', { cost })
      .execute();
    return Boolean(result.affected);
  }

  private mapToResponseDto(ad: Advertisement): AdResponseDto {
    return {
      id: ad.id,
      userId: ad.userId,
      title: ad.title,
      content: ad.content,
      mediaUrls: ad.mediaUrls,
      ctaUrl: ad.ctaUrl,
      adType: ad.adType,
      status: ad.status,
      budget: Number(ad.budget),
      remainingBudget: Number(ad.remainingBudget),
      currency: ad.currency || 'NGN',
      version: ad.version ?? 1,
      reviewReason: ad.reviewReason ?? undefined,
      reviewedBy: ad.reviewedBy ?? undefined,
      reviewedAt: ad.reviewedAt ?? undefined,
      submittedAt: ad.submittedAt ?? undefined,
      totalImpressions: ad.totalImpressions,
      totalClicks: ad.totalClicks,
      totalLikes: ad.totalLikes,
      startDate: ad.startDate,
      endDate: ad.endDate,
      targetingRules: ad.targetingRules,
      createdAt: ad.createdAt,
      updatedAt: ad.updatedAt,
    };
  }

  async likeAd(id: string, userId: string): Promise<void> {
    const ad = await this.adRepository.findOne({ where: { id } });
    if (!ad) {
      throw new NotFoundException('Advertisement not found');
    }
    ad.totalLikes++;
    await this.adRepository.save(ad);
  }

  async getComments(id: string): Promise<any[]> {
    return [];
  }

  async addComment(id: string, userId: string, content: string): Promise<any> {
    return { id: 'mock-id', content, userId, createdAt: new Date() };
  }
}
