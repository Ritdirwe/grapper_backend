import { MigrationInterface, QueryRunner } from 'typeorm';

/** Optimistic-concurrency version for staff booking transitions (Task 09). */
export class AddBookingVersion1786900000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "bookings" ADD COLUMN "version" integer NOT NULL DEFAULT 1',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "bookings" DROP COLUMN "version"');
  }
}
