import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Moderation axis separate from lifecycle/visibility state (Task 14):
 * services/posts/comments gain moderation_status (visible/hidden/removed),
 * moderation provenance and an optimistic version. Removed rows remain as
 * auditable tombstones; archived services keep their rows and bookings.
 */
export class AddContentModerationFields1787300000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'content_moderated'`,
    );
    for (const table of ['services', 'posts', 'comments']) {
      await queryRunner.query(`
        ALTER TABLE "${table}"
          ADD COLUMN "moderation_status" character varying NOT NULL DEFAULT 'visible',
          ADD COLUMN "moderated_at" timestamp,
          ADD COLUMN "moderated_by" uuid,
          ADD COLUMN "moderation_reason" text,
          ADD COLUMN "version" integer NOT NULL DEFAULT 1;
        CREATE INDEX "IDX_${table}_moderation_status" ON "${table}" ("moderation_status");
      `);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of ['services', 'posts', 'comments']) {
      await queryRunner.query(`
        DROP INDEX IF EXISTS "IDX_${table}_moderation_status";
        ALTER TABLE "${table}"
          DROP COLUMN "version",
          DROP COLUMN "moderation_reason",
          DROP COLUMN "moderated_by",
          DROP COLUMN "moderated_at",
          DROP COLUMN "moderation_status";
      `);
    }
  }
}
