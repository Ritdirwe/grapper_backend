import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '@common/domain/base-entity';

export type AdminExportStatus = 'pending' | 'ready' | 'failed' | 'expired';

/**
 * Bounded, owner-scoped, expiring export artifact (Task 27). Content lives
 * server-side only until expiry; downloads re-check current authorization.
 */
@Entity('admin_export_jobs')
@Index(['requestedBy', 'createdAt', 'id'])
export class AdminExportJob extends BaseEntity {
  @Column({ name: 'requested_by', type: 'uuid' })
  requestedBy: string;

  @Column({ type: 'varchar', length: 50 })
  entity: string;

  @Column({ type: 'varchar', length: 10, default: 'csv' })
  format: string;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  filters: Record<string, unknown>;

  @Column({ type: 'varchar', length: 24, default: 'pending' })
  status: AdminExportStatus;

  @Column({ name: 'row_count', type: 'int', default: 0 })
  rowCount: number;

  @Column({ type: 'boolean', default: false })
  truncated: boolean;

  @Column({ type: 'text', nullable: true })
  content?: string;

  @Column({ type: 'text', nullable: true })
  error?: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  @Column({ name: 'downloaded_at', type: 'timestamptz', nullable: true })
  downloadedAt?: Date;
}
