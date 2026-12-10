import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Report compare-and-set versioning + review moderation tombstones (Task 13).
 * Canonical review model is marketplace/reviews Review (matches live schema);
 * removed reviews stay as tombstone rows, excluded from public reads/aggregates.
 */
export class AddModerationVersioningAndReviewTombstones1787200000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    for (const action of ['report_resolved', 'report_dismissed', 'review_moderated']) {
      await queryRunner.query(`ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS '${action}'`);
    }
    await queryRunner.query(`
      ALTER TABLE "moderation_reports"
        ADD COLUMN "version" integer NOT NULL DEFAULT 1;
      ALTER TABLE "reviews"
        ADD COLUMN "moderation_status" character varying NOT NULL DEFAULT 'visible',
        ADD COLUMN "moderated_at" timestamp,
        ADD COLUMN "moderated_by" uuid,
        ADD COLUMN "moderation_reason" text,
        ADD COLUMN "version" integer NOT NULL DEFAULT 1;
      CREATE INDEX "IDX_reviews_moderation_status" ON "reviews" ("moderation_status");
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_reviews_moderation_status";
      ALTER TABLE "reviews"
        DROP COLUMN "version",
        DROP COLUMN "moderation_reason",
        DROP COLUMN "moderated_by",
        DROP COLUMN "moderated_at",
        DROP COLUMN "moderation_status";
      ALTER TABLE "moderation_reports" DROP COLUMN "version";
    `);
  }
}
