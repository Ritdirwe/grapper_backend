import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

// Mirrors migration 1786400000000 constraints so synchronize-built schemas match.
@Entity('idempotency_records')
@Unique(['scope', 'keyHash'])
export class IdempotencyRecord {
  @PrimaryColumn('uuid') id: string;
  @Column('varchar', { length: 200 }) scope: string;
  /** Hash rather than persist the caller's potentially sensitive header. */
  @Column('varchar', { name: 'key_hash', length: 64 }) keyHash: string;
  @Column('varchar', { name: 'payload_hash', length: 64 }) payloadHash: string;
  @Column('uuid', { name: 'operation_id', unique: true }) operationId: string;
  @Column('timestamptz', { name: 'created_at', default: () => 'CURRENT_TIMESTAMP' }) createdAt: Date;
}
