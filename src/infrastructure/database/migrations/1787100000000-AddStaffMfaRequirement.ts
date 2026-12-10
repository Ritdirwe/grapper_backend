import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Per-account MFA requirement (Task 05 follow-up). Effective requirement is
 * this flag OR the global STAFF_MFA_REQUIRED configuration. Default false:
 * accounts are required to use MFA only when the global switch or this
 * per-account flag says so.
 */
export class AddStaffMfaRequirement1787100000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "staff_security_state" ADD COLUMN "mfa_required" boolean NOT NULL DEFAULT false',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "staff_security_state" DROP COLUMN "mfa_required"',
    );
  }
}
