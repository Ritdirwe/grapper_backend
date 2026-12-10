import { MigrationInterface, QueryRunner } from 'typeorm';

export class TransactionalAuditFoundation1786200000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    // Retain every legacy enum label. No table/type replacement or history rewrite.
    for (const action of ['user_activated', 'verification_reviewed', 'document_accessed', 'system_action']) {
      await queryRunner.query(`ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS '${action}'`);
    }
    await queryRunner.query('ALTER TABLE "audit_logs" ALTER COLUMN "actor_id" DROP NOT NULL');
    await queryRunner.query('ALTER TABLE "audit_logs" ADD COLUMN "event_key" character varying(200)');
    await queryRunner.query('ALTER TABLE "audit_logs" ADD COLUMN "request_id" uuid');
    await queryRunner.query('CREATE UNIQUE INDEX "UQ_audit_logs_event_key" ON "audit_logs" ("event_key")');
    await queryRunner.query('CREATE INDEX "IDX_audit_logs_request_id" ON "audit_logs" ("request_id")');
  }

  async down(): Promise<void> {
    // Removing new labels/nullable actors would destroy or invalidate audit history.
    throw new Error('Transactional audit migration is forward-only; preserve audit history');
  }
}
