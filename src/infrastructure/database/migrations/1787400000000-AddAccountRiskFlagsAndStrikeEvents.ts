import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Account risk flags + append-only strike events (Task 15).
 * Existing profiles.strike_count values are imported once as
 * 'legacy_baseline' events; the denormalized count remains the eligibility
 * source of truth (verified && strikeCount < 3), events are the audit trail.
 */
export class AddAccountRiskFlagsAndStrikeEvents1787400000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    for (const action of ['account_flag_created', 'account_flag_resolved']) {
      await queryRunner.query(`ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS '${action}'`);
    }
    await queryRunner.query(`
      CREATE TABLE "account_risk_flags" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "user_id" uuid NOT NULL REFERENCES "users"("id"),
        "flag_type" character varying(40) NOT NULL,
        "status" character varying(20) NOT NULL DEFAULT 'open',
        "reason" text NOT NULL,
        "created_by" uuid REFERENCES "users"("id"),
        "resolved_by" uuid REFERENCES "users"("id"),
        "resolution_notes" text,
        "resolved_at" timestamp,
        "version" integer NOT NULL DEFAULT 1,
        "created_at" timestamp NOT NULL DEFAULT now(),
        "updated_at" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_account_risk_flags" PRIMARY KEY ("id")
      );
      CREATE INDEX "IDX_account_risk_flags_user" ON "account_risk_flags" ("user_id");
      CREATE INDEX "IDX_account_risk_flags_status" ON "account_risk_flags" ("status");
      CREATE INDEX "IDX_account_risk_flags_type" ON "account_risk_flags" ("flag_type");

      CREATE TABLE "strike_events" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "user_id" uuid NOT NULL REFERENCES "users"("id"),
        "profile_id" uuid,
        "change_type" character varying(30) NOT NULL,
        "delta" integer NOT NULL,
        "resulting_count" integer NOT NULL,
        "reason" text,
        "actor_id" uuid,
        "request_id" uuid,
        "created_at" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_strike_events" PRIMARY KEY ("id")
      );
      CREATE INDEX "IDX_strike_events_user_created" ON "strike_events" ("user_id", "created_at");

      INSERT INTO "strike_events" ("user_id", "profile_id", "change_type", "delta", "resulting_count", "reason", "actor_id")
      SELECT "user_id", "id", 'legacy_baseline', "strike_count", "strike_count",
             'Legacy baseline imported from profiles.strike_count', NULL
      FROM "profiles"
      WHERE "strike_count" > 0;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE IF EXISTS "strike_events";
      DROP TABLE IF EXISTS "account_risk_flags";
    `);
  }
}
