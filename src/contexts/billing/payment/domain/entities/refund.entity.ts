import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, CreateDateColumn, UpdateDateColumn } from 'typeorm';
import { User } from '@contexts/identity/domain/entities/user.entity';
import { Transaction } from './transaction.entity';

export enum RefundStatus {
  PENDING_APPROVAL = 'pending_approval',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  EXECUTING = 'executing',
  SUCCEEDED = 'succeeded',
  FAILED = 'failed',
  UNKNOWN = 'unknown',
}

/**
 * Billing-owned refund ledger row. Money movement happens only through the
 * operation kernel executor; this row mirrors the operation outcome and is
 * the reservation counted against the transaction's refundable remainder.
 */
@Entity('refunds')
@Index(['transactionId'])
@Index(['status'])
@Index(['operationId'])
export class Refund {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'transaction_id', type: 'uuid' })
  transactionId: string;

  @ManyToOne(() => Transaction)
  @JoinColumn({ name: 'transaction_id' })
  transaction: Transaction;

  @Column({ name: 'booking_id', type: 'uuid', nullable: true })
  bookingId?: string;

  @Column({ name: 'order_id', type: 'uuid', nullable: true })
  orderId?: string;

  @Column({ name: 'dispute_id', type: 'uuid', nullable: true })
  disputeId?: string;

  @Column({ type: 'decimal', precision: 12, scale: 2 })
  amount: number;

  @Column({ default: 'NGN' })
  currency: string;

  @Column({ type: 'varchar', length: 24, default: RefundStatus.PENDING_APPROVAL })
  status: RefundStatus;

  @Column({ type: 'varchar', length: 32 })
  gateway: string;

  @Column({ name: 'gateway_reference', type: 'varchar', nullable: true })
  gatewayReference?: string;

  @Column({ name: 'operation_id', type: 'uuid', nullable: true })
  operationId?: string;

  @Column({ name: 'requested_by', type: 'uuid' })
  requestedBy: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'requested_by' })
  requester: User;

  @Column({ name: 'approved_by', type: 'uuid', nullable: true })
  approvedBy?: string;

  @Column({ type: 'text' })
  reason: string;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason?: string;

  /** Client-supplied idempotency key for the original request (replay-safe). */
  @Column({ name: 'client_request_id', type: 'varchar', length: 200, nullable: true })
  clientRequestId?: string;

  @Column({ type: 'int', default: 1 })
  version: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}
