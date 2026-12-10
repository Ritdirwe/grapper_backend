import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

export type OutboxStatus = 'pending' | 'leased' | 'delivered' | 'unknown' | 'cancelled';

@Entity('outbox_events')
@Unique(['operationId', 'topic'])
export class OutboxEvent {
  @PrimaryColumn('uuid') id: string;
  @Column('uuid', { name: 'operation_id' }) operationId: string;
  @Column('varchar', { length: 100 }) topic: string;
  /** References only; execution payload is the immutable operation, not copied gateway data. */
  @Column('jsonb') payload: { operationId: string; externalReference: string };
  @Column('varchar', { length: 24 }) status: OutboxStatus;
  @Column('uuid', { name: 'lease_token', nullable: true }) leaseToken: string | null;
  @Column('timestamptz', { name: 'lease_expires_at', nullable: true }) leaseExpiresAt: Date | null;
  @Column('integer', { default: 0 }) attempts: number;
  @Column('timestamptz', { name: 'created_at', default: () => 'CURRENT_TIMESTAMP' }) createdAt: Date;
  @Column('timestamptz', { name: 'updated_at', default: () => 'CURRENT_TIMESTAMP' }) updatedAt: Date;
}
