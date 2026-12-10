import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

/** Verified receipt identity only. Verification belongs to the owning gateway adapter. */
@Entity('gateway_events')
@Unique(['provider', 'eventIdHash'])
export class GatewayEvent {
  @PrimaryColumn('uuid') id: string;
  @Column('varchar', { length: 100 }) provider: string;
  @Column('varchar', { name: 'event_id_hash', length: 64 }) eventIdHash: string;
  @Column('uuid', { name: 'operation_id' }) operationId: string;
  @Column('varchar', { name: 'payload_hash', length: 64 }) payloadHash: string;
  @Column('timestamptz', { name: 'created_at', default: () => 'CURRENT_TIMESTAMP' }) createdAt: Date;
}
