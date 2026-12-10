import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, ILike, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { NotificationOrchestratorService } from '@contexts/community/notification/application/services/notification-orchestrator.service';
import { NotificationCategory } from '@contexts/community/notification/application/dto/notification-event.dto';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import { AuthUser } from '@shared/types/auth-user.type';
import { SupportTicket } from '../../domain/entities/support-ticket.entity';
import { SupportTicketMessage } from '../../domain/entities/support-ticket-message.entity';
import {
  SupportTicketCategory,
  SupportTicketPriority,
  SupportTicketSenderRole,
  SupportTicketStatus,
} from '../../domain/value-objects/support-ticket-enums.vo';
import {
  AddSupportTicketMessageDto,
  AssignSupportTicketDto,
  CreateSupportTicketDto,
  EscalateSupportTicketDto,
  SupportTicketDetailResponseDto,
  SupportTicketListResponseDto,
  SupportTicketQueryDto,
  SupportTicketResponseDto,
  UpdateSupportTicketPriorityDto,
  UpdateSupportTicketStatusDto,
} from '../dto/support-ticket.dto';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS_TRANSITIONS: Record<SupportTicketStatus, readonly SupportTicketStatus[]> = {
  [SupportTicketStatus.OPEN]: [SupportTicketStatus.UNDER_REVIEW, SupportTicketStatus.AWAITING_USER, SupportTicketStatus.RESOLVED, SupportTicketStatus.CLOSED],
  [SupportTicketStatus.UNDER_REVIEW]: [SupportTicketStatus.OPEN, SupportTicketStatus.AWAITING_USER, SupportTicketStatus.RESOLVED, SupportTicketStatus.CLOSED],
  [SupportTicketStatus.AWAITING_USER]: [SupportTicketStatus.UNDER_REVIEW, SupportTicketStatus.RESOLVED, SupportTicketStatus.CLOSED],
  [SupportTicketStatus.RESOLVED]: [SupportTicketStatus.UNDER_REVIEW, SupportTicketStatus.CLOSED],
  [SupportTicketStatus.CLOSED]: [],
};

const PRIORITY_BUMP: Record<SupportTicketPriority, SupportTicketPriority> = {
  [SupportTicketPriority.LOW]: SupportTicketPriority.NORMAL,
  [SupportTicketPriority.NORMAL]: SupportTicketPriority.HIGH,
  [SupportTicketPriority.HIGH]: SupportTicketPriority.URGENT,
  [SupportTicketPriority.URGENT]: SupportTicketPriority.URGENT,
};

@Injectable()
export class SupportTicketService {
  constructor(
    @InjectRepository(SupportTicket)
    private readonly supportTicketRepository: Repository<SupportTicket>,
    @InjectRepository(SupportTicketMessage)
    private readonly supportTicketMessageRepository: Repository<SupportTicketMessage>,
    private readonly dataSource: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
    @Optional()
    private readonly notifier?: NotificationOrchestratorService,
  ) {}

  private requireAudit() {
    if (!this.audit) {
      throw new ServiceUnavailableException('Audited support operations are unavailable');
    }
    return this.audit;
  }

  private assertExpectedVersion(ticket: SupportTicket, expectedVersion: number) {
    if ((ticket.version ?? 1) !== expectedVersion) {
      throw new ConflictException('Ticket changed since it was loaded; reload before retrying');
    }
  }

  async createTicket(user: AuthUser, dto: CreateSupportTicketDto): Promise<SupportTicketDetailResponseDto> {
    await this.validateTargetReference(dto.category, dto.targetId);

    const ticket = this.supportTicketRepository.create({
      ticketNumber: this.generateTicketNumber(),
      creatorId: user.id,
      category: dto.category,
      targetId: dto.targetId,
      subject: dto.subject.trim(),
      description: dto.description.trim(),
      priority: dto.priority ?? SupportTicketPriority.NORMAL,
      status: SupportTicketStatus.OPEN,
      lastReplyAt: new Date(),
      version: 1,
      escalationLevel: 0,
    });

    const savedTicket = await this.supportTicketRepository.save(ticket);

    const message = this.supportTicketMessageRepository.create({
      ticketId: savedTicket.id,
      senderId: user.id,
      senderRole: this.getSenderRoleFromUser(user),
      message: dto.description.trim(),
      attachments: [],
      isInternalNote: false,
    });
    await this.supportTicketMessageRepository.save(message);

    return this.getTicketDetailForAdmin(savedTicket.id, false);
  }

  async listMyTickets(userId: string, query: SupportTicketQueryDto): Promise<SupportTicketListResponseDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Record<string, unknown> = { creatorId: userId };

    if (query.status) {
      where.status = query.status;
    }

    if (query.category) {
      where.category = query.category;
    }

    if (query.search) {
      where.subject = ILike(`%${query.search.trim()}%`);
    }

    const [tickets, total] = await this.supportTicketRepository.findAndCount({
      where,
      order: {
        lastReplyAt: 'DESC',
        createdAt: 'DESC',
      },
      skip: (page - 1) * limit,
      take: limit,
    });

    return {
      tickets: tickets.map((ticket) => this.toTicketResponse(ticket)),
      total,
    };
  }

  async getMyTicketDetail(userId: string, ticketId: string): Promise<SupportTicketDetailResponseDto> {
    const ticket = await this.supportTicketRepository.findOne({ where: { id: ticketId } });
    if (!ticket) {
      throw new NotFoundException('Ticket not found');
    }

    if (ticket.creatorId !== userId) {
      throw new ForbiddenException('You are not allowed to access this ticket');
    }

    return this.getTicketDetail(ticketId, false);
  }

  async addMessageAsUser(
    user: AuthUser,
    ticketId: string,
    dto: AddSupportTicketMessageDto,
  ): Promise<SupportTicketDetailResponseDto> {
    const savedId = await this.dataSource.transaction(async (manager) => {
      const ticket = await manager.getRepository(SupportTicket).findOne({
        where: { id: ticketId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!ticket) {
        throw new NotFoundException('Ticket not found');
      }
      if (ticket.creatorId !== user.id) {
        throw new ForbiddenException('You are not allowed to reply on this ticket');
      }
      if (ticket.status === SupportTicketStatus.CLOSED) {
        throw new BadRequestException('Closed tickets cannot accept new replies');
      }

      const message = manager.getRepository(SupportTicketMessage).create({
        ticketId: ticket.id,
        senderId: user.id,
        senderRole: this.getSenderRoleFromUser(user),
        message: dto.message.trim(),
        attachments: dto.attachments ?? [],
        isInternalNote: false,
      });
      await manager.getRepository(SupportTicketMessage).save(message);

      ticket.lastReplyAt = new Date();
      ticket.version = (ticket.version ?? 1) + 1;
      if (ticket.status === SupportTicketStatus.AWAITING_USER || ticket.status === SupportTicketStatus.RESOLVED) {
        ticket.status = SupportTicketStatus.UNDER_REVIEW;
        ticket.closedAt = null;
      }
      await manager.getRepository(SupportTicket).save(ticket);
      return ticket.id;
    });

    return this.getTicketDetail(savedId, false);
  }

  async listAdminTickets(query: SupportTicketQueryDto): Promise<SupportTicketListResponseDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const qb = this.supportTicketRepository
      .createQueryBuilder('ticket')
      .skip((page - 1) * limit)
      .take(limit);

    if (query.status) {
      qb.andWhere('ticket.status = :status', { status: query.status });
    }

    if (query.category) {
      qb.andWhere('ticket.category = :category', { category: query.category });
    }

    if (query.priority) {
      qb.andWhere('ticket.priority = :priority', { priority: query.priority });
    }

    if (query.assignedTo) {
      if (query.assignedTo === 'unassigned') {
        qb.andWhere('ticket.assigned_to IS NULL');
      } else if (UUID_PATTERN.test(query.assignedTo)) {
        qb.andWhere('ticket.assigned_to = :assignee', { assignee: query.assignedTo });
      } else {
        throw new BadRequestException('assignedTo must be a staff user UUID or "unassigned"');
      }
    }

    if (query.search?.trim()) {
      qb.andWhere('(ticket.subject ILIKE :search OR ticket.ticket_number ILIKE :search)', {
        search: `%${query.search.trim()}%`,
      });
    }

    if (query.sort === 'priority') {
      qb.orderBy(`CASE ticket.priority
          WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`, 'ASC')
        .addOrderBy('ticket.last_reply_at', 'DESC', 'NULLS LAST')
        .addOrderBy('ticket.id', 'DESC');
    } else if (query.sort === 'oldest_open') {
      if (!query.status) {
        qb.andWhere('ticket.status IN (:...openStatuses)', {
          openStatuses: [SupportTicketStatus.OPEN, SupportTicketStatus.UNDER_REVIEW, SupportTicketStatus.AWAITING_USER],
        });
      }
      qb.orderBy('ticket.created_at', 'ASC').addOrderBy('ticket.id', 'ASC');
    } else {
      qb.orderBy('ticket.last_reply_at', 'DESC', 'NULLS LAST')
        .addOrderBy('ticket.created_at', 'DESC')
        .addOrderBy('ticket.id', 'DESC');
    }

    const [tickets, total] = await qb.getManyAndCount();

    return {
      tickets: tickets.map((ticket) => this.toTicketResponse(ticket)),
      total,
    };
  }

  async getTicketDetailForAdmin(
    ticketId: string,
    includeInternalNotes = true,
  ): Promise<SupportTicketDetailResponseDto> {
    const ticket = await this.supportTicketRepository.findOne({ where: { id: ticketId } });
    if (!ticket) {
      throw new NotFoundException('Ticket not found');
    }

    return this.getTicketDetail(ticket.id, includeInternalNotes);
  }

  async addMessageAsAdmin(
    adminId: string,
    ticketId: string,
    dto: AddSupportTicketMessageDto,
    requestId?: string,
  ): Promise<SupportTicketDetailResponseDto> {
    const audit = this.requireAudit();
    const isInternalNote = Boolean(dto.isInternalNote);
    let ticketCreatorId: string | undefined;
    const savedId = await this.dataSource.transaction(async (manager) => {
      const ticket = await manager.getRepository(SupportTicket).findOne({
        where: { id: ticketId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!ticket) {
        throw new NotFoundException('Ticket not found');
      }
      if (ticket.status === SupportTicketStatus.CLOSED) {
        throw new ConflictException('Closed tickets cannot accept new messages');
      }

      const now = new Date();
      const message = manager.getRepository(SupportTicketMessage).create({
        ticketId: ticket.id,
        senderId: adminId,
        senderRole: SupportTicketSenderRole.ADMIN,
        message: dto.message.trim(),
        attachments: dto.attachments ?? [],
        isInternalNote,
      });
      await manager.getRepository(SupportTicketMessage).save(message);

      ticket.version = (ticket.version ?? 1) + 1;
      if (!isInternalNote) {
        // Only customer-visible replies advance public-response SLA fields.
        ticket.lastReplyAt = now;
        ticket.lastPublicReplyAt = now;
        ticket.firstResponseAt = ticket.firstResponseAt ?? now;
        if (
          ticket.status === SupportTicketStatus.OPEN ||
          ticket.status === SupportTicketStatus.UNDER_REVIEW ||
          ticket.status === SupportTicketStatus.RESOLVED
        ) {
          ticket.status = SupportTicketStatus.AWAITING_USER;
          ticket.closedAt = null;
        }
      }
      await manager.getRepository(SupportTicket).save(ticket);
      ticketCreatorId = ticket.creatorId;

      await audit.write(manager, {
        eventKey: `support-message:${randomUUID()}`,
        actorId: adminId,
        action: isInternalNote ? AuditAction.SUPPORT_NOTE : AuditAction.SUPPORT_REPLY,
        targetType: 'support_ticket',
        targetId: ticketId,
        requestId,
        metadata: { internal: isInternalNote, status: ticket.status, version: ticket.version },
      });
      return ticket.id;
    });

    if (!isInternalNote && ticketCreatorId && this.notifier) {
      try {
        await this.notifier.notifyUser(ticketCreatorId, {
          category: NotificationCategory.MESSAGE,
          title: 'Support reply received',
          body: 'Our support team replied to your ticket. Open the ticket to read the reply.',
          data: { entityType: 'support_ticket', entityId: savedId },
        } as any);
      } catch {
        // Notification failures never break the support reply.
      }
    }

    return this.getTicketDetail(savedId, true);
  }

  async updateTicketStatus(
    ticketId: string,
    dto: UpdateSupportTicketStatusDto,
    actorId: string,
    requestId?: string,
  ): Promise<SupportTicketResponseDto> {
    const audit = this.requireAudit();
    return this.dataSource.transaction(async (manager) => {
      const ticket = await manager.getRepository(SupportTicket).findOne({
        where: { id: ticketId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!ticket) {
        throw new NotFoundException('Ticket not found');
      }
      this.assertExpectedVersion(ticket, dto.expectedVersion);
      if (ticket.status === dto.status) {
        throw new ConflictException(`Ticket is already ${dto.status}`);
      }
      if (!STATUS_TRANSITIONS[ticket.status].includes(dto.status)) {
        throw new ConflictException(
          ticket.status === SupportTicketStatus.CLOSED
            ? 'Closed tickets cannot change status'
            : `Cannot move a ${ticket.status} ticket to ${dto.status}`,
        );
      }

      const before = ticket.status;
      ticket.status = dto.status;
      ticket.version = (ticket.version ?? 1) + 1;
      ticket.closedAt =
        dto.status === SupportTicketStatus.RESOLVED || dto.status === SupportTicketStatus.CLOSED
          ? new Date()
          : null;
      const saved = await manager.getRepository(SupportTicket).save(ticket);

      await audit.write(manager, {
        eventKey: `support-status:${randomUUID()}`,
        actorId,
        action: AuditAction.SUPPORT_STATUS_CHANGED,
        targetType: 'support_ticket',
        targetId: ticketId,
        requestId,
        metadata: { before, after: dto.status, reason: dto.reason ?? null, version: ticket.version },
      });

      return this.toTicketResponse(saved);
    });
  }

  /** Assign/unassign with active-staff verification under the ticket lock. */
  async assignTicket(
    ticketId: string,
    dto: AssignSupportTicketDto,
    actorId: string,
    requestId?: string,
  ): Promise<SupportTicketResponseDto> {
    const audit = this.requireAudit();
    return this.dataSource.transaction(async (manager) => {
      const ticket = await manager.getRepository(SupportTicket).findOne({
        where: { id: ticketId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!ticket) {
        throw new NotFoundException('Ticket not found');
      }
      this.assertExpectedVersion(ticket, dto.expectedVersion);

      const assigneeUserId = dto.assigneeUserId ?? null;
      if (assigneeUserId) {
        const [staff] = await manager.query(
          `SELECT u.id FROM users u
           JOIN staff_security_state s ON s.user_id = u.id
           JOIN staff_role_assignments a ON a.user_id = u.id AND a.state = 'active'
           WHERE u.id = $1 AND u.status = 'active' AND u.banned_at IS NULL
             AND (u.suspended_until IS NULL OR u.suspended_until <= CURRENT_TIMESTAMP)
             AND u.must_reset_password = false AND u.email_verified = true
           LIMIT 1`,
          [assigneeUserId],
        );
        if (!staff) {
          throw new UnprocessableEntityException('Assignee must be an active staff member');
        }
      }

      const before = ticket.assignedTo ?? null;
      ticket.assignedTo = assigneeUserId ?? undefined;
      ticket.version = (ticket.version ?? 1) + 1;
      const saved = await manager.getRepository(SupportTicket).save(ticket);

      await audit.write(manager, {
        eventKey: `support-assign:${randomUUID()}`,
        actorId,
        action: AuditAction.SUPPORT_ASSIGNED,
        targetType: 'support_ticket',
        targetId: ticketId,
        requestId,
        metadata: { before, after: assigneeUserId, version: ticket.version },
      });

      return this.toTicketResponse(saved);
    });
  }

  async escalateTicket(
    ticketId: string,
    dto: EscalateSupportTicketDto,
    actorId: string,
    requestId?: string,
  ): Promise<SupportTicketResponseDto> {
    const audit = this.requireAudit();
    return this.dataSource.transaction(async (manager) => {
      const ticket = await manager.getRepository(SupportTicket).findOne({
        where: { id: ticketId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!ticket) {
        throw new NotFoundException('Ticket not found');
      }
      this.assertExpectedVersion(ticket, dto.expectedVersion);
      if (ticket.status === SupportTicketStatus.CLOSED) {
        throw new ConflictException('Closed tickets cannot be escalated');
      }

      const before = { priority: ticket.priority, escalationLevel: ticket.escalationLevel ?? 0 };
      ticket.escalationLevel = (ticket.escalationLevel ?? 0) + 1;
      ticket.priority = PRIORITY_BUMP[ticket.priority];
      ticket.escalatedAt = new Date();
      ticket.version = (ticket.version ?? 1) + 1;
      const saved = await manager.getRepository(SupportTicket).save(ticket);

      await audit.write(manager, {
        eventKey: `support-escalate:${randomUUID()}`,
        actorId,
        action: AuditAction.SUPPORT_ESCALATED,
        targetType: 'support_ticket',
        targetId: ticketId,
        requestId,
        metadata: { before, after: { priority: ticket.priority, escalationLevel: ticket.escalationLevel }, reason: dto.reason, version: ticket.version },
      });

      return this.toTicketResponse(saved);
    });
  }

  async updateTicketPriority(
    ticketId: string,
    dto: UpdateSupportTicketPriorityDto,
    actorId: string,
    requestId?: string,
  ): Promise<SupportTicketResponseDto> {
    const audit = this.requireAudit();
    return this.dataSource.transaction(async (manager) => {
      const ticket = await manager.getRepository(SupportTicket).findOne({
        where: { id: ticketId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!ticket) {
        throw new NotFoundException('Ticket not found');
      }
      this.assertExpectedVersion(ticket, dto.expectedVersion);
      if (ticket.status === SupportTicketStatus.CLOSED) {
        throw new ConflictException('Closed tickets cannot change priority');
      }

      const before = ticket.priority;
      ticket.priority = dto.priority;
      ticket.version = (ticket.version ?? 1) + 1;
      const saved = await manager.getRepository(SupportTicket).save(ticket);

      await audit.write(manager, {
        eventKey: `support-priority:${randomUUID()}`,
        actorId,
        action: AuditAction.SUPPORT_PRIORITY_CHANGED,
        targetType: 'support_ticket',
        targetId: ticketId,
        requestId,
        metadata: { before, after: dto.priority, reason: dto.reason ?? null, version: ticket.version },
      });

      return this.toTicketResponse(saved);
    });
  }

  private async getTicketDetail(
    ticketId: string,
    includeInternalNotes: boolean,
  ): Promise<SupportTicketDetailResponseDto> {
    const ticket = await this.supportTicketRepository.findOne({ where: { id: ticketId } });
    if (!ticket) {
      throw new NotFoundException('Ticket not found');
    }

    const qb = this.supportTicketMessageRepository
      .createQueryBuilder('message')
      .where('message.ticket_id = :ticketId', { ticketId })
      .orderBy('message.created_at', 'ASC');

    if (!includeInternalNotes) {
      qb.andWhere('message.is_internal_note = false');
    }

    const messages = await qb.getMany();

    return {
      ticket: this.toTicketResponse(ticket),
      messages: messages.map((message) => ({
        id: message.id,
        senderRole: message.senderRole,
        senderId: message.senderId,
        message: message.message,
        attachments: message.attachments,
        isInternalNote: message.isInternalNote,
        createdAt: message.createdAt,
      })),
    };
  }

  private toTicketResponse(ticket: SupportTicket): SupportTicketResponseDto {
    return {
      id: ticket.id,
      ticketNumber: ticket.ticketNumber,
      category: ticket.category,
      targetId: ticket.targetId,
      subject: ticket.subject,
      description: ticket.description,
      priority: ticket.priority,
      status: ticket.status,
      creatorId: ticket.creatorId,
      lastReplyAt: ticket.lastReplyAt,
      closedAt: ticket.closedAt,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      assignedTo: ticket.assignedTo ?? undefined,
      escalationLevel: ticket.escalationLevel ?? 0,
      escalatedAt: ticket.escalatedAt ?? undefined,
      version: ticket.version ?? 1,
      firstResponseAt: ticket.firstResponseAt ?? undefined,
      lastPublicReplyAt: ticket.lastPublicReplyAt ?? undefined,
    };
  }

  private async validateTargetReference(
    category: SupportTicketCategory,
    targetId?: string,
  ): Promise<void> {
    if (category === SupportTicketCategory.OTHER) {
      return;
    }

    if (!targetId) {
      throw new BadRequestException('targetId is required for payment, order, or service complaints');
    }

    if (category === SupportTicketCategory.ORDER) {
      const result = await this.dataSource.query('SELECT id FROM orders WHERE id = $1 LIMIT 1', [targetId]);
      if (!result.length) {
        throw new BadRequestException('Order target does not exist');
      }
      return;
    }

    if (category === SupportTicketCategory.SERVICE) {
      const result = await this.dataSource.query('SELECT id FROM services WHERE id = $1 LIMIT 1', [targetId]);
      if (!result.length) {
        throw new BadRequestException('Service target does not exist');
      }
      return;
    }

    if (category === SupportTicketCategory.PAYMENT) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        targetId,
      );

      const result = isUuid
        ? await this.dataSource.query(
            'SELECT id FROM transactions WHERE id = $1 OR reference = $1 LIMIT 1',
            [targetId],
          )
        : await this.dataSource.query(
            'SELECT id FROM transactions WHERE reference = $1 LIMIT 1',
            [targetId],
          );

      if (!result.length) {
        throw new BadRequestException('Payment target does not exist');
      }
    }
  }

  private generateTicketNumber(): string {
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const random = Math.random().toString(36).slice(2, 7).toUpperCase();
    return `TKT-${stamp}-${random}`;
  }

  private getSenderRoleFromUser(user: AuthUser): SupportTicketSenderRole {
    const normalizedRoles = [user.role, ...(Array.isArray(user.roles) ? user.roles : [])]
      .filter(Boolean)
      .map((value) => String(value).toLowerCase());

    if (normalizedRoles.includes('admin')) {
      return SupportTicketSenderRole.ADMIN;
    }

    if (normalizedRoles.includes('provider')) {
      return SupportTicketSenderRole.PROVIDER;
    }

    return SupportTicketSenderRole.USER;
  }
}
