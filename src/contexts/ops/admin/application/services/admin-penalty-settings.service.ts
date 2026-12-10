import { ConflictException, Inject, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import {
  AdminPenaltySetting,
  ProviderRejectionPenaltyMode,
} from '../../domain/entities/admin-penalty-setting.entity';
import {
  AdminPenaltySettingsResponseDto,
  UpdateAdminPenaltySettingsDto,
} from '../dto/admin-penalty-settings.dto';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';

@Injectable()
export class AdminPenaltySettingsService {
  constructor(
    @InjectRepository(AdminPenaltySetting)
    private readonly settingsRepository: Repository<AdminPenaltySetting>,
    private readonly source: DataSource,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  async getSettings(): Promise<AdminPenaltySettingsResponseDto> {
    const settings = await this.getOrCreateSettings();
    return this.mapToResponse(settings);
  }

  /**
   * Version-checked, reasoned, audited update (Task 25). The penalty policy
   * is separate from general/preview billing settings; changing it applies
   * prospectively through the normal booking flows and never reprices
   * existing financial obligations.
   */
  async updateSettings(
    dto: UpdateAdminPenaltySettingsDto,
    actor: { userId: string; requestId?: string },
  ): Promise<AdminPenaltySettingsResponseDto> {
    await this.source.transaction(async (manager) => {
      const repository = manager.getRepository(AdminPenaltySetting);
      const locked = (await repository.find({
        where: {},
        order: { createdAt: 'ASC' },
        take: 1,
        lock: { mode: 'pessimistic_write' },
      }))[0];
      const settings = locked ?? await this.getOrCreateSettings();
      const currentVersion = settings.version ?? 1;
      if (dto.expectedVersion !== currentVersion) {
        throw new ConflictException(
          `Penalty settings changed since they were loaded (expected version ${dto.expectedVersion}, current ${currentVersion}); reload before retrying`,
        );
      }

      const before = this.mapToResponse(settings);
      const { expectedVersion: _expected, reason, ...fields } = dto;
      Object.assign(settings, fields);
      settings.version = currentVersion + 1;
      settings.updatedBy = actor.userId;
      settings.updateReason = reason;
      await repository.save(settings);

      if (!this.audit) throw new Error('Audit writer is not configured for penalty settings updates');
      await this.audit.write(manager, {
        eventKey: `penalty-settings-update:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.SETTINGS_CHANGED,
        targetType: 'admin_penalty_settings',
        targetId: settings.id,
        requestId: actor.requestId,
        metadata: {
          reason,
          before,
          after: {
            customerCorrectionEnabled: settings.customerCorrectionEnabled,
            customerCorrectionFreeLimit: settings.customerCorrectionFreeLimit,
            customerCorrectionFlatPenalty: settings.customerCorrectionFlatPenalty,
            customerCorrectionPercentPenalty: settings.customerCorrectionPercentPenalty,
            providerEvidenceEnabled: settings.providerEvidenceEnabled,
            providerEvidenceFreeLimit: settings.providerEvidenceFreeLimit,
            providerEvidenceFlatPenalty: settings.providerEvidenceFlatPenalty,
            providerEvidencePercentPenalty: settings.providerEvidencePercentPenalty,
            providerRejectionEnabled: settings.providerRejectionEnabled,
            providerRejectionFlatPenalty: settings.providerRejectionFlatPenalty,
            providerRejectionPercentPenalty: settings.providerRejectionPercentPenalty,
            providerRejectionPenaltyMode: settings.providerRejectionPenaltyMode,
            version: settings.version,
          },
        },
      });
    });
    return this.getSettings();
  }

  async getCurrentSettings(): Promise<AdminPenaltySetting> {
    return this.getOrCreateSettings();
  }

  private async getOrCreateSettings(): Promise<AdminPenaltySetting> {
    let settings = (await this.settingsRepository.find({ order: { createdAt: 'ASC' }, take: 1 }))[0];
    if (!settings) {
      settings = this.settingsRepository.create({
        customerCorrectionEnabled: true,
        customerCorrectionFreeLimit: 3,
        customerCorrectionFlatPenalty: 0,
        customerCorrectionPercentPenalty: 0,
        providerEvidenceEnabled: true,
        providerEvidenceFreeLimit: 3,
        providerEvidenceFlatPenalty: 0,
        providerEvidencePercentPenalty: 0,
        providerRejectionEnabled: true,
        providerRejectionFlatPenalty: 0,
        providerRejectionPercentPenalty: 0,
        providerRejectionPenaltyMode: ProviderRejectionPenaltyMode.ONCE_PER_REJECTION,
        version: 1,
      });
      settings = await this.settingsRepository.save(settings);
    }

    return settings;
  }

  private mapToResponse(settings: AdminPenaltySetting): AdminPenaltySettingsResponseDto {
    return {
      id: settings.id,
      customerCorrectionEnabled: settings.customerCorrectionEnabled,
      customerCorrectionFreeLimit: Number(settings.customerCorrectionFreeLimit || 0),
      customerCorrectionFlatPenalty: Number(settings.customerCorrectionFlatPenalty || 0),
      customerCorrectionPercentPenalty: Number(settings.customerCorrectionPercentPenalty || 0),
      providerEvidenceEnabled: settings.providerEvidenceEnabled,
      providerEvidenceFreeLimit: Number(settings.providerEvidenceFreeLimit || 0),
      providerEvidenceFlatPenalty: Number(settings.providerEvidenceFlatPenalty || 0),
      providerEvidencePercentPenalty: Number(settings.providerEvidencePercentPenalty || 0),
      providerRejectionEnabled: settings.providerRejectionEnabled,
      providerRejectionFlatPenalty: Number(settings.providerRejectionFlatPenalty || 0),
      providerRejectionPercentPenalty: Number(settings.providerRejectionPercentPenalty || 0),
      providerRejectionPenaltyMode: settings.providerRejectionPenaltyMode,
      version: settings.version ?? 1,
      updatedBy: settings.updatedBy,
      updateReason: settings.updateReason,
      createdAt: settings.createdAt,
      updatedAt: settings.updatedAt,
    };
  }
}
