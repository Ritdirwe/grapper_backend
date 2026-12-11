import { MigrationInterface, QueryRunner } from 'typeorm';

const GRANTS: Array<[string, string[]]> = [
  ['owner', ['ops.admin.waitlist.read', 'ops.admin.waitlist.create', 'ops.admin.waitlist.convert']],
  ['operations', ['ops.admin.waitlist.read', 'ops.admin.waitlist.create', 'ops.admin.waitlist.convert']],
  ['auditor', ['ops.admin.waitlist.read']],
];

export class GrantWaitlistStaffPermissions1797000000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    for (const [roleKey, permissions] of GRANTS) {
      for (const permissionKey of permissions) {
        await queryRunner.query(
          `INSERT INTO staff_role_permissions(role_key, permission_key)
           SELECT $1::varchar, $2::varchar
           WHERE EXISTS (SELECT 1 FROM staff_role_definitions WHERE role_key = $1::varchar)
           ON CONFLICT (role_key, permission_key) DO NOTHING`,
          [roleKey, permissionKey],
        );
      }
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const [roleKey, permissions] of GRANTS) {
      await queryRunner.query(
        `DELETE FROM staff_role_permissions
         WHERE role_key = $1 AND permission_key = ANY($2::varchar[])`,
        [roleKey, permissions],
      );
    }
  }
}
