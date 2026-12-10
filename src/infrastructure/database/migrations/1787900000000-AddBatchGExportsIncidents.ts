import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Batch G schema (Tasks 27-29):
 * - admin_export_jobs: bounded, expiring, owner-scoped CSV export artifacts
 * - incident_groups / incident_occurrences: genuine sanitized telemetry
 * - audit_logs: export and incident actions
 */
export class AddBatchGExportsIncidents1787900000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'export_created'`,
    );
    await queryRunner.query(
      `ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'export_downloaded'`,
    );
    await queryRunner.query(
      `ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'incident_acknowledged'`,
    );
    await queryRunner.query(
      `ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'incident_resolved'`,
    );
    await queryRunner.query(
      `ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'integration_retry_requested'`,
    );

    await queryRunner.query(`
      CREATE TABLE "admin_export_jobs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "created_at" timestamp NOT NULL DEFAULT now(),
        "updated_at" timestamp NOT NULL DEFAULT now(),
        "requested_by" uuid NOT NULL,
        "entity" character varying(50) NOT NULL,
        "format" character varying(10) NOT NULL DEFAULT 'csv',
        "filters" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "status" character varying(24) NOT NULL DEFAULT 'pending',
        "row_count" integer NOT NULL DEFAULT 0,
        "truncated" boolean NOT NULL DEFAULT false,
        "content" text,
        "error" text,
        "expires_at" timestamptz NOT NULL,
        "downloaded_at" timestamptz,
        CONSTRAINT "PK_admin_export_jobs" PRIMARY KEY ("id")
      );
      CREATE INDEX "IDX_admin_export_jobs_requester" ON "admin_export_jobs" ("requested_by", "created_at", "id");
      CREATE INDEX "IDX_admin_export_jobs_expires" ON "admin_export_jobs" ("expires_at");

      CREATE TABLE "incident_groups" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "created_at" timestamp NOT NULL DEFAULT now(),
        "updated_at" timestamp NOT NULL DEFAULT now(),
        "fingerprint" character varying(64) NOT NULL,
        "title" character varying(300) NOT NULL,
        "severity" character varying(24) NOT NULL DEFAULT 'error',
        "status" character varying(24) NOT NULL DEFAULT 'open',
        "occurrence_count" integer NOT NULL DEFAULT 0,
        "first_seen_at" timestamptz NOT NULL DEFAULT now(),
        "last_seen_at" timestamptz NOT NULL DEFAULT now(),
        "last_request_id" uuid,
        "acknowledged_by" uuid,
        "resolved_by" uuid,
        "resolution_note" text,
        CONSTRAINT "PK_incident_groups" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_incident_groups_fingerprint" UNIQUE ("fingerprint")
      );
      CREATE INDEX "IDX_incident_groups_status_severity" ON "incident_groups" ("status", "severity", "last_seen_at", "id");

      CREATE TABLE "incident_occurrences" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "created_at" timestamp NOT NULL DEFAULT now(),
        "updated_at" timestamp NOT NULL DEFAULT now(),
        "group_id" uuid NOT NULL REFERENCES "incident_groups"("id") ON DELETE CASCADE,
        "exception_name" character varying(200),
        "message" text NOT NULL,
        "request_id" uuid,
        "path" character varying(300),
        "status_code" integer,
        CONSTRAINT "PK_incident_occurrences" PRIMARY KEY ("id")
      );
      CREATE INDEX "IDX_incident_occurrences_group_created" ON "incident_occurrences" ("group_id", "created_at", "id");
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE IF EXISTS "incident_occurrences";
      DROP TABLE IF EXISTS "incident_groups";
      DROP TABLE IF EXISTS "admin_export_jobs";
    `);
  }
}
