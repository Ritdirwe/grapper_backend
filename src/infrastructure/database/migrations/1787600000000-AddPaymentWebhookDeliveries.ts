import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPaymentWebhookDeliveries1787600000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE payment_webhook_deliveries (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        gateway varchar(24) NOT NULL,
        subject varchar(16) NOT NULL,
        event_type varchar(64),
        reference_suffix varchar(8),
        outcome varchar(16) NOT NULL CHECK (outcome IN ('returned', 'error')),
        received_at timestamptz NOT NULL
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE payment_webhook_deliveries');
  }
}
