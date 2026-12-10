import { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive enum labels for dedicated people transitions (Task 06). Forward-only. */
export class AddPeopleAuditActions1786700000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    for (const action of ['user_strike_added', 'user_strike_removed', 'user_strikes_reset']) {
      await queryRunner.query(`ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS '${action}'`);
    }
  }

  async down(): Promise<void> {
    throw new Error('People audit actions migration is forward-only; preserve audit history');
  }
}
