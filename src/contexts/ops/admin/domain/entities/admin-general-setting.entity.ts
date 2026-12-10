import { Column, Entity, Unique } from 'typeorm';
import { BaseEntity } from '@common/domain/base-entity';

/**
 * Allowlisted operational settings only (key/value with per-key optimistic
 * versioning and provenance). Secrets and arbitrary environment edits are
 * never stored here; the service-level allowlist rejects unknown keys.
 */
@Entity('admin_general_settings')
@Unique(['key'])
export class AdminGeneralSetting extends BaseEntity {
  @Column({ type: 'varchar', length: 100 })
  key: string;

  @Column({ type: 'jsonb' })
  value: unknown;

  @Column({ type: 'int', default: 1 })
  version: number;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy?: string;

  @Column({ name: 'update_reason', type: 'text', nullable: true })
  updateReason?: string;
}
