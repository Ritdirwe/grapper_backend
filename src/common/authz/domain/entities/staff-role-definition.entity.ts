import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('staff_role_definitions')
export class StaffRoleDefinitionEntity {
  @PrimaryColumn({ name: 'role_key', type: 'varchar', length: 40 })
  roleKey: string;

  @Column({ type: 'varchar', length: 100 })
  label: string;

  @Column({ name: 'access_revision', type: 'int', default: 1 })
  accessRevision: number;
}
