import {
  Entity,
  Column,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { BaseEntity } from '@common/domain/base-entity';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { AuditAction } from '../value-objects/reporting-enums.vo';

@Entity('audit_logs')
@Index(['actorId'])
@Index(['action'])
@Index(['createdAt'])
export class AuditLog extends BaseEntity {
  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'actor_id' })
  actor: User | null;

  @Column({ name: 'actor_id', type: 'uuid', nullable: true })
  actorId: string | null;

  @Index('UQ_audit_logs_event_key', { unique: true })
  @Column({ name: 'event_key', type: 'varchar', length: 200, nullable: true })
  eventKey?: string;

  @Index('IDX_audit_logs_request_id')
  @Column({ name: 'request_id', type: 'uuid', nullable: true })
  requestId?: string;

  @Column({
    type: 'enum',
    enum: AuditAction,
  })
  action: AuditAction;

  @Column({ name: 'target_type', nullable: true })
  targetType?: string;

  @Column({ name: 'target_id', nullable: true })
  targetId?: string;

  @Column({ type: 'jsonb', nullable: true })
  metadata?: Record<string, any>;

  @Column({ name: 'ip_address', nullable: true })
  ipAddress?: string;

  @Column({ name: 'user_agent', nullable: true })
  userAgent?: string;
}
