import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
} from 'typeorm';
import { BaseEntity } from '@common/domain/base-entity';
import { User } from '@contexts/identity/domain/entities/user.entity';
import {
  SupportTicketCategory,
  SupportTicketPriority,
  SupportTicketStatus,
} from '../value-objects/support-ticket-enums.vo';
import { SupportTicketMessage } from './support-ticket-message.entity';

@Entity('support_tickets')
@Index(['creatorId'])
@Index(['status'])
@Index(['category'])
@Index(['lastReplyAt'])
export class SupportTicket extends BaseEntity {
  @Column({ name: 'ticket_number', unique: true })
  ticketNumber: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'creator_id' })
  creator: User;

  @Column({ name: 'creator_id' })
  creatorId: string;

  @Column({
    type: 'enum',
    enum: SupportTicketCategory,
    default: SupportTicketCategory.OTHER,
  })
  category: SupportTicketCategory;

  @Column({ name: 'target_id', nullable: true })
  targetId?: string;

  @Column({ type: 'varchar', length: 180 })
  subject: string;

  @Column({ type: 'text' })
  description: string;

  @Column({
    type: 'enum',
    enum: SupportTicketStatus,
    default: SupportTicketStatus.OPEN,
  })
  status: SupportTicketStatus;

  @Column({
    type: 'enum',
    enum: SupportTicketPriority,
    default: SupportTicketPriority.NORMAL,
  })
  priority: SupportTicketPriority;

  @Column({ name: 'last_reply_at', type: 'timestamp', nullable: true })
  lastReplyAt?: Date;

  @Column({ name: 'closed_at', type: 'timestamp', nullable: true })
  closedAt?: Date;

  /** Active staff member responsible for this case (Task 11). */
  @Column({ name: 'assigned_to', type: 'uuid', nullable: true })
  assignedTo?: string;

  @Column({ name: 'escalation_level', type: 'int', default: 0 })
  escalationLevel: number;

  @Column({ name: 'escalated_at', type: 'timestamp', nullable: true })
  escalatedAt?: Date;

  /** Optimistic-concurrency version for staff transitions. */
  @Column({ type: 'int', default: 1 })
  version: number;

  /** First customer-visible staff reply (public-response SLA anchor). */
  @Column({ name: 'first_response_at', type: 'timestamp', nullable: true })
  firstResponseAt?: Date;

  /** Latest customer-visible staff reply. Internal notes never move this. */
  @Column({ name: 'last_public_reply_at', type: 'timestamp', nullable: true })
  lastPublicReplyAt?: Date;

  @OneToMany(() => SupportTicketMessage, (message) => message.ticket)
  messages?: SupportTicketMessage[];
}
