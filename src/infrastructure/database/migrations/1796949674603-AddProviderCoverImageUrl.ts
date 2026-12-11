import { MigrationInterface, QueryRunner } from "typeorm";

export class AddProviderCoverImageUrl1796949674603 implements MigrationInterface {
    name = 'AddProviderCoverImageUrl1796949674603'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "provider_profiles" ADD "cover_image_url" character varying`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "provider_profiles" DROP COLUMN "cover_image_url"`);
    }

}
