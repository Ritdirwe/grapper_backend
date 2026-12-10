import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Batch E schema (Tasks 19/21/22):
 * - refunds ledger rows bound to transactions and kernel operations
 * - payouts.version optimistic-claim column
 * - DB-level milestone release uniqueness (partial)
 */
export class AddFinanceOperationsSchema1787500000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "refunds" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "transaction_id" uuid NOT NULL REFERENCES "transactions"("id"),
        "booking_id" uuid,
        "order_id" uuid,
        "dispute_id" uuid,
        "amount" numeric(12,2) NOT NULL,
        "currency" character varying NOT NULL DEFAULT 'NGN',
        "status" character varying(24) NOT NULL DEFAULT 'pending_approval',
        "gateway" character varying(32) NOT NULL,
        "gateway_reference" character varying,
        "operation_id" uuid,
        "requested_by" uuid NOT NULL REFERENCES "users"("id"),
        "approved_by" uuid,
        "reason" text NOT NULL,
        "failure_reason" text,
        "client_request_id" character varying(200),
        "version" integer NOT NULL DEFAULT 1,
        "created_at" timestamp NOT NULL DEFAULT now(),
        "updated_at" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_refunds" PRIMARY KEY ("id")
      );
      CREATE INDEX "IDX_refunds_transaction" ON "refunds" ("transaction_id");
      CREATE INDEX "IDX_refunds_status" ON "refunds" ("status");
      CREATE INDEX "IDX_refunds_operation" ON "refunds" ("operation_id");
      CREATE UNIQUE INDEX "UQ_refunds_client_request" ON "refunds" ("client_request_id") WHERE "client_request_id" IS NOT NULL;

      ALTER TABLE "payouts" ADD COLUMN "version" integer NOT NULL DEFAULT 1;
      ALTER TABLE "payouts" ADD COLUMN "operation_id" uuid;
      CREATE INDEX "IDX_payouts_operation" ON "payouts" ("operation_id");

      CREATE UNIQUE INDEX "UQ_payout_releases_milestone"
        ON "payout_releases" ("source_type", "source_id", "milestone_id")
        WHERE "milestone_id" IS NOT NULL;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX IF EXISTS "UQ_payout_releases_milestone";
      DROP INDEX IF EXISTS "IDX_payouts_operation";
      ALTER TABLE "payouts" DROP COLUMN IF EXISTS "operation_id";
      ALTER TABLE "payouts" DROP COLUMN IF EXISTS "version";
      DROP TABLE IF EXISTS "refunds";
    `);
  }
}
