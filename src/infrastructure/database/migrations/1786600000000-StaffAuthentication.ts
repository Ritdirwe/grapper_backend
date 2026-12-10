import { MigrationInterface, QueryRunner } from 'typeorm';

export class StaffAuthentication1786600000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE staff_mfa_credentials (
        user_id uuid PRIMARY KEY REFERENCES users(id),
        secret_ciphertext text NOT NULL,
        enrolled boolean NOT NULL DEFAULT false,
        last_counter bigint NOT NULL DEFAULT -1,
        recovery_hashes text[] NOT NULL DEFAULT '{}',
        failed_attempts integer NOT NULL DEFAULT 0,
        locked_until timestamptz
      );
      CREATE TABLE staff_sessions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id),
        access_revision integer NOT NULL,
        session_version integer NOT NULL,
        access_generation integer NOT NULL DEFAULT 1 CHECK (access_generation > 0),
        credential_fingerprint varchar(64) NOT NULL CHECK (credential_fingerprint ~ '^[a-f0-9]{64}$'),
        refresh_hash varchar(64) NOT NULL UNIQUE,
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        last_mfa_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX staff_sessions_user_idx ON staff_sessions(user_id);
      CREATE TABLE staff_auth_challenges (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id),
        token_hash varchar(64) NOT NULL UNIQUE,
        credential_fingerprint varchar(64) NOT NULL CHECK (credential_fingerprint ~ '^[a-f0-9]{64}$'),
        kind varchar(20) NOT NULL CHECK (kind IN ('verify', 'enroll')),
        access_revision integer NOT NULL,
        session_version integer NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX staff_challenges_user_idx ON staff_auth_challenges(user_id, created_at);
      CREATE TABLE staff_auth_rate_limits (
        key_hash varchar(64) PRIMARY KEY,
        window_start timestamptz NOT NULL,
        attempts integer NOT NULL
      );
    `);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE staff_auth_rate_limits, staff_auth_challenges, staff_sessions, staff_mfa_credentials');
  }
}
