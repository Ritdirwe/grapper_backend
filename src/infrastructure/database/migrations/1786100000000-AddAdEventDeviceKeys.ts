import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAdEventDeviceKeys1786100000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "ad_impressions" ADD COLUMN "device_key" character varying');
    await queryRunner.query('ALTER TABLE "ad_clicks" ADD COLUMN "device_key" character varying');
    await queryRunner.query('CREATE INDEX "IDX_ad_impressions_ad_device_created" ON "ad_impressions" ("ad_id", "device_key", "created_at")');
    await queryRunner.query('CREATE INDEX "IDX_ad_clicks_ad_device_created" ON "ad_clicks" ("ad_id", "device_key", "created_at")');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX "IDX_ad_clicks_ad_device_created"');
    await queryRunner.query('DROP INDEX "IDX_ad_impressions_ad_device_created"');
    await queryRunner.query('ALTER TABLE "ad_clicks" DROP COLUMN "device_key"');
    await queryRunner.query('ALTER TABLE "ad_impressions" DROP COLUMN "device_key"');
  }
}
