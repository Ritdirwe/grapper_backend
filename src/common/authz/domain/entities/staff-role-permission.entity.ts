import { Entity, PrimaryColumn } from 'typeorm';

@Entity('staff_role_permissions')
export class StaffRolePermissionEntity {
  @PrimaryColumn({ name: 'role_key', type: 'varchar', length: 40 })
  roleKey: string;

  @PrimaryColumn({ name: 'permission_key', type: 'varchar', length: 120 })
  permissionKey: string;
}
