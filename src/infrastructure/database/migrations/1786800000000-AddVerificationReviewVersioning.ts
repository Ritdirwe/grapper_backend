import { MigrationInterface, QueryRunner } from 'typeorm';

/** Reviewer assignment + optimistic version for verification decisions (Task 08). */
export class AddVerificationReviewVersioning1786800000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "verification_requests" ADD COLUMN "version" integer NOT NULL DEFAULT 1',
    );
    await queryRunner.query(
      'ALTER TABLE "verification_requests" ADD COLUMN "assigned_reviewer_id" uuid',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "verification_requests" DROP COLUMN "assigned_reviewer_id"',
    );
    await queryRunner.query('ALTER TABLE "verification_requests" DROP COLUMN "version"');
  }
}
