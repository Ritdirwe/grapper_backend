import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddWebhookDeliveryReviewColumns1787700000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE payment_webhook_deliveries
        ADD COLUMN IF NOT EXISTS error_message varchar(240),
        ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
        ADD COLUMN IF NOT EXISTS reviewed_by uuid,
        ADD COLUMN IF NOT EXISTS review_note text
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_payment_webhook_deliveries_received_at
      ON payment_webhook_deliveries (received_at DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_payment_webhook_deliveries_reference_suffix
      ON payment_webhook_deliveries (reference_suffix)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX IF EXISTS idx_payment_webhook_deliveries_reference_suffix');
    await queryRunner.query('DROP INDEX IF EXISTS idx_payment_webhook_deliveries_received_at');
    await queryRunner.query(`
      ALTER TABLE payment_webhook_deliveries
        DROP COLUMN IF EXISTS review_note,
        DROP COLUMN IF EXISTS reviewed_by,
        DROP COLUMN IF EXISTS reviewed_at,
        DROP COLUMN IF EXISTS error_message
    `);
  }
}
