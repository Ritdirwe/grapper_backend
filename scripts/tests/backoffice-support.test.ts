import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { createTestDataSource } from './helpers/disposable-database';
import { SupportTicketService } from '../../src/contexts/ops/admin/application/services/support-ticket.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { SupportTicket } from '../../src/contexts/ops/admin/domain/entities/support-ticket.entity';
import { SupportTicketMessage } from '../../src/contexts/ops/admin/domain/entities/support-ticket-message.entity';
import {
  AssignSupportTicketDto,
  EscalateSupportTicketDto,
} from '../../src/contexts/ops/admin/application/dto/support-ticket.dto';
import { SupportTicketCategory, SupportTicketPriority, SupportTicketStatus } from '../../src/contexts/ops/admin/domain/value-objects/support-ticket-enums.vo';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { StaffRoleDefinitionEntity } from '../../src/common/authz/domain/entities/staff-role-definition.entity';
import { StaffRolePermissionEntity } from '../../src/common/authz/domain/entities/staff-role-permission.entity';
import { StaffRoleAssignmentEntity } from '../../src/common/authz/domain/entities/staff-role-assignment.entity';
import { StaffSecurityStateEntity } from '../../src/common/authz/domain/entities/staff-security-state.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

test('support transition DTOs require version and reason where applicable', () => {
  assert.ok(validateSync(plainToInstance(AssignSupportTicketDto, {})).length > 0);
  assert.ok(validateSync(plainToInstance(EscalateSupportTicketDto, { expectedVersion: 1 })).length > 0);
  assert.equal(validateSync(plainToInstance(EscalateSupportTicketDto, {
    reason: 'SLA risk', expectedVersion: 1,
  })).length, 0);
});

test('PostgreSQL support workflow: SLA isolation, assignment, escalation, conflicts, queue', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([
    User, RefreshToken, Profile, ProviderProfile, VerificationRequest,
    SupportTicket, SupportTicketMessage,
    StaffRoleDefinitionEntity, StaffRolePermissionEntity, StaffRoleAssignmentEntity, StaffSecurityStateEntity,
    AuditLog,
  ]);
  try {
    await source.synchronize(true);
    const userRepo = source.getRepository(User);
    const ticketRepo = source.getRepository(SupportTicket);
    const service = new SupportTicketService(
      ticketRepo,
      source.getRepository(SupportTicketMessage),
      source,
      new AuditWriterService(),
    );

    async function seedUser(email: string, extra: Record<string, unknown> = {}): Promise<User> {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'x', role: UserRole.USER,
        status: UserStatus.ACTIVE, emailVerified: true, ...extra,
      } as any) as unknown as User);
    }
    async function makeStaff(userId: string, roleKey = 'support') {
      await source.query('INSERT INTO staff_role_definitions(role_key, label) VALUES ($1, $2) ON CONFLICT DO NOTHING', [roleKey, roleKey]);
      await source.query('INSERT INTO staff_security_state(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
      await source.query(
        `INSERT INTO staff_role_assignments(user_id, role_key) VALUES ($1, $2)
         ON CONFLICT (user_id, role_key) DO UPDATE SET state = 'active', revoked_at = NULL`,
        [userId, roleKey],
      );
    }

    const creator = await seedUser('creator@example.com');
    const actor = await seedUser('actor@example.com');
    await makeStaff(actor.id, 'owner');
    const staffAssignee = await seedUser('assignee@example.com');
    await makeStaff(staffAssignee.id);
    const plainUser = await seedUser('plain@example.com');
    const suspendedStaff = await seedUser('suspended@example.com', { status: UserStatus.SUSPENDED });
    await makeStaff(suspendedStaff.id);

    const auditCount = async () =>
      (await source.query(`SELECT count(*)::int AS c FROM audit_logs WHERE target_type = 'support_ticket'`))[0].c;

    const created = await service.createTicket({ id: creator.id, role: 'user' } as any, {
      category: SupportTicketCategory.OTHER,
      subject: 'Cannot complete checkout',
      description: 'Checkout fails at payment step',
    });
    const ticketId = created.ticket.id;
    assert.equal(created.ticket.version, 1);
    assert.equal(created.ticket.firstResponseAt, undefined);
    const createdLastReply = created.ticket.lastReplyAt;
    assert.ok(createdLastReply);

    // --- Internal note first: no SLA/public movement, invisible to customer ---
    await service.addMessageAsAdmin(actor.id, ticketId, { message: 'Checking gateway logs', isInternalNote: true });
    let stored = await ticketRepo.findOne({ where: { id: ticketId } });
    assert.equal(stored!.status, SupportTicketStatus.OPEN);
    assert.equal(stored!.lastPublicReplyAt ?? null, null);
    assert.equal(stored!.firstResponseAt ?? null, null);
    assert.equal(new Date(stored!.lastReplyAt!).getTime(), new Date(createdLastReply!).getTime());
    assert.equal(await auditCount(), 1);
    const customerDetail = await service.getMyTicketDetail(creator.id, ticketId);
    assert.ok(!customerDetail.messages.some((m) => m.message === 'Checking gateway logs'));
    assert.ok(!JSON.stringify(customerDetail).includes('Checking gateway logs'));

    // --- Public reply: SLA anchors + awaiting user -----------------------------
    await service.addMessageAsAdmin(actor.id, ticketId, { message: 'Thanks, we are investigating', isInternalNote: false });
    stored = await ticketRepo.findOne({ where: { id: ticketId } });
    assert.ok(stored!.firstResponseAt);
    assert.ok(stored!.lastPublicReplyAt);
    assert.equal(stored!.status, SupportTicketStatus.AWAITING_USER);
    const firstResponseAt = stored!.firstResponseAt!;
    const auditAfterReply = await auditCount();

    await service.addMessageAsAdmin(actor.id, ticketId, { message: 'Internal follow-up', isInternalNote: true });
    const afterNote = await ticketRepo.findOne({ where: { id: ticketId } });
    assert.equal(afterNote!.firstResponseAt!.getTime(), firstResponseAt.getTime());
    assert.equal(afterNote!.lastPublicReplyAt!.getTime(), stored!.lastPublicReplyAt!.getTime());

    // --- Assignment ---------------------------------------------------------------
    const current = await ticketRepo.findOne({ where: { id: ticketId } });
    await assert.rejects(
      service.assignTicket(ticketId, { assigneeUserId: plainUser.id, expectedVersion: current!.version }, actor.id),
      (error: any) => error.getStatus() === 422,
    );
    await assert.rejects(
      service.assignTicket(ticketId, { assigneeUserId: suspendedStaff.id, expectedVersion: current!.version }, actor.id),
      (error: any) => error.getStatus() === 422,
    );
    const assigned = await service.assignTicket(
      ticketId, { assigneeUserId: staffAssignee.id, expectedVersion: current!.version }, actor.id,
    );
    assert.equal(assigned.assignedTo, staffAssignee.id);
    assert.equal(assigned.version, current!.version + 1);

    // Simultaneous assignment on the same version: exactly one wins.
    const race = await Promise.allSettled([
      service.assignTicket(ticketId, { assigneeUserId: actor.id, expectedVersion: assigned.version }, actor.id),
      service.assignTicket(ticketId, { assigneeUserId: null, expectedVersion: assigned.version }, actor.id),
    ]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
    const loser = race.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.equal((loser.reason as any).getStatus(), 409);

    // --- Escalation + priority -------------------------------------------------------
    const nowTicket = await ticketRepo.findOne({ where: { id: ticketId } });
    const escalated = await service.escalateTicket(ticketId, {
      reason: 'SLA breach risk', expectedVersion: nowTicket!.version,
    }, actor.id);
    assert.equal(escalated.priority, SupportTicketPriority.HIGH);
    assert.equal(escalated.escalationLevel, 1);
    assert.ok(escalated.escalatedAt);

    const prioritized = await service.updateTicketPriority(ticketId, {
      priority: SupportTicketPriority.URGENT, expectedVersion: escalated.version,
    }, actor.id);
    assert.equal(prioritized.priority, SupportTicketPriority.URGENT);
    const escalatedAgain = await service.escalateTicket(ticketId, {
      reason: 'Still blocked', expectedVersion: prioritized.version,
    }, actor.id);
    assert.equal(escalatedAgain.priority, SupportTicketPriority.URGENT);
    assert.equal(escalatedAgain.escalationLevel, 2);

    // --- Status transitions + closed behavior -------------------------------------------
    const beforeStatus = await ticketRepo.findOne({ where: { id: ticketId } });
    const resolved = await service.updateTicketStatus(
      ticketId,
      { status: SupportTicketStatus.RESOLVED, expectedVersion: beforeStatus!.version },
      actor.id,
    );
    assert.ok(resolved.closedAt);
    await assert.rejects(
      service.updateTicketStatus(ticketId, {
        status: SupportTicketStatus.RESOLVED, expectedVersion: resolved.version,
      }, actor.id),
      (error: any) => error.getStatus() === 409,
    );

    // Customer reply on resolved reopens for review (existing contract preserved).
    const reopened = await service.addMessageAsUser(
      { id: creator.id, role: 'user' } as any, ticketId, { message: 'Still broken after fix' },
    );
    assert.equal(reopened.ticket.status, SupportTicketStatus.UNDER_REVIEW);

    const closed = await service.updateTicketStatus(ticketId, {
      status: SupportTicketStatus.CLOSED, expectedVersion: reopened.ticket.version,
    }, actor.id);
    assert.equal(closed.status, SupportTicketStatus.CLOSED);
    await assert.rejects(
      service.addMessageAsAdmin(actor.id, ticketId, { message: 'late note', isInternalNote: true }),
      (error: any) => error.getStatus() === 409,
    );
    await assert.rejects(
      service.escalateTicket(ticketId, { reason: 'too late', expectedVersion: closed.version }, actor.id),
      (error: any) => error.getStatus() === 409,
    );
    await assert.rejects(
      service.updateTicketStatus(ticketId, { status: SupportTicketStatus.OPEN, expectedVersion: closed.version }, actor.id),
      (error: any) => error.getStatus() === 409,
    );
    await assert.rejects(
      service.addMessageAsUser({ id: creator.id, role: 'user' } as any, ticketId, { message: 'hello?' }),
      (error: any) => error.getStatus() === 400,
    );
    await assert.rejects(
      service.getMyTicketDetail(plainUser.id, ticketId),
      (error: any) => error.getStatus() === 403,
    );

    // --- Queue filters/sort ----------------------------------------------------------------
    await service.createTicket({ id: creator.id, role: 'user' } as any, {
      category: SupportTicketCategory.OTHER, subject: 'Urgent billing question',
      description: 'Charged twice for one booking', priority: SupportTicketPriority.URGENT,
    });
    const urgentOnly = await service.listAdminTickets({ priority: SupportTicketPriority.URGENT, page: 1, limit: 20 });
    assert.ok(urgentOnly.tickets.every((t) => t.priority === SupportTicketPriority.URGENT));
    assert.ok(urgentOnly.total >= 2, 'escalated ticket + new urgent ticket');

    const unassigned = await service.listAdminTickets({ assignedTo: 'unassigned', page: 1, limit: 20 });
    assert.ok(unassigned.tickets.every((t) => !t.assignedTo));

    const byPriority = await service.listAdminTickets({ sort: 'priority', page: 1, limit: 20 });
    assert.equal(byPriority.tickets[0].priority, SupportTicketPriority.URGENT);

    const oldestOpen = await service.listAdminTickets({ sort: 'oldest_open', page: 1, limit: 20 });
    assert.ok(oldestOpen.tickets.every((t) => t.status !== SupportTicketStatus.CLOSED && t.status !== SupportTicketStatus.RESOLVED));

    const auditTotal = await auditCount();
    assert.ok(auditTotal >= 8, `staff transitions audited (got ${auditTotal})`);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});
