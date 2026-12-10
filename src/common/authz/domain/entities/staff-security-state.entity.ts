import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** MFA secrets and durable session records belong to Identity, not this access record. */
@Entity('staff_security_state')
export class StaffSecurityStateEntity {
  @PrimaryColumn({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'access_revision', type: 'int', default: 1 })
  accessRevision: number;

  @Column({ name: 'session_version', type: 'int', default: 1 })
  sessionVersion: number;

  @Column({ name: 'mfa_enrolled', type: 'boolean', default: false })
  mfaEnrolled: boolean;

  /** Per-account MFA requirement; effective requirement also honours the global STAFF_MFA_REQUIRED switch. */
  @Column({ name: 'mfa_required', type: 'boolean', default: false })
  mfaRequired: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
