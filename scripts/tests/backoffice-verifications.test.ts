import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import {
  AdminVerificationDocumentsService,
  VERIFICATION_DOCUMENT_TTL_SECONDS,
} from '../../src/contexts/identity/user-management/application/services/admin-verification-documents.service';
import { AdminUserService } from '../../src/contexts/identity/user-management/application/services/admin-user.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';
import { VerificationStatus } from '../../src/contexts/identity/user-management/domain/value-objects/user-enums.vo';

class FakeConfig {
  private values: Record<string, unknown> = {
    'storage.s3.bucket': 'grapper-docs',
    'storage.s3.region': 'eu-west-1',
    'storage.s3.publicUrl': 'https://cdn.example.com',
    'storage.local.baseUrl': 'http://localhost:3001/uploads',
  };
  get(key: string, fallback?: unknown) {
    return this.values[key] ?? fallback;
  }
}

class FakeStorage {
  calls: Array<{ path: string; expiresInSeconds?: number }> = [];
  async getUrl(path: string, expiresInSeconds?: number) {
    this.calls.push({ path, expiresInSeconds });
    return `https://signed.example/${path}?sig=fake`;
  }
}

test('PostgreSQL verification documents: allowlisted resolution, signed access audit, versioned decisions', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([
    User, RefreshToken, Profile, ProviderProfile, VerificationRequest, AuditLog,
  ]);
  try {
    await source.synchronize(true);
    const userRepo = source.getRepository(User);
    const profileRepo = source.getRepository(Profile);
    const verificationRepo = source.getRepository(VerificationRequest);
    const audit = new AuditWriterService();
    const users = new AdminUserService(
      userRepo, profileRepo, verificationRepo,
      { getUserRoleAssignments: async () => [] } as any,
      source, audit,
    );
    const storage = new FakeStorage();
    const documents = new AdminVerificationDocumentsService(
      verificationRepo, source, storage as any, new FakeConfig() as any, audit,
    );

    const owner = await userRepo.save(userRepo.create({
      email: 'owner@example.com', passwordHash: 'x', role: UserRole.ADMIN,
      status: UserStatus.ACTIVE, emailVerified: true,
    }));
    const subject = await userRepo.save(userRepo.create({
      email: 'subject@example.com', passwordHash: 'x', role: UserRole.PROVIDER,
      status: UserStatus.ACTIVE, emailVerified: true,
    }));
    const profile = await profileRepo.save(profileRepo.create({ userId: subject.id, fullName: 'Subject' }));
    const verification = await verificationRepo.save(verificationRepo.create({
      userId: subject.id,
      profileId: profile.id,
      status: VerificationStatus.PENDING,
      credentialType: 'passport',
      documentUrls: [
        `verifications/${subject.id}/passport.jpg`,
        'https://cdn.example.com/verifications/other/id.pdf?X-Amz-Signature=legacy-secret',
        'https://evil.example.com/verifications/steal.jpg',
        `../outside/secret.jpg`,
        'verifications/x/payload.exe',
      ],
    }));

    // --- Key resolution ------------------------------------------------------
    assert.deepEqual(documents.resolveStoredKey(verification.documentUrls![0]), {
      key: `verifications/${subject.id}/passport.jpg`, contentType: 'image/jpeg',
    });
    assert.equal(
      documents.resolveStoredKey(verification.documentUrls![1]).key,
      'verifications/other/id.pdf',
      'legacy signed query params are stripped, never trusted',
    );
    assert.throws(() => documents.resolveStoredKey(verification.documentUrls![2]), /not found/i);
    assert.throws(() => documents.resolveStoredKey(verification.documentUrls![3]), /not found/i);
    assert.throws(() => documents.resolveStoredKey(verification.documentUrls![4]), /not accessible/i);

    // --- Signed access + audit -------------------------------------------------
    const auditCount = async () =>
      (await source.query('SELECT count(*)::int AS c FROM audit_logs'))[0].c;
    const before = await auditCount();
    const access = await documents.issueAccess(verification.id, 0, { userId: owner.id, requestId: randomUUID() });
    assert.equal(access.expiresInSeconds, VERIFICATION_DOCUMENT_TTL_SECONDS);
    assert.equal(access.contentType, 'image/jpeg');
    assert.deepEqual(storage.calls, [{
      path: `verifications/${subject.id}/passport.jpg`,
      expiresInSeconds: VERIFICATION_DOCUMENT_TTL_SECONDS,
    }]);
    assert.equal(await auditCount(), before + 1);
    const [event] = await source.query(
      `SELECT action, metadata FROM audit_logs WHERE target_type = 'verification_document'`,
    );
    assert.equal(event.action, 'document_accessed');
    const metadataJson = JSON.stringify(event.metadata);
    assert.ok(!metadataJson.includes('signed.example'), 'audit never records signed URLs');
    assert.ok(!metadataJson.includes('passport.jpg'), 'audit never records storage keys');

    // Out-of-range index and evil-origin document issue nothing and write no audit.
    const callsBefore = storage.calls.length;
    await assert.rejects(
      documents.issueAccess(verification.id, 99, { userId: owner.id }),
      (error: any) => error.getStatus() === 404,
    );
    await assert.rejects(
      documents.issueAccess(verification.id, 2, { userId: owner.id }),
      (error: any) => error.getStatus() === 404,
    );
    assert.equal(storage.calls.length, callsBefore);
    assert.equal(await auditCount(), before + 1);

    // --- Assignment + versioned decisions ---------------------------------------
    const otherReviewer = randomUUID();
    await assert.rejects(
      users.reviewVerification(verification.id, otherReviewer, {
        status: VerificationStatus.VERIFIED, expectedVersion: 99,
      }),
      (error: any) => error.getStatus() === 409,
    );
    const assigned = await users.assignReviewer(
      verification.id, { reviewerUserId: owner.id, expectedVersion: 1 }, owner.id,
    );
    assert.equal(assigned.version, 2);
    assert.equal(assigned.assignedReviewerId, owner.id);
    assert.equal(assigned.documentCount, 5);
    assert.ok(!('documentUrls' in assigned), 'raw document URLs are never serialized');

    await assert.rejects(
      users.reviewVerification(verification.id, otherReviewer, {
        status: VerificationStatus.VERIFIED, expectedVersion: 2,
      }),
      (error: any) => error.getStatus() === 403,
    );
    await assert.rejects(
      users.reviewVerification(verification.id, owner.id, {
        status: VerificationStatus.REJECTED, expectedVersion: 2,
      }),
      (error: any) => error.getStatus() === 400,
    );

    // Simultaneous decisions on the same version: exactly one wins.
    const outcomes = await Promise.allSettled([
      users.reviewVerification(verification.id, owner.id, {
        status: VerificationStatus.VERIFIED, expectedVersion: 2,
      }),
      users.reviewVerification(verification.id, owner.id, {
        status: VerificationStatus.REJECTED, expectedVersion: 2, reviewNote: 'Blurry',
      }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0].reason as any).getStatus(), 409);

    const stored = await verificationRepo.findOne({ where: { id: verification.id } });
    assert.equal(stored!.version, 3);
    const syncedProfile = await profileRepo.findOne({ where: { id: profile.id } });
    assert.equal(syncedProfile!.verificationStatus, stored!.status);

    const decisions = await source.query(
      `SELECT count(*)::int AS c FROM audit_logs WHERE target_type = 'verification_request' AND action = 'verification_reviewed'`,
    );
    assert.equal(decisions[0].c, 2, 'one assignment + one decision audit; conflicts write none');
  } finally {
    await source.destroy();
  }
});
