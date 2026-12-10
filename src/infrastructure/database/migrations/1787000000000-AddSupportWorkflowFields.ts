import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Support workflow fields (Task 11): assignment, escalation, optimistic
 * versioning and public-reply SLA anchors, plus additive audit action labels.
 */
export class AddSupportWorkflowFields1787000000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    for (const action of [
      'support_reply',
      'support_note',
      'support_status_changed',
      'support_assigned',
      'support_escalated',
      'support_priority_changed',
    ]) {
      await queryRunner.query(`ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS '${action}'`);
    }
    await queryRunner.query(`
      ALTER TABLE "support_tickets"
        ADD COLUMN "assigned_to" uuid,
        ADD COLUMN "escalation_level" integer NOT NULL DEFAULT 0,
        ADD COLUMN "escalated_at" timestamp,
        ADD COLUMN "version" integer NOT NULL DEFAULT 1,
        ADD COLUMN "first_response_at" timestamp,
        ADD COLUMN "last_public_reply_at" timestamp;
      CREATE INDEX "IDX_support_tickets_assigned" ON "support_tickets" ("assigned_to");
      CREATE INDEX "IDX_support_tickets_status_priority" ON "support_tickets" ("status", "priority");
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_support_tickets_status_priority";
      DROP INDEX IF EXISTS "IDX_support_tickets_assigned";
      ALTER TABLE "support_tickets"
        DROP COLUMN "last_public_reply_at",
        DROP COLUMN "first_response_at",
        DROP COLUMN "version",
        DROP COLUMN "escalated_at",
        DROP COLUMN "escalation_level",
        DROP COLUMN "assigned_to";
    `);
  }
}
