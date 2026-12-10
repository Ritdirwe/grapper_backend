import { Column, Entity, PrimaryColumn } from 'typeorm';

/** Server-derived checker evidence, appended by the staff policy in the approval transaction. */
@Entity('staff_operation_approvals')
export class StaffOperationApproval {
  @PrimaryColumn('uuid', { name: 'operation_id' }) operationId: string;
  @Column('uuid', { name: 'checker_id' }) checkerId: string;
  @Column('uuid', { name: 'session_id' }) sessionId: string;
  @Column('integer', { name: 'access_revision' }) accessRevision: number;
  @Column('integer', { name: 'session_version' }) sessionVersion: number;
  @Column('integer', { name: 'access_generation' }) accessGeneration: number;
  @Column('varchar', { name: 'payload_hash', length: 64 }) payloadHash: string;
  @Column('timestamptz', { name: 'created_at', default: () => 'CURRENT_TIMESTAMP' }) createdAt: Date;
}
