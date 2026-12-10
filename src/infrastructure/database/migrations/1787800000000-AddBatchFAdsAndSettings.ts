import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Batch F schema (Tasks 23/25):
 * - advertisements: pending-review lifecycle, currency, optimistic version,
 *   review provenance (reviewer/reason/timestamps)
 * - admin_penalty_settings: optimistic version + provenance for hardened saves
 * - admin_general_settings: allowlisted key/value operational settings with
 *   per-key versions (secrets and arbitrary environment edits stay out)
 * - audit_logs: ad review/status actions
 */
export class AddBatchFAdsAndSettings1787800000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "advertisements_status_enum" ADD VALUE IF NOT EXISTS 'pending_review'`,
    );
    await queryRunner.query(
      `ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'ad_reviewed'`,
    );
    await queryRunner.query(
      `ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'ad_status_changed'`,
    );

    await queryRunner.query(`
      ALTER TABLE "advertisements"
        ADD COLUMN "currency" character varying(3) NOT NULL DEFAULT 'NGN',
        ADD COLUMN "version" integer NOT NULL DEFAULT 1,
        ADD COLUMN "review_reason" text,
        ADD COLUMN "reviewed_by" uuid,
        ADD COLUMN "reviewed_at" timestamptz,
        ADD COLUMN "submitted_at" timestamptz;
      CREATE INDEX "IDX_advertisements_status_created" ON "advertisements" ("status", "created_at", "id");
      CREATE INDEX "IDX_advertisements_user_created" ON "advertisements" ("user_id", "created_at", "id");

      ALTER TABLE "admin_penalty_settings"
        ADD COLUMN "version" integer NOT NULL DEFAULT 1,
        ADD COLUMN "updated_by" uuid,
        ADD COLUMN "update_reason" text;

      CREATE TABLE "admin_general_settings" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "created_at" timestamp NOT NULL DEFAULT now(),
        "updated_at" timestamp NOT NULL DEFAULT now(),
        "key" character varying(100) NOT NULL,
        "value" jsonb NOT NULL,
        "version" integer NOT NULL DEFAULT 1,
        "updated_by" uuid,
        "update_reason" text,
        CONSTRAINT "PK_admin_general_settings" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_admin_general_settings_key" UNIQUE ("key")
      );
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE IF EXISTS "admin_general_settings";
      ALTER TABLE "admin_penalty_settings"
        DROP COLUMN IF EXISTS "update_reason",
        DROP COLUMN IF EXISTS "updated_by",
        DROP COLUMN IF EXISTS "version";
      DROP INDEX IF EXISTS "IDX_advertisements_user_created";
      DROP INDEX IF EXISTS "IDX_advertisements_status_created";
      ALTER TABLE "advertisements"
        DROP COLUMN IF EXISTS "submitted_at",
        DROP COLUMN IF EXISTS "reviewed_at",
        DROP COLUMN IF EXISTS "reviewed_by",
        DROP COLUMN IF EXISTS "review_reason",
        DROP COLUMN IF EXISTS "version",
        DROP COLUMN IF EXISTS "currency";
    `);
  }
}
