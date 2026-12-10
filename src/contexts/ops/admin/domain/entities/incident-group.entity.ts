import { Column, Entity, Index, OneToMany } from 'typeorm';
import { BaseEntity } from '@common/domain/base-entity';
import { IncidentOccurrence } from './incident-occurrence.entity';

export type IncidentSeverity = 'warning' | 'error' | 'critical';
export type IncidentStatus = 'open' | 'acknowledged' | 'resolved';

/**
 * Grouped genuine telemetry (Task 28). Occurrences are sanitized before
 * storage; a resolved group reopens when the same fingerprint recurs.
 */
@Entity('incident_groups')
@Index(['status', 'severity', 'lastSeenAt', 'id'])
export class IncidentGroup extends BaseEntity {
  @Column({ type: 'varchar', length: 64, unique: true })
  fingerprint: string;

  @Column({ type: 'varchar', length: 300 })
  title: string;

  @Column({ type: 'varchar', length: 24, default: 'error' })
  severity: IncidentSeverity;

  @Column({ type: 'varchar', length: 24, default: 'open' })
  status: IncidentStatus;

  @Column({ name: 'occurrence_count', type: 'int', default: 0 })
  occurrenceCount: number;

  @Column({ name: 'first_seen_at', type: 'timestamptz' })
  firstSeenAt: Date;

  @Column({ name: 'last_seen_at', type: 'timestamptz' })
  lastSeenAt: Date;

  @Column({ name: 'last_request_id', type: 'uuid', nullable: true })
  lastRequestId?: string;

  @Column({ name: 'acknowledged_by', type: 'uuid', nullable: true })
  acknowledgedBy?: string;

  @Column({ name: 'resolved_by', type: 'uuid', nullable: true })
  resolvedBy?: string;

  @Column({ name: 'resolution_note', type: 'text', nullable: true })
  resolutionNote?: string;

  @OneToMany(() => IncidentOccurrence, (occurrence) => occurrence.group)
  occurrences: IncidentOccurrence[];
}
