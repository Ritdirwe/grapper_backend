import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddReviewBookingUniqueness1786000000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'CREATE UNIQUE INDEX "UQ_reviews_user_booking" ON "reviews" ("user_id", "booking_id") WHERE "booking_id" IS NOT NULL',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX "UQ_reviews_user_booking"');
  }
}
