import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { OperationStatus } from '../operation-rules';

@Entity('admin_operation_requests')
export class AdminOperationRequest {
  @PrimaryColumn('uuid') id: string;
  @Column('varchar', { length: 100 }) kind: string;
  @Column('varchar', { length: 200 }) scope: string;
  @Column('uuid', { name: 'requester_id' }) requesterId: string;
  @Column('uuid', { name: 'checker_id', nullable: true }) checkerId: string | null;
  @Column('varchar', { name: 'target_type', length: 100 }) targetType: string;
  @Column('uuid', { name: 'target_id' }) targetId: string;
  @Column('integer', { name: 'target_version' }) targetVersion: number;
  @Column('text') reason: string;
  /** Owning handlers must supply an allowlisted, non-secret command DTO, never a gateway response. */
  @Column('jsonb') payload: Record<string, unknown>;
  @Column('varchar', { name: 'payload_hash', length: 64 }) payloadHash: string;
  @Column('varchar', { length: 24 }) status: OperationStatus;
  @Column('integer', { default: 1 }) version: number;
  @Column('uuid', { name: 'external_reference', nullable: true }) externalReference: string | null;
  @Column('timestamptz', { name: 'expires_at' }) expiresAt: Date;
  @Column('timestamptz', { name: 'created_at', default: () => 'CURRENT_TIMESTAMP' }) createdAt: Date;
  @Column('timestamptz', { name: 'updated_at', default: () => 'CURRENT_TIMESTAMP' }) updatedAt: Date;
}
