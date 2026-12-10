import {
  ConflictException, Inject, Injectable, NotFoundException, Optional,
  ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Service } from '@contexts/marketplace/service-catalog/domain/entities/service.entity';
import { ServiceStatus } from '@contexts/marketplace/service-catalog/domain/value-objects/service-enums.vo';
import { Post } from '@contexts/community/social/domain/entities/post.entity';
import { Comment } from '@contexts/community/social/domain/entities/comment.entity';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import {
  AdminCommentCatalogQueryDto,
  AdminPostCatalogQueryDto,
  AdminServiceCatalogQueryDto,
  ModerateContentDto,
} from '../dto/admin-catalog.dto';

export type CatalogKind = 'service' | 'post' | 'comment';

function pageParams(page?: number, limit?: number) {
  const safePage = Math.max(1, Math.trunc(page ?? 1) || 1);
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit ?? 20) || 20));
  return { page: safePage, limit: safeLimit, offset: (safePage - 1) * safeLimit };
}

function pageOf<T>(data: T[], page: number, limit: number, total: number) {
  return { data, meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Global administrative catalogue/content reads and moderation transitions.
 * Moderation state (`moderationStatus`) is separate from lifecycle/visibility
 * fields; removed rows remain as auditable tombstones and archived services
 * keep their rows (and booking references) intact.
 */
@Injectable()
export class AdminCatalogReadService {
  constructor(
    @InjectRepository(Service)
    private readonly serviceRepository: Repository<Service>,
    @InjectRepository(Post)
    private readonly postRepository: Repository<Post>,
    @InjectRepository(Comment)
    private readonly commentRepository: Repository<Comment>,
    private readonly source: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  private requireAudit() {
    if (!this.audit) {
      throw new ServiceUnavailableException('Audited catalogue operations are unavailable');
    }
    return this.audit;
  }

  private canSeeEmails(viewerPermissions: string[]): boolean {
    return viewerPermissions.includes('ops.user-management.read');
  }

  // --- Services ---------------------------------------------------------------

  async listServices(query: AdminServiceCatalogQueryDto) {
    const { page, limit, offset } = pageParams(query.page, query.limit);
    const qb = this.serviceRepository.createQueryBuilder('service')
      .leftJoin('categories', 'category', 'category.id = service.category_id')
      .leftJoin('users', 'provider', 'provider.id = service.provider_id')
      .leftJoin('profiles', 'providerProfile', 'providerProfile.user_id = service.provider_id')
      .select([
        'service.id AS "id"',
        'service.title AS "title"',
        'service.slug AS "slug"',
        'service.status AS "status"',
        'service.price AS "price"',
        'service.currency AS "currency"',
        'service."average_rating" AS "averageRating"',
        'service."total_reviews" AS "totalReviews"',
        'service."total_orders" AS "totalOrders"',
        'service."view_count" AS "viewCount"',
        'service."is_featured" AS "isFeatured"',
        'service."provider_id" AS "providerId"',
        'service."category_id" AS "categoryId"',
        'service."created_at" AS "createdAt"',
        'service."updated_at" AS "updatedAt"',
        'service."moderation_status" AS "moderationStatus"',
        'service."moderated_at" AS "moderatedAt"',
        'service."moderated_by" AS "moderatedBy"',
        'service."moderation_reason" AS "moderationReason"',
        'service.version AS "version"',
        'category.name AS "categoryName"',
        'COALESCE(providerProfile.display_name, providerProfile.full_name) AS "providerName"',
      ]);

    if (query.status) qb.andWhere('service.status = :status', { status: query.status });
    if (query.moderationStatus) qb.andWhere('service.moderation_status = :mod', { mod: query.moderationStatus });
    if (query.categoryId) qb.andWhere('service.category_id = :categoryId', { categoryId: query.categoryId });
    if (query.providerId) qb.andWhere('service.provider_id = :providerId', { providerId: query.providerId });
    if (query.search?.trim()) {
      qb.andWhere("(service.title ILIKE :search ESCAPE '\\' OR service.description ILIKE :search ESCAPE '\\')", {
        search: `%${escapeLike(query.search.trim())}%`,
      });
    }

    qb.orderBy('service.createdAt', 'DESC').addOrderBy('service.id', 'DESC')
      .skip(offset).take(limit);
    const total = await qb.getCount();
    const rows = await qb.getRawMany();
    return pageOf(rows.map((row: any) => ({
      id: row.id, title: row.title, slug: row.slug, status: row.status,
      price: row.price !== null && row.price !== undefined ? String(row.price) : undefined,
      currency: row.currency,
      averageRating: row.averageRating !== null && row.averageRating !== undefined ? Number(row.averageRating) : undefined,
      totalReviews: row.totalReviews, totalOrders: row.totalOrders, viewCount: row.viewCount,
      isFeatured: row.isFeatured, providerId: row.providerId, categoryId: row.categoryId,
      categoryName: row.categoryName ?? undefined,
      providerName: row.providerName ?? undefined,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
      moderationStatus: row.moderationStatus, moderatedAt: row.moderatedAt ?? undefined,
      moderatedBy: row.moderatedBy ?? undefined, moderationReason: row.moderationReason ?? undefined,
      version: row.version ?? 1,
    })), page, limit, total);
  }

  async getServiceDetail(serviceId: string, viewerPermissions: string[] = []) {
    const rows = await this.source.query(
      `SELECT s.id, s.title, s.slug, s.description, s.status, s.price, s.currency,
              s.average_rating, s.total_reviews, s.total_orders, s.view_count, s.is_featured,
              s.provider_id, s.category_id, s.created_at, s.updated_at,
              s.moderation_status, s.moderated_at, s.moderated_by, s.moderation_reason, s.version,
              c.name AS category_name,
              COALESCE(pp.display_name, pp.full_name) AS provider_name,
              pu.email AS provider_email,
              (SELECT count(*)::int FROM bookings b WHERE b.service_id = s.id) AS booking_count
       FROM services s
       LEFT JOIN categories c ON c.id = s.category_id
       LEFT JOIN users pu ON pu.id = s.provider_id
       LEFT JOIN profiles pp ON pp.user_id = s.provider_id
       WHERE s.id = $1
       LIMIT 1`,
      [serviceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('Service not found');
    return {
      id: row.id,
      title: row.title,
      slug: row.slug,
      description: row.description,
      status: row.status,
      price: row.price !== null && row.price !== undefined ? String(row.price) : undefined,
      currency: row.currency,
      averageRating: row.average_rating !== null && row.average_rating !== undefined ? Number(row.average_rating) : undefined,
      totalReviews: row.total_reviews,
      totalOrders: row.total_orders,
      viewCount: row.view_count,
      isFeatured: row.is_featured,
      providerId: row.provider_id,
      categoryId: row.category_id,
      categoryName: row.category_name ?? undefined,
      providerName: row.provider_name ?? undefined,
      providerEmail: this.canSeeEmails(viewerPermissions) ? row.provider_email : null,
      bookingCount: row.booking_count,
      moderationStatus: row.moderation_status,
      moderatedAt: row.moderated_at ?? undefined,
      moderatedBy: row.moderated_by ?? undefined,
      moderationReason: row.moderation_reason ?? undefined,
      version: row.version ?? 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // --- Posts --------------------------------------------------------------------

  async listPosts(query: AdminPostCatalogQueryDto, viewerPermissions: string[] = []) {
    const { page, limit, offset } = pageParams(query.page, query.limit);
    const qb = this.postRepository.createQueryBuilder('post')
      .leftJoin('users', 'author', 'author.id = post.user_id')
      .leftJoin('profiles', 'authorProfile', 'authorProfile.user_id = post.user_id')
      .select([
        'post.id AS "id"',
        'post."user_id" AS "userId"',
        'post.content AS "content"',
        'post.visibility AS "visibility"',
        'post."likes_count" AS "likesCount"',
        'post."comments_count" AS "commentsCount"',
        'post."shares_count" AS "sharesCount"',
        'post."created_at" AS "createdAt"',
        'post."updated_at" AS "updatedAt"',
        'post."moderation_status" AS "moderationStatus"',
        'post."moderated_at" AS "moderatedAt"',
        'post."moderated_by" AS "moderatedBy"',
        'post."moderation_reason" AS "moderationReason"',
        'post.version AS "version"',
        'COALESCE(authorProfile.display_name, authorProfile.full_name) AS "authorName"',
        'author.email AS "authorEmail"',
      ]);

    if (query.visibility) qb.andWhere('post."visibility" = :visibility', { visibility: query.visibility });
    if (query.moderationStatus) qb.andWhere('post."moderation_status" = :mod', { mod: query.moderationStatus });
    if (query.userId) qb.andWhere('post."user_id" = :userId', { userId: query.userId });
    if (query.search?.trim()) {
      qb.andWhere("post.content ILIKE :search ESCAPE '\\'", { search: `%${escapeLike(query.search.trim())}%` });
    }

    qb.orderBy('post."created_at"', 'DESC').addOrderBy('post.id', 'DESC').skip(offset).take(limit);
    const total = await qb.getCount();
    const rows = await qb.getRawMany();
    const canSee = this.canSeeEmails(viewerPermissions);
    return pageOf(rows.map((row: any) => ({
      id: row.id, userId: row.userId, content: row.content, visibility: row.visibility,
      likesCount: row.likesCount, commentsCount: row.commentsCount, sharesCount: row.sharesCount,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
      moderationStatus: row.moderationStatus, moderatedAt: row.moderatedAt ?? undefined,
      moderatedBy: row.moderatedBy ?? undefined, moderationReason: row.moderationReason ?? undefined,
      version: row.version ?? 1,
      authorName: row.authorName ?? undefined,
      authorEmail: canSee ? (row.authorEmail ?? null) : null,
    })), page, limit, total);
  }

  async getPostDetail(postId: string, viewerPermissions: string[] = []) {
    const rows = await this.source.query(
      `SELECT p.id, p.user_id, p.content, p.media_urls, p.visibility,
              p.likes_count, p.comments_count, p.shares_count, p.created_at, p.updated_at,
              p.moderation_status, p.moderated_at, p.moderated_by, p.moderation_reason, p.version,
              COALESCE(pp.display_name, pp.full_name) AS author_name,
              u.email AS author_email,
              (SELECT count(*)::int FROM comments c WHERE c.post_id = p.id AND c.moderation_status = 'visible') AS visible_comments_count
       FROM posts p
       LEFT JOIN users u ON u.id = p.user_id
       LEFT JOIN profiles pp ON pp.user_id = p.user_id
       WHERE p.id = $1
       LIMIT 1`,
      [postId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('Post not found');
    return {
      id: row.id,
      userId: row.user_id,
      content: row.content,
      mediaUrls: row.media_urls ?? undefined,
      visibility: row.visibility,
      likesCount: row.likes_count,
      commentsCount: row.comments_count,
      sharesCount: row.shares_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      moderationStatus: row.moderation_status,
      moderatedAt: row.moderated_at ?? undefined,
      moderatedBy: row.moderated_by ?? undefined,
      moderationReason: row.moderation_reason ?? undefined,
      version: row.version ?? 1,
      authorName: row.author_name ?? undefined,
      authorEmail: this.canSeeEmails(viewerPermissions) ? row.author_email : null,
      visibleCommentsCount: row.visible_comments_count,
    };
  }

  // --- Comments -------------------------------------------------------------------

  async listComments(query: AdminCommentCatalogQueryDto, viewerPermissions: string[] = []) {
    const { page, limit, offset } = pageParams(query.page, query.limit);
    const qb = this.commentRepository.createQueryBuilder('comment')
      .leftJoin('users', 'author', 'author.id = comment.user_id')
      .leftJoin('profiles', 'authorProfile', 'authorProfile.user_id = comment.user_id')
      .select([
        'comment.id AS "id"',
        'comment."post_id" AS "postId"',
        'comment."user_id" AS "userId"',
        'comment.content AS "content"',
        'comment."parent_comment_id" AS "parentCommentId"',
        'comment."likes_count" AS "likesCount"',
        'comment."created_at" AS "createdAt"',
        'comment."updated_at" AS "updatedAt"',
        'comment."moderation_status" AS "moderationStatus"',
        'comment."moderated_at" AS "moderatedAt"',
        'comment."moderated_by" AS "moderatedBy"',
        'comment."moderation_reason" AS "moderationReason"',
        'comment.version AS "version"',
        'COALESCE(authorProfile.display_name, authorProfile.full_name) AS "authorName"',
        'author.email AS "authorEmail"',
      ]);

    if (query.postId) qb.andWhere('comment."post_id" = :postId', { postId: query.postId });
    if (query.userId) qb.andWhere('comment."user_id" = :userId', { userId: query.userId });
    if (query.moderationStatus) qb.andWhere('comment."moderation_status" = :mod', { mod: query.moderationStatus });
    if (query.search?.trim()) {
      qb.andWhere("comment.content ILIKE :search ESCAPE '\\'", { search: `%${escapeLike(query.search.trim())}%` });
    }

    qb.orderBy('comment."created_at"', 'DESC').addOrderBy('comment.id', 'DESC').skip(offset).take(limit);
    const total = await qb.getCount();
    const rows = await qb.getRawMany();
    const canSee = this.canSeeEmails(viewerPermissions);
    return pageOf(rows.map((row: any) => ({
      id: row.id, postId: row.postId, userId: row.userId, content: row.content,
      parentCommentId: row.parentCommentId ?? undefined, likesCount: row.likesCount,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
      moderationStatus: row.moderationStatus, moderatedAt: row.moderatedAt ?? undefined,
      moderatedBy: row.moderatedBy ?? undefined, moderationReason: row.moderationReason ?? undefined,
      version: row.version ?? 1,
      authorName: row.authorName ?? undefined,
      authorEmail: canSee ? (row.authorEmail ?? null) : null,
    })), page, limit, total);
  }

  async getCommentDetail(commentId: string, viewerPermissions: string[] = []) {
    const rows = await this.source.query(
      `SELECT c.id, c.post_id, c.user_id, c.content, c.parent_comment_id, c.likes_count,
              c.created_at, c.updated_at, c.moderation_status, c.moderated_at,
              c.moderated_by, c.moderation_reason, c.version,
              COALESCE(pp.display_name, pp.full_name) AS author_name,
              u.email AS author_email
       FROM comments c
       LEFT JOIN users u ON u.id = c.user_id
       LEFT JOIN profiles pp ON pp.user_id = c.user_id
       WHERE c.id = $1
       LIMIT 1`,
      [commentId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('Comment not found');
    return {
      id: row.id,
      postId: row.post_id,
      userId: row.user_id,
      content: row.content,
      parentCommentId: row.parent_comment_id ?? undefined,
      likesCount: row.likes_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      moderationStatus: row.moderation_status,
      moderatedAt: row.moderated_at ?? undefined,
      moderatedBy: row.moderated_by ?? undefined,
      moderationReason: row.moderation_reason ?? undefined,
      version: row.version ?? 1,
      authorName: row.author_name ?? undefined,
      authorEmail: this.canSeeEmails(viewerPermissions) ? row.author_email : null,
    };
  }

  // --- Moderation transitions -------------------------------------------------------

  private repositoryFor(kind: CatalogKind, manager: EntityManager) {
    if (kind === 'service') return manager.getRepository(Service);
    if (kind === 'post') return manager.getRepository(Post);
    return manager.getRepository(Comment);
  }

  private async recountVisibleComments(manager: EntityManager, postId: string) {
    const [{ count }] = await manager.query(
      `SELECT count(*)::int AS count FROM comments
       WHERE post_id::text = $1::text AND moderation_status = 'visible'`,
      [postId],
    );
    await manager.query('UPDATE posts SET comments_count = $1 WHERE id = $2::uuid', [count, postId]);
  }

  /**
   * Reasoned hide/restore/remove (all kinds) and archive (services only),
   * version-checked and audited in one transaction. Removed is terminal.
   */
  async moderate(
    kind: CatalogKind,
    id: string,
    dto: ModerateContentDto,
    actor: { userId: string; requestId?: string; permissions?: string[] },
  ) {
    const audit = this.requireAudit();
    if (dto.action === 'archive' && kind !== 'service') {
      throw new UnprocessableEntityException('Archive applies to services only');
    }
    await this.source.transaction(async (manager) => {
      const repository = this.repositoryFor(kind, manager) as Repository<any>;
      const entity = await repository.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!entity) {
        throw new NotFoundException(`${kind} not found`);
      }
      if ((entity.version ?? 1) !== dto.expectedVersion) {
        throw new ConflictException(`${kind} changed since it was loaded; reload before retrying`);
      }

      const beforeModeration = entity.moderationStatus ?? 'visible';
      const beforeStatus = kind === 'service' ? entity.status : undefined;

      if (dto.action === 'archive') {
        if (beforeModeration === 'removed') {
          throw new ConflictException('Removed content is terminal and cannot be archived');
        }
        if (entity.status === ServiceStatus.ARCHIVED) {
          throw new ConflictException('Service is already archived');
        }
        entity.status = ServiceStatus.ARCHIVED;
      } else if (dto.action === 'hide') {
        if (beforeModeration !== 'visible') {
          throw new ConflictException(`Cannot hide a ${beforeModeration} ${kind}`);
        }
        entity.moderationStatus = 'hidden';
      } else if (dto.action === 'restore') {
        let restored = false;
        if (beforeModeration === 'hidden') {
          entity.moderationStatus = 'visible';
          restored = true;
        }
        if (kind === 'service' && entity.status === ServiceStatus.ARCHIVED) {
          entity.status = ServiceStatus.PAUSED;
          restored = true;
        }
        if (!restored) {
          throw new ConflictException(
            beforeModeration === 'removed'
              ? 'Removed content is terminal and cannot be restored'
              : `${kind} is already visible and active`,
          );
        }
      } else if (dto.action === 'remove') {
        if (beforeModeration === 'removed') {
          throw new ConflictException(`${kind} is already removed`);
        }
        entity.moderationStatus = 'removed';
      }

      entity.version = (entity.version ?? 1) + 1;
      if (dto.action === 'restore') {
        entity.moderatedAt = null;
        entity.moderatedBy = null;
        entity.moderationReason = null;
      } else {
        entity.moderatedAt = new Date();
        entity.moderatedBy = actor.userId;
        entity.moderationReason = dto.reason;
      }
      await repository.save(entity);

      if (kind === 'comment') {
        await this.recountVisibleComments(manager, entity.postId);
      }

      await audit.write(manager, {
        eventKey: `content-moderate:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.CONTENT_MODERATED,
        targetType: kind,
        targetId: id,
        requestId: actor.requestId,
        metadata: {
          action: dto.action,
          reason: dto.reason,
          before: { moderationStatus: beforeModeration, status: beforeStatus ?? null },
          after: { moderationStatus: entity.moderationStatus, status: kind === 'service' ? entity.status : null },
          version: entity.version,
        },
      });

    });

    if (kind === 'service') return this.getServiceDetail(id, actor.permissions ?? []);
    if (kind === 'post') return this.getPostDetail(id, actor.permissions ?? []);
    return this.getCommentDetail(id, actor.permissions ?? []);
  }

  /** Legacy destructive-endpoint adaptation: tombstone instead of physical delete. */
  async tombstoneLegacy(kind: CatalogKind, id: string, actorId: string) {
    const entity = await this.repositoryFor(kind, this.source.manager).findOne({ where: { id } as any });
    if (!entity) throw new NotFoundException(`${kind} not found`);
    return this.moderate(kind, id, {
      action: 'remove', reason: 'Legacy content delete endpoint', expectedVersion: (entity as any).version ?? 1,
    }, { userId: actorId });
  }

  /** Legacy service delete adaptation: archive instead of physical delete. */
  async archiveLegacy(serviceId: string, actorId: string) {
    const entity = await this.serviceRepository.findOne({ where: { id: serviceId } });
    if (!entity) throw new NotFoundException('Service not found');
    return this.moderate('service', serviceId, {
      action: 'archive', reason: 'Legacy service delete endpoint', expectedVersion: entity.version ?? 1,
    }, { userId: actorId });
  }
}

