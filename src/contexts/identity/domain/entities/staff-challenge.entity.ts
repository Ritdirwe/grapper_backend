import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity('staff_auth_challenges')
export class StaffChallenge {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ name: 'token_hash', type: 'varchar', length: 64, select: false }) tokenHash: string;
  @Column({ name: 'credential_fingerprint', type: 'varchar', length: 64, select: false }) credentialFingerprint: string;
  @Column({ type: 'varchar', length: 20 }) kind: string;
  @Column({ name: 'access_revision', type: 'integer' }) accessRevision: number;
  @Column({ name: 'session_version', type: 'integer' }) sessionVersion: number;
  @Column({ type: 'integer', default: 0 }) attempts: number;
  @Column({ name: 'expires_at', type: 'timestamptz' }) expiresAt: Date;
  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true }) consumedAt: Date | null;
}
