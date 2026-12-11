import {
  Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException,
  Inject, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { User } from '../../../domain/entities/user.entity';
import { Profile } from '../../domain/entities/profile.entity';
import { ProviderProfile } from '../../domain/entities/provider-profile.entity';
import { PasswordHasherService } from '../../../domain/services/password-hasher.service';
import { StrikeChangeType, StrikeEvent } from '../../domain/entities/strike-event.entity';
import { VerificationRequest } from '../../domain/entities/verification-request.entity';
import { UserRole, UserStatus } from '../../../domain/value-objects/user-role.vo';
import { VerificationStatus } from '../../domain/value-objects/user-enums.vo';
import { NotificationOrchestratorService } from '@contexts/community/notification/application/services/notification-orchestrator.service';
import { NotificationCategory } from '@contexts/community/notification/application/dto/notification-event.dto';
import {
  AdminCreateUserDto,
  AdminDeleteUserDto,
  AdminUpdateUserDto,
  AdminUpdateProfileDto,
  AdminUserStatusTransitionDto,
  AdminUserStrikeTransitionDto,
  AdminUserVerificationTransitionDto,
  AdminAssignRoleDto,
  AdminSetPrimaryRoleDto,
  AdminUserListQueryDto,
  AdminUserResponseDto,
  AdminVerificationListQueryDto,
  AdminReviewVerificationDto,
  AdminAssignReviewerDto,
  AdminVerificationResponseDto,
  AdminUserRoleAssignmentResponseDto,
} from '../dto/admin-user.dto';
import { PaginatedResponseDto } from '@common/dto/pagination.dto';
import { PermissionsService } from '@common/authz/application/services/permissions.service';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

@Injectable()
export class AdminUserService {
  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(Profile)
    private profileRepository: Repository<Profile>,
    @InjectRepository(ProviderProfile)
    private providerProfileRepository: Repository<ProviderProfile>,
    @InjectRepository(VerificationRequest)
    private verificationRepository: Repository<VerificationRequest>,
    private readonly passwordHasher: PasswordHasherService,
    private readonly permissionsService: PermissionsService,
    private readonly source: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
    @Optional()
    private readonly notifier?: NotificationOrchestratorService,
  ) {}

  private async notifyVerificationDecision(
    userId: string,
    decision: VerificationStatus,
    reason?: string,
  ): Promise<void> {
    if (!this.notifier) return;
    try {
      const approved = decision === VerificationStatus.VERIFIED;
      await this.notifier.notifyUser(userId, {
        category: NotificationCategory.SYSTEM,
        title: approved ? 'Your identity verification was approved' : 'Your identity verification was rejected',
        body: approved
          ? 'Your verification was approved. You can now offer services as a verified provider.'
          : `Your verification was rejected.${reason?.trim() ? ` Reason: ${reason.trim()}` : ''} You may update your documents and resubmit.`,
        data: { entityType: 'verification', entityId: userId },
      } as any);
    } catch {
      // Notification failures never break the verification decision.
    }
  }

  async getUserRoleAssignments(userId: string): Promise<AdminUserRoleAssignmentResponseDto[]> {
    const assignments = await this.permissionsService.getUserRoleAssignments(userId);
    return assignments.map((assignment) => this.mapRoleAssignmentResponseDto(assignment));
  }

  async assignRole(
    userId: string,
    adminId: string,
    dto: AdminAssignRoleDto,
  ): Promise<AdminUserRoleAssignmentResponseDto[]> {
    const assignments = await this.permissionsService.assignRoleToUser(
      userId,
      dto.role,
      adminId,
    );
    return assignments.map((assignment) => this.mapRoleAssignmentResponseDto(assignment));
  }

  async removeRole(
    userId: string,
    role: UserRole,
  ): Promise<AdminUserRoleAssignmentResponseDto[]> {
    const assignments = await this.permissionsService.removeRoleFromUser(userId, role);
    return assignments.map((assignment) => this.mapRoleAssignmentResponseDto(assignment));
  }

  async setPrimaryRole(
    userId: string,
    dto: AdminSetPrimaryRoleDto,
  ): Promise<AdminUserRoleAssignmentResponseDto[]> {
    const assignments = await this.permissionsService.setPrimaryRoleForUser(userId, dto.role);
    return assignments.map((assignment) => this.mapRoleAssignmentResponseDto(assignment));
  }

  async getAllUsers(
    query: AdminUserListQueryDto,
  ): Promise<PaginatedResponseDto<AdminUserResponseDto>> {
    const { search, role, status, verificationStatus, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const queryBuilder = this.userRepository
      .createQueryBuilder('user')
      .leftJoin('profiles', 'profile', 'profile.user_id = user.id')
      .addSelect([
        'profile.id',
        'profile.full_name',
        'profile.display_name',
        'profile.university',
        'profile.verification_status',
        'profile.strike_count',
        'profile.is_featured',
      ]);

    // Apply filters. Search is case-insensitive across email/phone/name/
    // university, plus an exact ID match for UUID terms. Never joins or
    // selects credential/token relations into list responses.
    if (search) {
      const term = `%${escapeLike(search.trim())}%`;
      const params: Record<string, string> = { search: term };
      let condition =
        '(user.email ILIKE :search ESCAPE \'\\\' OR user.phone_number ILIKE :search ESCAPE \'\\\' ' +
        'OR profile.full_name ILIKE :search ESCAPE \'\\\' OR profile.display_name ILIKE :search ESCAPE \'\\\' ' +
        'OR profile.university ILIKE :search ESCAPE \'\\\')';
      if (UUID_PATTERN.test(search.trim())) {
        condition = `(${condition} OR user.id = :exactId)`;
        params.exactId = search.trim();
      }
      queryBuilder.andWhere(condition, params);
    }

    if (role) {
      queryBuilder.andWhere('user.role = :role', { role });
    }

    if (status) {
      queryBuilder.andWhere('user.status = :status', { status });
    } else {
      queryBuilder.andWhere('user.status != :deletedStatus', {
        deletedStatus: UserStatus.DELETED,
      });
    }

    if (verificationStatus) {
      queryBuilder.andWhere('profile.verification_status = :verificationStatus', {
        verificationStatus,
      });
    }

    // Get total count
    const total = await queryBuilder.getCount();

    // Get paginated results with a stable tie-breaker so equal timestamps
    // cannot shuffle rows between pages.
    const users = await queryBuilder
      .skip(skip)
      .take(limit)
      .orderBy('user.createdAt', 'DESC')
      .addOrderBy('user.id', 'DESC')
      .getMany();

    // Get profiles separately for users
    const userIds = users.map(u => u.id);
    const profiles = await this.profileRepository.find({
      where: userIds.map(id => ({ userId: id })),
    });

    const profileMap = new Map(profiles.map(p => [p.userId, p]));

    const data = users.map(user => this.mapToAdminResponseDto(user, profileMap.get(user.id)));

    return new PaginatedResponseDto(data, total, page, limit);
  }

  async getUserById(userId: string): Promise<AdminUserResponseDto> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const profile = await this.profileRepository.findOne({
      where: { userId },
    });

    return this.mapToAdminResponseDto(user, profile);
  }

  async updateUser(userId: string, dto: AdminUpdateUserDto): Promise<AdminUserResponseDto> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // DTO allowlist: phoneNumber only. Role/status changes go through their
    // dedicated audited transitions and can never ride along here.
    if (dto.phoneNumber !== undefined) {
      user.phoneNumber = dto.phoneNumber;
    }
    await this.userRepository.save(user);

    const profile = await this.profileRepository.findOne({
      where: { userId },
    });

    return this.mapToAdminResponseDto(user, profile);
  }

  async updateProfile(
    userId: string,
    dto: AdminUpdateProfileDto,
  ): Promise<AdminUserResponseDto> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    let profile = await this.profileRepository.findOne({
      where: { userId },
    });

    if (!profile) {
      profile = this.profileRepository.create({ userId });
    }

    // Defensive allowlist (DTO already excludes privileged fields):
    // verificationStatus, strikeCount and isFeatured can never be set here.
    const allowed: Array<keyof AdminUpdateProfileDto> = [
      'fullName', 'displayName', 'bio', 'avatarUrl', 'coverImageUrl',
      'location', 'country', 'city', 'website', 'university',
    ];
    for (const field of allowed) {
      if (dto[field] !== undefined) {
        (profile as unknown as Record<string, unknown>)[field] = dto[field];
      }
    }

    await this.profileRepository.save(profile);

    return this.mapToAdminResponseDto(user, profile);
  }

  async createUser(
    dto: AdminCreateUserDto,
    actorId: string,
    requestId?: string,
  ): Promise<AdminUserResponseDto> {
    const email = dto.email.trim().toLowerCase();
    const phoneNumber = dto.phoneNumber?.trim() || undefined;

    const existingByEmail = await this.userRepository.findOne({ where: { email } });
    if (existingByEmail) {
      throw new ConflictException('A user with this email already exists');
    }

    if (phoneNumber) {
      const existingByPhone = await this.userRepository.findOne({ where: { phoneNumber } });
      if (existingByPhone) {
        throw new ConflictException('A user with this phone number already exists');
      }
    }

    const passwordHash = await this.passwordHasher.hash(dto.password);
    const verificationStatus = dto.verificationStatus ?? VerificationStatus.UNVERIFIED;

    const { user, profile } = await this.source.transaction(async (manager) => {
      const createdUser = manager.getRepository(User).create({
        email,
        passwordHash,
        phoneNumber,
        role: dto.role,
        status: UserStatus.ACTIVE,
        emailVerified: dto.emailVerified ?? true,
      });
      const savedUser = await manager.getRepository(User).save(createdUser);

      const createdProfile = manager.getRepository(Profile).create({
        userId: savedUser.id,
        fullName: dto.fullName.trim(),
        displayName: dto.displayName?.trim() || dto.fullName.trim(),
        city: dto.city?.trim() || undefined,
        country: dto.country?.trim() || undefined,
        university: dto.university?.trim() || undefined,
        bio: dto.bio?.trim() || undefined,
        verificationStatus,
        verifiedAt: verificationStatus === VerificationStatus.VERIFIED ? new Date() : undefined,
      });
      const savedProfile = await manager.getRepository(Profile).save(createdProfile);

      if (dto.role === UserRole.PROVIDER) {
        const createdProviderProfile = manager.getRepository(ProviderProfile).create({
          userId: savedUser.id,
          businessName: dto.businessName?.trim() || dto.displayName?.trim() || dto.fullName.trim(),
          description: dto.description?.trim() || dto.bio?.trim() || undefined,
        });
        await manager.getRepository(ProviderProfile).save(createdProviderProfile);
      }

      if (this.audit) {
        await this.audit.write(manager, {
          eventKey: `people:create:${randomUUID()}`,
          actorId,
          action: AuditAction.SYSTEM_ACTION,
          targetType: 'user',
          targetId: savedUser.id,
          requestId,
          metadata: { operation: 'admin_user_created', role: dto.role, email },
        });
      }

      return { user: savedUser, profile: savedProfile };
    });

    await this.permissionsService.assignRoleToUser(user.id, dto.role, actorId).catch(() => undefined);
    return this.mapToAdminResponseDto(user, profile);
  }

  async deleteUser(
    userId: string,
    dto: AdminDeleteUserDto,
    actorId: string,
    requestId?: string,
  ): Promise<AdminUserResponseDto> {
    if (userId === actorId) {
      throw new BadRequestException('Cannot delete your own account');
    }
    const audit = this.requireAudit();
    return this.source.transaction(async (manager) => {
      const user = await manager.getRepository(User).findOne({
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) throw new NotFoundException('User not found');
      if (dto.expectedStatus && user.status !== dto.expectedStatus) {
        throw new ConflictException('User status changed; reload before retrying');
      }
      if (user.status === UserStatus.DELETED) {
        throw new ConflictException('User is already deleted');
      }
      const before = user.status;
      user.status = UserStatus.DELETED;
      user.sessionVersion = (user.sessionVersion ?? 1) + 1;
      user.bannedAt = new Date();
      user.banReason = dto.reason.trim();
      await manager.getRepository(User).save(user);
      await manager.query(
        'UPDATE staff_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [userId],
      );
      await audit.write(manager, {
        eventKey: `people:delete:${randomUUID()}`,
        actorId,
        action: AuditAction.USER_BANNED,
        targetType: 'user',
        targetId: userId,
        requestId,
        metadata: {
          operation: 'admin_user_deleted',
          before,
          after: UserStatus.DELETED,
          reason: dto.reason.trim(),
        },
      });
      const profile = await manager.getRepository(Profile).findOne({ where: { userId } });
      return this.mapToAdminResponseDto(user, profile ?? undefined);
    });
  }

  private requireAudit() {
    if (!this.audit) {
      throw new ServiceUnavailableException('Audited people transitions are unavailable');
    }
    return this.audit;
  }

  /**
   * Dedicated status transition: optimistic current-status check, row lock,
   * session invalidation on restriction, and audit in the same transaction.
   */
  async transitionUserStatus(
    userId: string,
    target: UserStatus,
    dto: AdminUserStatusTransitionDto,
    actorId: string,
    requestId?: string,
  ): Promise<AdminUserResponseDto> {
    const audit = this.requireAudit();
    return this.source.transaction(async (manager) => {
      const user = await manager.getRepository(User).findOne({
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) throw new NotFoundException('User not found');
      if (user.status !== dto.expectedStatus) {
        throw new ConflictException('User status changed; reload before retrying');
      }
      const allowedFrom: Record<string, UserStatus[]> = {
        [UserStatus.SUSPENDED]: [UserStatus.ACTIVE],
        [UserStatus.BANNED]: [UserStatus.ACTIVE, UserStatus.SUSPENDED],
        [UserStatus.ACTIVE]: [UserStatus.SUSPENDED, UserStatus.BANNED, UserStatus.DELETED],
      };
      if (!allowedFrom[target]?.includes(user.status)) {
        throw new ConflictException(`Cannot move a ${user.status} account to ${target}`);
      }
      const before = user.status;
      user.status = target;
      if (target !== UserStatus.ACTIVE) {
        // Fence outstanding business sessions immediately (JWT strategy
        // compares sessionVersion on every request).
        user.sessionVersion = (user.sessionVersion ?? 1) + 1;
      }
      await manager.getRepository(User).save(user);
      const action = target === UserStatus.SUSPENDED
        ? AuditAction.USER_SUSPENDED
        : target === UserStatus.BANNED
          ? AuditAction.USER_BANNED
          : AuditAction.USER_ACTIVATED;
      await audit.write(manager, {
        eventKey: `people:status:${randomUUID()}`,
        actorId,
        action,
        targetType: 'user',
        targetId: userId,
        requestId,
        metadata: { before, after: target, reason: dto.reason },
      });
      const profile = await manager.getRepository(Profile).findOne({ where: { userId } });
      return this.mapToAdminResponseDto(user, profile ?? undefined);
    });
  }

  async suspendUser(userId: string, dto: AdminUserStatusTransitionDto, actorId: string, requestId?: string) {
    return this.transitionUserStatus(userId, UserStatus.SUSPENDED, dto, actorId, requestId);
  }

  async banUser(userId: string, dto: AdminUserStatusTransitionDto, actorId: string, requestId?: string) {
    return this.transitionUserStatus(userId, UserStatus.BANNED, dto, actorId, requestId);
  }

  async activateUser(userId: string, dto: AdminUserStatusTransitionDto, actorId: string, requestId?: string) {
    return this.transitionUserStatus(userId, UserStatus.ACTIVE, dto, actorId, requestId);
  }

  /** Manual profile verification decision with audit; rejection needs a reason. */
  async transitionProfileVerification(
    userId: string,
    decision: VerificationStatus.VERIFIED | VerificationStatus.REJECTED,
    dto: AdminUserVerificationTransitionDto,
    actorId: string,
    requestId?: string,
  ): Promise<AdminUserResponseDto> {
    if (decision === VerificationStatus.REJECTED && !dto.reason?.trim()) {
      throw new BadRequestException('A reason is required to reject verification');
    }
    const audit = this.requireAudit();
    const result = await this.source.transaction(async (manager) => {
      const user = await manager.getRepository(User).findOne({
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) throw new NotFoundException('User not found');
      let profile = await manager.getRepository(Profile).findOne({
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!profile) {
        profile = manager.getRepository(Profile).create({ userId });
      }
      const before = profile.verificationStatus;
      profile.verificationStatus = decision;
      profile.verifiedAt = decision === VerificationStatus.VERIFIED ? new Date() : null;
      await manager.getRepository(Profile).save(profile);
      await audit.write(manager, {
        eventKey: `people:verification:${randomUUID()}`,
        actorId,
        action: AuditAction.VERIFICATION_REVIEWED,
        targetType: 'user',
        targetId: userId,
        requestId,
        metadata: { before, after: decision, reason: dto.reason ?? null },
      });
      return this.mapToAdminResponseDto(user, profile);
    });
    await this.notifyVerificationDecision(userId, decision, dto.reason);
    return result;
  }

  async verifyProfile(userId: string, dto: AdminUserVerificationTransitionDto, actorId: string, requestId?: string) {
    return this.transitionProfileVerification(userId, VerificationStatus.VERIFIED, dto, actorId, requestId);
  }

  async rejectVerification(userId: string, dto: AdminUserVerificationTransitionDto, actorId: string, requestId?: string) {
    return this.transitionProfileVerification(userId, VerificationStatus.REJECTED, dto, actorId, requestId);
  }

  private async transitionStrikes(
    userId: string,
    operation: 'add' | 'remove' | 'reset',
    dto: AdminUserStrikeTransitionDto,
    actorId: string,
    requestId?: string,
  ): Promise<AdminUserResponseDto> {
    const audit = this.requireAudit();
    return this.source.transaction(async (manager) => {
      const profile = await manager.getRepository(Profile).findOne({
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!profile) throw new NotFoundException('Profile not found');
      const before = profile.strikeCount ?? 0;
      if (operation === 'add') {
        profile.incrementStrike();
      } else if (operation === 'remove') {
        if (before <= 0) throw new ConflictException('User has no strikes to remove');
        profile.strikeCount = before - 1;
      } else {
        profile.resetStrikes();
      }
      await manager.getRepository(Profile).save(profile);
      await manager.getRepository(StrikeEvent).save(manager.getRepository(StrikeEvent).create({
        userId,
        profileId: profile.id,
        changeType: operation === 'add'
          ? StrikeChangeType.ADDED
          : operation === 'remove'
            ? StrikeChangeType.REMOVED
            : StrikeChangeType.RESET,
        delta: profile.strikeCount - before,
        resultingCount: profile.strikeCount,
        reason: dto.reason,
        actorId,
        requestId,
      }));
      await audit.write(manager, {
        eventKey: `people:strikes:${randomUUID()}`,
        actorId,
        action: operation === 'add'
          ? AuditAction.USER_STRIKE_ADDED
          : operation === 'remove'
            ? AuditAction.USER_STRIKE_REMOVED
            : AuditAction.USER_STRIKES_RESET,
        targetType: 'user',
        targetId: userId,
        requestId,
        metadata: { before, after: profile.strikeCount, reason: dto.reason },
      });
      const user = await manager.getRepository(User).findOne({ where: { id: userId } });
      if (!user) throw new NotFoundException('User not found');
      return this.mapToAdminResponseDto(user, profile);
    });
  }

  async addStrike(userId: string, dto: AdminUserStrikeTransitionDto, actorId: string, requestId?: string) {
    return this.transitionStrikes(userId, 'add', dto, actorId, requestId);
  }

  async removeStrike(userId: string, dto: AdminUserStrikeTransitionDto, actorId: string, requestId?: string) {
    return this.transitionStrikes(userId, 'remove', dto, actorId, requestId);
  }

  async resetStrikes(userId: string, dto: AdminUserStrikeTransitionDto, actorId: string, requestId?: string) {
    return this.transitionStrikes(userId, 'reset', dto, actorId, requestId);
  }

  async toggleFeatured(userId: string): Promise<AdminUserResponseDto> {
    const profile = await this.profileRepository.findOne({
      where: { userId },
    });

    if (!profile) {
      throw new NotFoundException('Profile not found');
    }

    profile.isFeatured = !profile.isFeatured;
    await this.profileRepository.save(profile);

    const user = await this.userRepository.findOne({
      where: { id: userId },
    });

    return this.mapToAdminResponseDto(user, profile);
  }

  async getUserVerifications(
    userId: string,
    page = 1,
    limit = 20,
  ): Promise<PaginatedResponseDto<AdminVerificationResponseDto>> {
    const [verifications, total] = await this.verificationRepository.findAndCount({
      where: { userId },
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    const data = verifications.map((verification) => this.mapVerificationResponseDto(verification));
    return new PaginatedResponseDto(data, total, page, limit);
  }

  async getVerificationQueue(
    query: AdminVerificationListQueryDto,
  ): Promise<PaginatedResponseDto<AdminVerificationResponseDto>> {
    const { status, userId, page = 1, limit = 20 } = query;
    const where: any = {};

    if (status) {
      where.status = status;
    }

    if (userId) {
      where.userId = userId;
    }

    const [verifications, total] = await this.verificationRepository.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    const data = verifications.map((verification) => this.mapVerificationResponseDto(verification));
    return new PaginatedResponseDto(data, total, page, limit);
  }

  /**
   * Version-checked, audited review decision. Row-locked so simultaneous
   * decisions cannot both win: the loser sees a version/status conflict.
   */
  async reviewVerification(
    verificationId: string,
    adminId: string,
    dto: AdminReviewVerificationDto,
  ): Promise<AdminVerificationResponseDto> {
    if (dto.status === VerificationStatus.REJECTED && !dto.reviewNote?.trim()) {
      throw new BadRequestException('A review note is required to reject a verification');
    }
    if (dto.status !== VerificationStatus.VERIFIED && dto.status !== VerificationStatus.REJECTED) {
      throw new BadRequestException('Review must approve or reject the verification');
    }
    const audit = this.requireAudit();
    let decidedUserId = '';
    const result = await this.source.transaction(async (manager) => {
      const verification = await manager.getRepository(VerificationRequest).findOne({
        where: { id: verificationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!verification) {
        throw new NotFoundException('Verification request not found');
      }
      if ((verification.version ?? 1) !== dto.expectedVersion) {
        throw new ConflictException('Verification changed since it was loaded; reload before deciding');
      }
      if (verification.status !== VerificationStatus.PENDING) {
        throw new ConflictException('Verification has already been decided');
      }
      if (verification.assignedReviewerId && verification.assignedReviewerId !== adminId) {
        throw new ForbiddenException('This verification is assigned to another reviewer');
      }

      const before = verification.status;
      verification.status = dto.status;
      verification.reviewNote = dto.reviewNote;
      verification.reviewedBy = adminId;
      verification.reviewedAt = new Date();
      verification.version = (verification.version ?? 1) + 1;
      await manager.getRepository(VerificationRequest).save(verification);

      const profile = await manager.getRepository(Profile).findOne({
        where: { id: verification.profileId },
        lock: { mode: 'pessimistic_write' },
      });
      if (profile) {
        profile.verificationStatus = dto.status;
        profile.verifiedAt = dto.status === VerificationStatus.VERIFIED ? verification.reviewedAt : null;
        await manager.getRepository(Profile).save(profile);
      }

      await audit.write(manager, {
        eventKey: `verification-decision:${randomUUID()}`,
        actorId: adminId,
        action: AuditAction.VERIFICATION_REVIEWED,
        targetType: 'verification_request',
        targetId: verificationId,
        metadata: {
          before,
          after: dto.status,
          version: verification.version,
          hasNote: Boolean(dto.reviewNote?.trim()),
          ownerUserId: verification.userId,
        },
      });

      decidedUserId = verification.userId;
      return this.mapVerificationResponseDto(verification);
    });
    if (decidedUserId) {
      await this.notifyVerificationDecision(decidedUserId, dto.status, dto.reviewNote);
    }
    return result;
  }

  /** Assign (or reassign) the reviewer with optimistic version checking. */
  async assignReviewer(
    verificationId: string,
    dto: AdminAssignReviewerDto,
    actorId: string,
  ): Promise<AdminVerificationResponseDto> {
    const audit = this.requireAudit();
    return this.source.transaction(async (manager) => {
      const verification = await manager.getRepository(VerificationRequest).findOne({
        where: { id: verificationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!verification) {
        throw new NotFoundException('Verification request not found');
      }
      if ((verification.version ?? 1) !== dto.expectedVersion) {
        throw new ConflictException('Verification changed since it was loaded; reload before assigning');
      }
      if (verification.status !== VerificationStatus.PENDING) {
        throw new ConflictException('Only pending verifications can be assigned');
      }
      const before = verification.assignedReviewerId ?? null;
      verification.assignedReviewerId = dto.reviewerUserId;
      verification.version = (verification.version ?? 1) + 1;
      await manager.getRepository(VerificationRequest).save(verification);
      await audit.write(manager, {
        eventKey: `verification-assign:${randomUUID()}`,
        actorId,
        action: AuditAction.VERIFICATION_REVIEWED,
        targetType: 'verification_request',
        targetId: verificationId,
        metadata: { assignment: true, before, after: dto.reviewerUserId, version: verification.version },
      });
      return this.mapVerificationResponseDto(verification);
    });
  }

  private mapToAdminResponseDto(user: User, profile?: Profile): AdminUserResponseDto {
    return {
      id: user.id,
      email: user.email,
      phoneNumber: user.phoneNumber,
      role: user.role,
      status: user.status,
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerified,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
      profile: profile
        ? {
            fullName: profile.fullName,
            displayName: profile.displayName,
            bio: profile.bio,
            avatarUrl: profile.avatarUrl,
            coverImageUrl: profile.coverImageUrl,
            location: profile.location,
            country: profile.country,
            city: profile.city,
            website: profile.website,
            university: profile.university,
            verificationStatus: profile.verificationStatus,
            strikeCount: profile.strikeCount,
            isFeatured: profile.isFeatured,
          }
        : undefined,
    };
  }

  private mapVerificationResponseDto(
    verification: VerificationRequest,
  ): AdminVerificationResponseDto {
    return {
      id: verification.id,
      userId: verification.userId,
      profileId: verification.profileId,
      status: verification.status,
      credentialType: verification.credentialType,
      credentialData: verification.credentialData,
      documentCount: verification.documentUrls?.length ?? 0,
      version: verification.version ?? 1,
      assignedReviewerId: verification.assignedReviewerId ?? undefined,
      submittedAt: verification.submittedAt,
      reviewedAt: verification.reviewedAt,
      reviewedBy: verification.reviewedBy,
      reviewNote: verification.reviewNote,
      createdAt: verification.createdAt,
      updatedAt: verification.updatedAt,
    };
  }

  private mapRoleAssignmentResponseDto(
    assignment: { id: string; userId: string; roleKey: string; isPrimary: boolean; assignedBy?: string; createdAt: Date; updatedAt: Date },
  ): AdminUserRoleAssignmentResponseDto {
    return {
      id: assignment.id,
      userId: assignment.userId,
      role: assignment.roleKey as UserRole,
      isPrimary: assignment.isPrimary,
      assignedBy: assignment.assignedBy,
      createdAt: assignment.createdAt,
      updatedAt: assignment.updatedAt,
    };
  }
}
