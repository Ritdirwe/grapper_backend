import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '@common/domain/base-entity';
import { IncidentGroup } from './incident-group.entity';

/** One sanitized occurrence row; raw payloads, headers and secrets never enter. */
@Entity('incident_occurrences')
@Index(['groupId', 'createdAt', 'id'])
export class IncidentOccurrence extends BaseEntity {
  @ManyToOne(() => IncidentGroup, (group) => group.occurrences, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'group_id' })
  group: IncidentGroup;

  @Column({ name: 'group_id', type: 'uuid' })
  groupId: string;

  @Column({ name: 'exception_name', type: 'varchar', length: 200, nullable: true })
  exceptionName?: string;

  @Column({ type: 'text' })
  message: string;

  @Column({ name: 'request_id', type: 'uuid', nullable: true })
  requestId?: string;

  @Column({ type: 'varchar', length: 300, nullable: true })
  path?: string;

  @Column({ name: 'status_code', type: 'int', nullable: true })
  statusCode?: number;
}
