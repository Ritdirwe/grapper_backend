import {
  Inject, Injectable, NotFoundException, Optional,
  ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { VerificationRequest } from '../../domain/entities/verification-request.entity';
import { StorageService } from '@infrastructure/storage/application/services/storage.service';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';

/** Short-lived staff document access (Task 08). */
export const VERIFICATION_DOCUMENT_TTL_SECONDS = 120;

const ALLOWED_EXTENSIONS: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  heic: 'image/heic',
  heif: 'image/heif',
};

/**
 * Issues signed document access for a verification record.
 *
 * Callers select a document by INDEX only; the storage key is always derived
 * from the stored record after allowlist/origin/key validation. Arbitrary
 * URLs or keys from clients are never proxied or signed. Access is audited
 * (without keys, URLs or credentials) before any URL is handed out.
 */
@Injectable()
export class AdminVerificationDocumentsService {
  constructor(
    @InjectRepository(VerificationRequest)
    private readonly verificationRepository: Repository<VerificationRequest>,
    private readonly source: DataSource,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  /** Origins whose URLs may be resolved back to storage keys. */
  private allowedOrigins(): Set<string> {
    const origins = new Set<string>();
    const candidates = [
      this.config.get<string>('storage.s3.publicUrl'),
      this.config.get<string>('storage.s3.endpoint'),
      this.config.get<string>('storage.local.baseUrl'),
    ];
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        origins.add(new URL(candidate).origin);
      } catch {
        // Misconfigured origin is ignored; resolution fails closed below.
      }
    }
    const bucket = this.config.get<string>('storage.s3.bucket');
    const region = this.config.get<string>('storage.s3.region', 'us-east-1');
    if (bucket) {
      origins.add(`https://${bucket}.s3.${region}.amazonaws.com`);
      origins.add(`https://${bucket}.s3.amazonaws.com`);
      origins.add(`https://s3.${region}.amazonaws.com`);
      origins.add('https://s3.amazonaws.com');
    }
    return origins;
  }

  /**
   * Resolve a stored document reference to a storage key.
   * Accepts bare keys and URLs on allowlisted origins only; strips any
   * legacy query/fragment (e.g. old signed parameters) instead of trusting it.
   */
  resolveStoredKey(stored: string): { key: string; contentType: string } {
    if (typeof stored !== 'string' || !stored.trim() || stored.includes('\0')) {
      throw new NotFoundException('Document not found');
    }
    let key = stored.trim();
    if (/^https?:\/\//i.test(key)) {
      let url: URL;
      try {
        url = new URL(key);
      } catch {
        throw new NotFoundException('Document not found');
      }
      if (!this.allowedOrigins().has(url.origin)) {
        throw new NotFoundException('Document not found');
      }
      key = url.pathname;
      // Path-style S3 URLs embed the bucket as the first segment.
      const bucket = this.config.get<string>('storage.s3.bucket');
      if (bucket && (url.origin === 'https://s3.amazonaws.com' || /\.s3[.-]/.test(url.hostname))) {
        const segments = key.split('/').filter(Boolean);
        if (segments[0] === bucket) key = `/${segments.slice(1).join('/')}`;
      }
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(key);
    } catch {
      throw new NotFoundException('Document not found');
    }
    const normalized = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = normalized.split('/');
    if (
      !normalized ||
      normalized.includes('\0') ||
      segments.some((segment) => segment === '..' || segment === '.')
    ) {
      throw new NotFoundException('Document not found');
    }
    const extension = segments[segments.length - 1].split('.').pop()?.toLowerCase() ?? '';
    const contentType = ALLOWED_EXTENSIONS[extension];
    if (!contentType) {
      throw new UnprocessableEntityException('Document type is not accessible to staff');
    }
    return { key: normalized, contentType };
  }

  async issueAccess(
    verificationId: string,
    index: number,
    actor: { userId: string; requestId?: string },
  ): Promise<{ url: string; expiresInSeconds: number; contentType: string }> {
    if (!this.audit) {
      throw new ServiceUnavailableException('Audited document access is unavailable');
    }
    if (!Number.isInteger(index) || index < 0) {
      throw new NotFoundException('Document not found');
    }
    const verification = await this.verificationRepository.findOne({
      where: { id: verificationId },
    });
    if (!verification) throw new NotFoundException('Verification request not found');
    const stored = verification.documentUrls?.[index];
    if (!stored) throw new NotFoundException('Document not found');
    const { key, contentType } = this.resolveStoredKey(stored);

    // Audit before issuing; a failed audit fails the access closed. The
    // event records only the index/kind — never the key, URL or credentials.
    await this.source.transaction(async (manager) => {
      await this.audit!.write(manager, {
        eventKey: `verification-document:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.DOCUMENT_ACCESSED,
        targetType: 'verification_document',
        targetId: verificationId,
        requestId: actor.requestId,
        metadata: { index, contentType, ownerUserId: verification.userId },
      });
    });

    const url = await this.storage.getUrl(key, VERIFICATION_DOCUMENT_TTL_SECONDS);
    return { url, expiresInSeconds: VERIFICATION_DOCUMENT_TTL_SECONDS, contentType };
  }

}
