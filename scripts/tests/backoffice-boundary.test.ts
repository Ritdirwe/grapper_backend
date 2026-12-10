import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { Controller, Get, Module, SetMetadata, UseGuards } from '@nestjs/common';
import { APP_GUARD, NestFactory, Reflector } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Permissions } from '../../src/common/decorators/permissions.decorator';
import { PERMISSIONS } from '../../src/common/authz/permissions.enum';
import { BackofficeBoundaryGuard } from '../../src/common/guards/backoffice-boundary.guard';
import { VERIFIED_STAFF_SESSION } from '../../src/shared/contracts/staff-session.contract';
import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../src/common/guards/permissions.guard';
import { RolesGuard } from '../../src/common/guards/roles.guard';
import { STAFF_SESSION_AUTHENTICATOR } from '../../src/shared/contracts/staff-session.contract';
import { PermissionsService } from '../../src/common/authz/application/services/permissions.service';
import { IdentityModule } from '../../src/contexts/identity/identity.module';
import { AdminMeController } from '../../src/contexts/ops/admin/presentation/admin-me.controller';

@Controller('admin/example')
class ExampleAdmin {
  @Permissions(PERMISSIONS.OPS_USER_MANAGEMENT_READ)
  read() {}
  @Permissions(PERMISSIONS.OPS_USER_ROLE_ASSIGN)
  assignBusinessRole() {}
  @SetMetadata('isPublic', true)
  unmappedPublic() {}
  @SetMetadata('staff-permissions', ['ops.support.ticket.read'])
  support() {}
  @SetMetadata('staff-permissions', ['ops.support.ticket.read'])
  @SetMetadata('staff-step-up', true)
  sensitive() {}
}
@Controller('profile')
class OrdinaryProfile {
  @Permissions(PERMISSIONS.IDENTITY_PROFILE_READ_SELF)
  read() {}
}
function context(controller: any, method: string, request: any): any {
  return {
    getClass: () => controller,
    getHandler: () => controller.prototype[method],
    switchToHttp: () => ({ getRequest: () => request }),
  };
}
const staff = {
  userId: 'a-user', roles: ['support'], permissions: ['ops.user-management.read', 'ops.support.ticket.read'],
  accessRevision: 2, sessionVersion: 1, requiresMfa: false,
};

test('ordinary customer/provider routes remain outside the staff boundary', async () => {
  const guard = new BackofficeBoundaryGuard(new Reflector(), {
    authenticateAccessToken: async () => { throw new Error('must not authenticate staff'); },
  });
  assert.equal(await guard.canActivate(context(OrdinaryProfile, 'read', {})), true);
});

test('backoffice denies missing or ordinary tokens and never trusts a JSON marker', async () => {
  const guard = new BackofficeBoundaryGuard(new Reflector(), {
    authenticateAccessToken: async () => { throw new Error('not a staff token'); },
  });
  await assert.rejects(guard.canActivate(context(ExampleAdmin, 'read', {})), /staff session/);
  await assert.rejects(guard.canActivate(context(ExampleAdmin, 'read', {
    headers: { authorization: 'Bearer ordinary-token' }, 'verified-staff-session': true,
  })), /not a staff token/);
});

test('bounded support staff passes without a business-admin role, but cannot assign business roles', async () => {
  const guard = new BackofficeBoundaryGuard(new Reflector(), { authenticateAccessToken: async () => staff });
  const request: any = { headers: { authorization: 'Bearer staff-token' } };
  const ctx = context(ExampleAdmin, 'support', request);
  assert.equal(await guard.canActivate(ctx), true);
  assert.equal(request[VERIFIED_STAFF_SESSION], true);
  assert.deepEqual(request.user, { id: 'a-user' });
  assert.equal(new JwtAuthGuard(new Reflector()).canActivate(ctx), true);
  assert.equal(await new PermissionsGuard(new Reflector(), null as any).canActivate(ctx), true);
  Reflect.defineMetadata('roles', ['admin'], ExampleAdmin);
  assert.equal(await new RolesGuard(new Reflector(), null as any).canActivate(ctx), true);
  await assert.rejects(guard.canActivate(context(ExampleAdmin, 'assignBusinessRole', {
    headers: { authorization: 'Bearer staff-token' },
  })), /bounded staff permission/);
});

test('Public metadata cannot open an unmapped backoffice resource', async () => {
  const guard = new BackofficeBoundaryGuard(new Reflector(), { authenticateAccessToken: async () => staff });
  await assert.rejects(guard.canActivate(context(ExampleAdmin, 'unmappedPublic', {
    headers: { authorization: 'Bearer staff-token' },
  })), /bounded staff permission/);
});

test('enrollment-only sessions cannot pass the backoffice boundary', async () => {
  const guard = new BackofficeBoundaryGuard(new Reflector(), {
    authenticateAccessToken: async () => ({ ...staff, requiresMfa: true }),
  });
  await assert.rejects(guard.canActivate(context(ExampleAdmin, 'read', {
    headers: { authorization: 'Bearer enrollment-only' },
  })), /MFA/);
});

test('sensitive staff routes require recent authoritative MFA, not a newly refreshed access token', async () => {
  let verifiedAt: string | null = null;
  const guard = new BackofficeBoundaryGuard(new Reflector(), {
    authenticateAccessToken: async () => ({ ...staff, mfaVerifiedAt: verifiedAt }),
  });
  const request = () => ({ headers: { authorization: 'Bearer current-session' } });
  for (const timestamp of [null, new Date(Date.now() - 301000).toISOString(), new Date(Date.now() + 60000).toISOString()]) {
    verifiedAt = timestamp;
    await assert.rejects(guard.canActivate(context(ExampleAdmin, 'sensitive', request())), /step-up/);
  }
  verifiedAt = new Date().toISOString();
  assert.equal(await guard.canActivate(context(ExampleAdmin, 'sensitive', request())), true);
});

@Controller('admin/boundary-proof')
@UseGuards(JwtAuthGuard, PermissionsGuard, RolesGuard)
@SetMetadata('roles', ['admin'])
class HttpBoundaryProof {
  @Get()
  @Permissions(PERMISSIONS.OPS_USER_MANAGEMENT_READ)
  read() { return { ok: true }; }
}

@Module({
  controllers: [HttpBoundaryProof, AdminMeController],
  providers: [
    JwtAuthGuard, PermissionsGuard, RolesGuard,
    { provide: PermissionsService, useValue: {
      getUserRoles: () => { throw new Error('Business admin bypass must not run'); },
    } },
    { provide: STAFF_SESSION_AUTHENTICATOR, useValue: {
      authenticateAccessToken: async (token: string) => {
        if (token !== 'verified-mfa-session') throw new Error('denied ordinary JWT');
        return staff;
      },
    } },
    { provide: APP_GUARD, useClass: BackofficeBoundaryGuard },
  ],
})
class HttpBoundaryProofModule {}

test('real Nest/Fastify HTTP boundary enforces staff before legacy guards and bootstraps admin/me', async () => {
  const app = await NestFactory.create<NestFastifyApplication>(
    HttpBoundaryProofModule, new FastifyAdapter(), { logger: false },
  );
  try {
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const server = app.getHttpAdapter().getInstance();
    assert.equal((await server.inject({ method: 'GET', url: '/admin/boundary-proof' })).statusCode, 401);
    const authorized = await server.inject({
      method: 'GET', url: '/admin/boundary-proof',
      headers: { authorization: 'Bearer verified-mfa-session' },
    });
    assert.equal(authorized.statusCode, 200);
    assert.deepEqual(authorized.json(), { ok: true });
    const me = await server.inject({
      method: 'GET', url: '/admin/me',
      headers: { authorization: 'Bearer verified-mfa-session' },
    });
    assert.equal(me.statusCode, 200);
    assert.deepEqual(me.json(), staff);
    // Actual application registration, not just the isolated module above.
    const providers = Reflect.getMetadata('providers', IdentityModule);
    assert.ok(providers.some((provider: any) =>
      provider.provide === APP_GUARD && provider.useClass === BackofficeBoundaryGuard));
  } finally { await app.close(); }
});
