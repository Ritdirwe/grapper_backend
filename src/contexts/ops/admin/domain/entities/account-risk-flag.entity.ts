import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, CreateDateColumn, UpdateDateColumn } from 'typeorm';
import { User } from '@contexts/identity/domain/entities/user.entity';

export enum AccountRiskFlagType {
  MANUAL_REVIEW = 'manual_review',
  FRAUD_WATCH = 'fraud_watch',
  PAYMENT_RISK = 'payment_risk',
  ABUSE_HISTORY = 'abuse_history',
  OTHER = 'other',
}

export enum AccountRiskFlagStatus {
  OPEN = 'open',
  RESOLVED = 'resolved',
}

/**
 * Staff risk flag on an account. Flags are workflow signals only: resolving
 * a flag never changes strike counts or eligibility implicitly.
 */
@Entity('account_risk_flags')
@Index(['userId'])
@Index(['status'])
@Index(['flagType'])
export class AccountRiskFlag {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { nullable: false })
  @JoinColumn({ name: 'user_id' })
  user: User;

  @Column({ name: 'flag_type', type: 'varchar', length: 40 })
  flagType: AccountRiskFlagType;

  @Column({ type: 'varchar', length: 20, default: AccountRiskFlagStatus.OPEN })
  status: AccountRiskFlagStatus;

  @Column({ type: 'text' })
  reason: string;

  @Column({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy?: string;

  @Column({ name: 'resolved_by', type: 'uuid', nullable: true })
  resolvedBy?: string;

  @Column({ name: 'resolution_notes', type: 'text', nullable: true })
  resolutionNotes?: string;

  @Column({ name: 'resolved_at', type: 'timestamp', nullable: true })
  resolvedAt?: Date;

  @Column({ type: 'int', default: 1 })
  version: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}
