import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { STAFF_PERMISSIONS } from '@common/authz/staff-permissions.catalogue';
import { AdminStaffQueryDto } from '../dto/admin-staff.dto';

@Injectable()
export class StaffManagementReadService {
  constructor(private readonly source: DataSource) {}

  async list(query: AdminStaffQueryDto) {
    // Repeatable-read keeps page counts and rows from different assignment
    // revisions from being mixed by concurrent staff changes.
    return this.source.transaction('REPEATABLE READ', async manager => {
      const [{ total }] = await manager.query(`
        SELECT count(*)::int AS total FROM staff_security_state s
        JOIN users u ON u.id = s.user_id
        WHERE u.status != 'deleted'
          AND EXISTS (SELECT 1 FROM staff_role_assignments a WHERE a.user_id = s.user_id)
      `);
      const data = await manager.query(`
        SELECT u.id AS "userId", u.email, p.full_name AS "fullName", u.phone_number AS "phoneNumber",
          u.status, s.access_revision AS "accessRevision", s.session_version AS "sessionVersion",
          s.mfa_enrolled AS "mfaEnrolled",
          s.mfa_required AS "mfaRequired",
          COALESCE(array_agg(a.role_key ORDER BY a.role_key)
            FILTER (WHERE a.state = 'active'), '{}') AS roles
        FROM staff_security_state s JOIN users u ON u.id = s.user_id
        LEFT JOIN profiles p ON p.user_id = u.id
        JOIN staff_role_assignments a ON a.user_id = s.user_id
        WHERE u.status != 'deleted'
        GROUP BY u.id, u.email, p.full_name, u.phone_number, u.status, s.user_id, s.access_revision, s.session_version, s.mfa_enrolled, s.mfa_required
        ORDER BY u.email ASC, u.id ASC LIMIT $1 OFFSET $2
      `, [query.limit, (query.page - 1) * query.limit]);
      return { data, meta: { page: query.page, limit: query.limit, total,
        totalPages: Math.ceil(total / query.limit) } };
    });
  }

  async roles() {
    return this.source.query(`
      SELECT d.role_key AS "roleKey", d.label, d.access_revision AS "accessRevision",
        COALESCE(array_agg(p.permission_key ORDER BY p.permission_key)
          FILTER (WHERE p.permission_key IS NOT NULL), '{}') AS permissions
      FROM staff_role_definitions d
      LEFT JOIN staff_role_permissions p ON p.role_key = d.role_key
      GROUP BY d.role_key, d.label, d.access_revision ORDER BY d.role_key
    `);
  }

  async permissions() {
    return { permissions: [...STAFF_PERMISSIONS], roles: await this.roles() };
  }
}
