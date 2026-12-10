import {
  ConflictException, Inject, Injectable, NotFoundException, Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AccountRiskFlag, AccountRiskFlagStatus } from '../../domain/entities/account-risk-flag.entity';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import {
  AdminFlaggedQueryDto,
  CreateAccountRiskFlagDto,
  ResolveAccountRiskFlagDto,
} from '../dto/admin-flagged.dto';

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Account risk flags: staff workflow signals, deliberately decoupled from
 * strike counts. Resolving a flag never changes strikes or eligibility;
 * strike changes happen only through the identity strike transitions.
 */
@Injectable()
export class AccountRiskFlagsService {
  constructor(
    @InjectRepository(AccountRiskFlag)
    private readonly flagRepository: Repository<AccountRiskFlag>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly source: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  private requireAudit() {
    if (!this.audit) {
      throw new ServiceUnavailableException('Audited risk flags are unavailable');
    }
    return this.audit;
  }

  private mapFlag(flag: AccountRiskFlag, subjectEmail: string | null | undefined) {
    return {
      id: flag.id,
      userId: flag.userId,
      subjectEmail: subjectEmail ?? null,
      flagType: flag.flagType,
      status: flag.status,
      reason: flag.reason,
      createdBy: flag.createdBy ?? undefined,
      resolvedBy: flag.resolvedBy ?? undefined,
      resolutionNotes: flag.resolutionNotes ?? undefined,
      resolvedAt: flag.resolvedAt ?? undefined,
      version: flag.version ?? 1,
      createdAt: flag.createdAt,
      updatedAt: flag.updatedAt,
    };
  }

  async createFlag(
    dto: CreateAccountRiskFlagDto,
    actor: { userId: string; requestId?: string },
  ) {
    const audit = this.requireAudit();
    return this.source.transaction(async (manager) => {
      const subject = await manager.getRepository(User).findOne({ where: { id: dto.userId } });
      if (!subject) throw new NotFoundException('Flagged user not found');

      const flag = manager.getRepository(AccountRiskFlag).create({
        userId: dto.userId,
        flagType: dto.flagType,
        status: AccountRiskFlagStatus.OPEN,
        reason: dto.reason,
        createdBy: actor.userId,
        version: 1,
      });
      await manager.getRepository(AccountRiskFlag).save(flag);

      await audit.write(manager, {
        eventKey: `account-flag-created:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.ACCOUNT_FLAG_CREATED,
        targetType: 'account_risk_flag',
        targetId: flag.id,
        requestId: actor.requestId,
        metadata: { subjectUserId: dto.userId, flagType: dto.flagType, version: flag.version },
      });

      return this.mapFlag(flag, subject.email);
    });
  }

  async listFlags(query: AdminFlaggedQueryDto, viewerPermissions: string[] = []) {
    const page = Math.max(1, Math.trunc(query.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 20) || 20));
    const canSeeEmail = viewerPermissions.includes('ops.user-management.read');

    const qb = this.flagRepository.createQueryBuilder('flag')
      .leftJoin('users', 'subject', 'subject.id = flag.user_id')
      .select([
        'flag.id AS "id"',
        'flag."user_id" AS "userId"',
        'flag."flag_type" AS "flagType"',
        'flag.status AS "status"',
        'flag.reason AS "reason"',
        'flag."created_by" AS "createdBy"',
        'flag."resolved_by" AS "resolvedBy"',
        'flag."resolution_notes" AS "resolutionNotes"',
        'flag."resolved_at" AS "resolvedAt"',
        'flag.version AS "version"',
        'flag."created_at" AS "createdAt"',
        'flag."updated_at" AS "updatedAt"',
        'subject.email AS "subjectEmail"',
      ]);

    if (query.status) qb.andWhere('flag.status = :status', { status: query.status });
    if (query.flagType) qb.andWhere('flag."flag_type" = :flagType', { flagType: query.flagType });
    if (query.userId) qb.andWhere('flag."user_id" = :userId', { userId: query.userId });
    if (query.search?.trim()) {
      qb.andWhere("subject.email ILIKE :search ESCAPE '\\'", {
        search: `%${escapeLike(query.search.trim())}%`,
      });
    }

    qb.orderBy('flag."created_at"', 'DESC').addOrderBy('flag.id', 'DESC')
      .skip((page - 1) * limit).take(limit);
    const total = await qb.getCount();
    const rows = await qb.getRawMany();

    return {
      flags: rows.map((row: any) => ({
        id: row.id,
        userId: row.userId,
        subjectEmail: canSeeEmail ? (row.subjectEmail ?? null) : null,
        flagType: row.flagType,
        status: row.status,
        reason: row.reason,
        createdBy: row.createdBy ?? undefined,
        resolvedBy: row.resolvedBy ?? undefined,
        resolutionNotes: row.resolutionNotes ?? undefined,
        resolvedAt: row.resolvedAt ?? undefined,
        version: row.version ?? 1,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
      total,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getFlagDetail(flagId: string, viewerPermissions: string[] = []) {
    const flag = await this.flagRepository.findOne({ where: { id: flagId } });
    if (!flag) throw new NotFoundException('Risk flag not found');
    const subject = viewerPermissions.includes('ops.user-management.read')
      ? await this.userRepository.findOne({ where: { id: flag.userId }, select: ['id', 'email'] })
      : null;
    return this.mapFlag(flag, subject?.email);
  }

  async resolveFlag(
    flagId: string,
    dto: ResolveAccountRiskFlagDto,
    actor: { userId: string; requestId?: string },
  ) {
    const audit = this.requireAudit();
    return this.source.transaction(async (manager) => {
      const flag = await manager.getRepository(AccountRiskFlag).findOne({
        where: { id: flagId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!flag) throw new NotFoundException('Risk flag not found');
      if ((flag.version ?? 1) !== dto.expectedVersion) {
        throw new ConflictException('Risk flag changed since it was loaded; reload before resolving');
      }
      if (flag.status !== AccountRiskFlagStatus.OPEN) {
        throw new ConflictException('Risk flag is already resolved');
      }

      flag.status = AccountRiskFlagStatus.RESOLVED;
      flag.resolvedBy = actor.userId;
      flag.resolvedAt = new Date();
      flag.resolutionNotes = dto.resolutionNotes;
      flag.version = (flag.version ?? 1) + 1;
      await manager.getRepository(AccountRiskFlag).save(flag);

      // Deliberately no strike/profile writes here: resolving a flag must
      // never reset or otherwise alter strikes implicitly.
      await audit.write(manager, {
        eventKey: `account-flag-resolved:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.ACCOUNT_FLAG_RESOLVED,
        targetType: 'account_risk_flag',
        targetId: flagId,
        requestId: actor.requestId,
        metadata: { subjectUserId: flag.userId, flagType: flag.flagType, version: flag.version },
      });

      const subject = await manager.getRepository(User).findOne({ where: { id: flag.userId } });
      return this.mapFlag(flag, subject?.email);
    });
  }
}
