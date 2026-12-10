import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity('staff_sessions')
export class StaffSession {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ name: 'access_revision', type: 'integer' }) accessRevision: number;
  @Column({ name: 'session_version', type: 'integer' }) sessionVersion: number;
  @Column({ name: 'access_generation', type: 'integer', default: 1 }) accessGeneration: number;
  @Column({ name: 'credential_fingerprint', type: 'varchar', length: 64, select: false }) credentialFingerprint: string;
  @Column({ name: 'refresh_hash', type: 'varchar', length: 64, select: false }) refreshHash: string;
  @Column({ name: 'expires_at', type: 'timestamptz' }) expiresAt: Date;
  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true }) revokedAt: Date | null;
  @Column({ name: 'last_mfa_at', type: 'timestamptz', nullable: true }) mfaVerifiedAt: Date | null;
}
