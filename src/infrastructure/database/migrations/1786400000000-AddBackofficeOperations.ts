import { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive kernel schema only; no existing business rows, grants, or financial state are changed. */
export class AddBackofficeOperations1786400000000 implements MigrationInterface {
  name = 'AddBackofficeOperations1786400000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE admin_operation_requests (
        id uuid PRIMARY KEY,
        kind varchar(100) NOT NULL,
        scope varchar(200) NOT NULL,
        requester_id uuid NOT NULL,
        checker_id uuid,
        target_type varchar(100) NOT NULL,
        target_id uuid NOT NULL,
        target_version integer NOT NULL CHECK (target_version > 0),
        reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 2000),
        payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
        payload_hash varchar(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        status varchar(24) NOT NULL CHECK (status IN
          ('pending_approval','approved','executing','succeeded','rejected','cancelled','failed','unknown','expired')),
        version integer NOT NULL DEFAULT 1 CHECK (version > 0),
        external_reference uuid UNIQUE,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT operation_distinct_checker CHECK (checker_id IS NULL OR checker_id <> requester_id),
        CONSTRAINT operation_requires_checker CHECK (
          status NOT IN ('approved','executing','succeeded','failed','unknown','rejected') OR checker_id IS NOT NULL),
        CONSTRAINT operation_requires_reference CHECK (
          status NOT IN ('executing','succeeded','failed','unknown') OR external_reference IS NOT NULL)
      )
    `);
    await queryRunner.query(`CREATE INDEX operation_status_created_idx ON admin_operation_requests(status, created_at, id)`);
    await queryRunner.query(`CREATE INDEX operation_target_idx ON admin_operation_requests(target_type, target_id)`);
    await queryRunner.query(`
      CREATE TABLE idempotency_records (
        id uuid PRIMARY KEY,
        scope varchar(200) NOT NULL,
        key_hash varchar(64) NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
        payload_hash varchar(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        operation_id uuid NOT NULL UNIQUE REFERENCES admin_operation_requests(id) DEFERRABLE INITIALLY DEFERRED,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT idempotency_scope_key_unique UNIQUE (scope,key_hash)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE outbox_events (
        id uuid PRIMARY KEY,
        operation_id uuid NOT NULL REFERENCES admin_operation_requests(id),
        topic varchar(100) NOT NULL,
        payload jsonb NOT NULL,
        status varchar(24) NOT NULL CHECK (status IN ('pending','leased','delivered','unknown','cancelled')),
        lease_token uuid,
        lease_expires_at timestamptz,
        attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT outbox_operation_topic_unique UNIQUE (operation_id,topic),
        CONSTRAINT outbox_lease_consistent CHECK (
          (status='leased' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
          OR (status<>'leased' AND lease_token IS NULL AND lease_expires_at IS NULL))
      )
    `);
    await queryRunner.query(`CREATE INDEX outbox_pending_idx ON outbox_events(created_at,id) WHERE status='pending'`);
    await queryRunner.query(`CREATE INDEX outbox_lease_idx ON outbox_events(lease_expires_at,id) WHERE status='leased'`);
    await queryRunner.query(`
      CREATE TABLE gateway_events (
        id uuid PRIMARY KEY,
        provider varchar(100) NOT NULL,
        event_id_hash varchar(64) NOT NULL CHECK (event_id_hash ~ '^[0-9a-f]{64}$'),
        operation_id uuid NOT NULL REFERENCES admin_operation_requests(id),
        payload_hash varchar(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT gateway_provider_event_unique UNIQUE (provider,event_id_hash)
      )
    `);
    // A caller cannot silently change a command after approval (or before approval).
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION enforce_admin_operation_immutable_command() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ROW(OLD.kind, OLD.scope, OLD.requester_id, OLD.target_type, OLD.target_id, OLD.target_version,
               OLD.reason, OLD.payload, OLD.payload_hash, OLD.expires_at, OLD.created_at)
           IS DISTINCT FROM
           ROW(NEW.kind, NEW.scope, NEW.requester_id, NEW.target_type, NEW.target_id, NEW.target_version,
               NEW.reason, NEW.payload, NEW.payload_hash, NEW.expires_at, NEW.created_at)
           OR (OLD.checker_id IS NOT NULL AND NEW.checker_id IS DISTINCT FROM OLD.checker_id)
           OR (OLD.external_reference IS NOT NULL AND NEW.external_reference IS DISTINCT FROM OLD.external_reference)
        THEN RAISE EXCEPTION 'Operation command, approval and external reference are immutable';
        END IF;
        RETURN NEW;
      END; $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER admin_operation_immutable_command BEFORE UPDATE ON admin_operation_requests
      FOR EACH ROW EXECUTE FUNCTION enforce_admin_operation_immutable_command()
    `);
    await queryRunner.query(`
      CREATE TABLE staff_operation_approvals (
        operation_id uuid PRIMARY KEY REFERENCES admin_operation_requests(id),
        checker_id uuid NOT NULL,
        session_id uuid NOT NULL,
        access_revision integer NOT NULL CHECK (access_revision > 0),
        session_version integer NOT NULL CHECK (session_version > 0),
        access_generation integer NOT NULL CHECK (access_generation > 0),
        payload_hash varchar(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION reject_staff_approval_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Staff approval evidence is append-only'; END; $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER staff_approval_append_only BEFORE UPDATE OR DELETE ON staff_operation_approvals
      FOR EACH ROW EXECUTE FUNCTION reject_staff_approval_mutation()
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE staff_operation_approvals');
    await queryRunner.query('DROP FUNCTION reject_staff_approval_mutation()');
    await queryRunner.query('DROP TABLE gateway_events');
    await queryRunner.query('DROP TABLE outbox_events');
    await queryRunner.query('DROP TABLE idempotency_records');
    await queryRunner.query('DROP TABLE admin_operation_requests');
    await queryRunner.query('DROP FUNCTION enforce_admin_operation_immutable_command()');
  }
}
