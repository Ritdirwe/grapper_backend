import { MigrationInterface, QueryRunner } from 'typeorm';

export class MakeReviewReviewerIdNullable1796952500000 implements MigrationInterface {
  name = 'MakeReviewReviewerIdNullable1796952500000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'reviews'
            AND column_name = 'reviewer_id'
            AND is_nullable = 'NO'
        ) THEN
          ALTER TABLE "reviews" ALTER COLUMN "reviewer_id" DROP NOT NULL;
        END IF;
      END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'reviews'
            AND column_name = 'reviewer_id'
            AND is_nullable = 'YES'
        ) THEN
          UPDATE "reviews"
          SET "reviewer_id" = "user_id"
          WHERE "reviewer_id" IS NULL AND "user_id" IS NOT NULL;
          ALTER TABLE "reviews" ALTER COLUMN "reviewer_id" SET NOT NULL;
        END IF;
      END $$;
    `);
  }
}
