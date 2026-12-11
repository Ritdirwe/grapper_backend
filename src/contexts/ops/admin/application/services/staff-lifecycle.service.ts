import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { PasswordHasherService } from '@contexts/identity/domain/services/password-hasher.service';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import {
  AdminCreateStaffDto,
  AdminStaffStatusDto,
  AdminUpdateStaffDto,
} from '../dto/admin-staff.dto';

export interface StaffMemberRecord {
  userId: string;
  email: string;
  fullName: string | null;
  phoneNumber: string | null;
  status: string;
  accessRevision: number;
  sessionVersion: number;
  mfaEnrolled: boolean;
  mfaRequired: boolean;
  roles: string[];
}

@Injectable()
export class StaffLifecycleService {
  constructor(
    private readonly source: DataSource,
    private readonly passwordHasher: PasswordHasherService,
    @Optional()
    @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  async createStaff(
    dto: AdminCreateStaffDto,
    actorId: string,
    requestId?: string,
  ): Promise<StaffMemberRecord> {
    const email = dto.email.trim().toLowerCase();
    const phoneNumber = dto.phoneNumber?.trim() || null;
    const fullName = dto.fullName.trim();
    const roles = [...new Set(dto.roles)].sort();
    const mfaRequired = dto.mfaRequired ?? false;

    const existingEmail = await this.source.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [email],
    );
    if (existingEmail.length > 0) {
      throw new ConflictException('A user with this email already exists');
    }

    if (phoneNumber) {
      const existingPhone = await this.source.query(
        'SELECT id FROM users WHERE phone_number = $1 LIMIT 1',
        [phoneNumber],
      );
      if (existingPhone.length > 0) {
        throw new ConflictException('A user with this phone number already exists');
      }
    }

    const passwordHash = await this.passwordHasher.hash(dto.password);

    return this.source.transaction(async (manager) => {
      const [createdUser] = await manager.query(
        `INSERT INTO users(email, password_hash, phone_number, role, status, email_verified, session_version)
         VALUES ($1, $2, $3, 'admin', 'active', true, 1)
         RETURNING id, email, phone_number AS "phoneNumber", status`,
        [email, passwordHash, phoneNumber],
      );

      await manager.query(
        `INSERT INTO profiles(user_id, full_name, display_name)
         VALUES ($1, $2, $2)
         ON CONFLICT (user_id) DO UPDATE SET full_name = EXCLUDED.full_name, display_name = EXCLUDED.display_name`,
        [createdUser.id, fullName],
      );

      await manager.query(
        `INSERT INTO staff_security_state(user_id, access_revision, session_version, mfa_enrolled, mfa_required)
         VALUES ($1, 1, 1, false, $2)`,
        [createdUser.id, mfaRequired],
      );

      for (const roleKey of roles) {
        await manager.query(
          `INSERT INTO staff_role_assignments(user_id, role_key, state)
           VALUES ($1, $2, 'active')
           ON CONFLICT (user_id, role_key) DO UPDATE SET state = 'active'`,
          [createdUser.id, roleKey],
        );
      }

      if (this.audit) {
        await this.audit.write(manager, {
          eventKey: `staff:create:${randomUUID()}`,
          actorId,
          action: AuditAction.SYSTEM_ACTION,
          targetType: 'staff',
          targetId: createdUser.id,
          requestId,
          metadata: {
            operation: 'staff_created',
            email,
            roles,
            mfaRequired,
            reason: dto.reason.trim(),
          },
        });
      }

      return {
        userId: createdUser.id,
        email: createdUser.email,
        fullName,
        phoneNumber: createdUser.phoneNumber ?? null,
        status: createdUser.status,
        accessRevision: 1,
        sessionVersion: 1,
        mfaEnrolled: false,
        mfaRequired,
        roles,
      };
    });
  }

  async updateStaff(
    userId: string,
    dto: AdminUpdateStaffDto,
    actorId: string,
    requestId?: string,
  ): Promise<StaffMemberRecord> {
    return this.source.transaction(async (manager) => {
      const [user] = await manager.query(
        'SELECT id, email, phone_number, status FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!user) throw new NotFoundException('Staff member not found');

      const [security] = await manager.query(
        'SELECT user_id, access_revision, session_version, mfa_enrolled, mfa_required FROM staff_security_state WHERE user_id = $1 FOR UPDATE',
        [userId],
      );
      if (!security) throw new NotFoundException('Staff security state not found');

      if (dto.phoneNumber !== undefined) {
        const phoneNumber = dto.phoneNumber.trim() || null;
        if (phoneNumber) {
          const dup = await manager.query(
            'SELECT id FROM users WHERE phone_number = $1 AND id != $2 LIMIT 1',
            [phoneNumber, userId],
          );
          if (dup.length > 0) {
            throw new ConflictException('A user with this phone number already exists');
          }
        }
        await manager.query('UPDATE users SET phone_number = $2 WHERE id = $1', [
          userId,
          phoneNumber,
        ]);
      }

      if (dto.fullName !== undefined) {
        const fullName = dto.fullName.trim();
        await manager.query(
          `INSERT INTO profiles(user_id, full_name, display_name)
           VALUES ($1, $2, $2)
           ON CONFLICT (user_id) DO UPDATE SET full_name = EXCLUDED.full_name, display_name = EXCLUDED.display_name`,
          [userId, fullName],
        );
      }

      let bumpRevision = false;

      if (dto.roles !== undefined) {
        const nextRoles = [...new Set(dto.roles)].sort();
        if (!nextRoles.includes('owner')) {
          await this.ensureAnotherActiveOwnerExists(manager, userId);
        }
        await manager.query(
          `UPDATE staff_role_assignments SET state = 'revoked' WHERE user_id = $1 AND state = 'active'`,
          [userId],
        );
        for (const roleKey of nextRoles) {
          await manager.query(
            `INSERT INTO staff_role_assignments(user_id, role_key, state)
             VALUES ($1, $2, 'active')
             ON CONFLICT (user_id, role_key) DO UPDATE SET state = 'active'`,
            [userId, roleKey],
          );
        }
        bumpRevision = true;
      }

      if (dto.mfaRequired !== undefined) {
        await manager.query(
          'UPDATE staff_security_state SET mfa_required = $2 WHERE user_id = $1',
          [userId, dto.mfaRequired],
        );
        bumpRevision = true;
      }

      if (bumpRevision) {
        await manager.query(
          'UPDATE staff_security_state SET access_revision = access_revision + 1 WHERE user_id = $1',
          [userId],
        );
      }

      if (this.audit) {
        await this.audit.write(manager, {
          eventKey: `staff:update:${randomUUID()}`,
          actorId,
          action: AuditAction.SYSTEM_ACTION,
          targetType: 'staff',
          targetId: userId,
          requestId,
          metadata: {
            operation: 'staff_updated',
            roles: dto.roles,
            mfaRequired: dto.mfaRequired,
            reason: dto.reason.trim(),
          },
        });
      }

      return this.loadStaffRecord(manager, userId);
    });
  }

  async suspendStaff(
    userId: string,
    dto: AdminStaffStatusDto,
    actorId: string,
    requestId?: string,
  ): Promise<StaffMemberRecord> {
    if (userId === actorId) {
      throw new BadRequestException('Cannot suspend your own staff account');
    }

    return this.source.transaction(async (manager) => {
      const [user] = await manager.query(
        'SELECT id, status FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!user) throw new NotFoundException('Staff member not found');
      if (user.status === 'suspended') {
        throw new ConflictException('Staff member is already suspended');
      }
      if (user.status === 'deleted') {
        throw new ConflictException('Cannot suspend a deleted staff member');
      }

      await this.ensureAnotherActiveOwnerExists(manager, userId);

      await manager.query(
        `UPDATE users SET status = 'suspended', session_version = session_version + 1 WHERE id = $1`,
        [userId],
      );
      await manager.query(
        `UPDATE staff_security_state SET session_version = session_version + 1 WHERE user_id = $1`,
        [userId],
      );
      await manager.query(
        `UPDATE staff_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );

      if (this.audit) {
        await this.audit.write(manager, {
          eventKey: `staff:suspend:${randomUUID()}`,
          actorId,
          action: AuditAction.USER_SUSPENDED,
          targetType: 'staff',
          targetId: userId,
          requestId,
          metadata: {
            operation: 'staff_suspended',
            before: user.status,
            after: 'suspended',
            reason: dto.reason.trim(),
          },
        });
      }

      return this.loadStaffRecord(manager, userId);
    });
  }

  async activateStaff(
    userId: string,
    dto: AdminStaffStatusDto,
    actorId: string,
    requestId?: string,
  ): Promise<StaffMemberRecord> {
    return this.source.transaction(async (manager) => {
      const [user] = await manager.query(
        'SELECT id, status FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!user) throw new NotFoundException('Staff member not found');
      if (user.status === 'active') {
        throw new ConflictException('Staff member is already active');
      }

      await manager.query(
        `UPDATE users SET status = 'active', banned_at = NULL, ban_reason = NULL, session_version = session_version + 1 WHERE id = $1`,
        [userId],
      );
      await manager.query(
        `UPDATE staff_security_state SET session_version = session_version + 1 WHERE user_id = $1`,
        [userId],
      );

      if (this.audit) {
        await this.audit.write(manager, {
          eventKey: `staff:activate:${randomUUID()}`,
          actorId,
          action: AuditAction.USER_ACTIVATED,
          targetType: 'staff',
          targetId: userId,
          requestId,
          metadata: {
            operation: 'staff_activated',
            before: user.status,
            after: 'active',
            reason: dto.reason.trim(),
          },
        });
      }

      return this.loadStaffRecord(manager, userId);
    });
  }

  async deleteStaff(
    userId: string,
    dto: AdminStaffStatusDto,
    actorId: string,
    requestId?: string,
  ): Promise<void> {
    if (userId === actorId) {
      throw new BadRequestException('Cannot delete your own staff account');
    }

    await this.source.transaction(async (manager) => {
      const [user] = await manager.query(
        'SELECT id, status FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!user) throw new NotFoundException('Staff member not found');
      if (user.status === 'deleted') {
        throw new ConflictException('Staff member is already deleted');
      }

      await this.ensureAnotherActiveOwnerExists(manager, userId);

      await manager.query(
        `UPDATE staff_role_assignments SET state = 'revoked' WHERE user_id = $1 AND state = 'active'`,
        [userId],
      );
      await manager.query(
        `UPDATE staff_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );
      await manager.query(
        `UPDATE staff_security_state SET access_revision = access_revision + 1, session_version = session_version + 1 WHERE user_id = $1`,
        [userId],
      );
      await manager.query(
        `UPDATE users SET status = 'deleted', session_version = session_version + 1, banned_at = now(), ban_reason = $2 WHERE id = $1`,
        [userId, dto.reason.trim()],
      );

      if (this.audit) {
        await this.audit.write(manager, {
          eventKey: `staff:delete:${randomUUID()}`,
          actorId,
          action: AuditAction.USER_BANNED,
          targetType: 'staff',
          targetId: userId,
          requestId,
          metadata: {
            operation: 'staff_deleted',
            before: user.status,
            after: 'deleted',
            reason: dto.reason.trim(),
          },
        });
      }
    });
  }

  private async ensureAnotherActiveOwnerExists(
    manager: EntityManager,
    excludingUserId: string,
  ): Promise<void> {
    const [{ count }] = await manager.query(
      `SELECT count(DISTINCT a.user_id)::int AS count
       FROM staff_role_assignments a
       JOIN users u ON u.id = a.user_id
       WHERE a.role_key = 'owner'
         AND a.state = 'active'
         AND u.status = 'active'
         AND a.user_id != $1`,
      [excludingUserId],
    );
    if (count < 1) {
      throw new ConflictException('At least one active owner must remain');
    }
  }

  private async loadStaffRecord(
    manager: EntityManager,
    userId: string,
  ): Promise<StaffMemberRecord> {
    const [row] = await manager.query(
      `SELECT u.id AS "userId", u.email, p.full_name AS "fullName", u.phone_number AS "phoneNumber",
        u.status, s.access_revision AS "accessRevision", s.session_version AS "sessionVersion",
        s.mfa_enrolled AS "mfaEnrolled", s.mfa_required AS "mfaRequired",
        COALESCE(array_agg(a.role_key ORDER BY a.role_key)
          FILTER (WHERE a.state = 'active'), '{}') AS roles
       FROM staff_security_state s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN profiles p ON p.user_id = u.id
       LEFT JOIN staff_role_assignments a ON a.user_id = s.user_id
       WHERE u.id = $1
       GROUP BY u.id, u.email, p.full_name, u.phone_number, u.status,
         s.user_id, s.access_revision, s.session_version, s.mfa_enrolled, s.mfa_required`,
      [userId],
    );
    if (!row) throw new NotFoundException('Staff member not found');
    return row;
  }
}
