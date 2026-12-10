import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export enum StrikeChangeType {
  ADDED = 'added',
  REMOVED = 'removed',
  RESET = 'reset',
  LEGACY_BASELINE = 'legacy_baseline',
}

/**
 * Append-only strike history. The denormalized profiles.strike_count remains
 * the eligibility source of truth (verified && strikeCount < 3); events are
 * the auditable trail behind every change, including the one-time import of
 * pre-existing counts as 'legacy_baseline' rows.
 */
@Entity('strike_events')
@Index(['userId', 'createdAt'])
export class StrikeEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'profile_id', type: 'uuid', nullable: true })
  profileId?: string;

  @Column({ name: 'change_type', type: 'varchar', length: 30 })
  changeType: StrikeChangeType;

  @Column({ type: 'int' })
  delta: number;

  @Column({ name: 'resulting_count', type: 'int' })
  resultingCount: number;

  @Column({ type: 'text', nullable: true })
  reason?: string;

  @Column({ name: 'actor_id', type: 'uuid', nullable: true })
  actorId?: string;

  @Column({ name: 'request_id', type: 'uuid', nullable: true })
  requestId?: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;
}
