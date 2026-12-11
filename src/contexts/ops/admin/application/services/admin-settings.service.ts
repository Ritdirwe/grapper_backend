import {
  BadRequestException, ConflictException, Inject, Injectable, Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AdminGeneralSetting } from '../../domain/entities/admin-general-setting.entity';
import { AUDIT_WRITE_CONTRACT, AuditWriteContract } from '@shared/contracts/audit-write.contract';
import { AuditAction } from '@contexts/ops/reporting/domain/value-objects/reporting-enums.vo';
import { CURRENCY_EXPONENTS } from '@contexts/billing/payment/domain/services/money.service';

export type GeneralSettingKey =
  | 'ads.review_required'
  | 'support.first_response_sla_hours'
  | 'platform.default_currency'
  | 'staff.mfa_required';

interface SettingDefinition {
  key: GeneralSettingKey;
  defaultValue: unknown;
  validate(value: unknown): void;
  description: string;
}

const SUPPORTED_CURRENCIES = Object.keys(CURRENCY_EXPONENTS);

/**
 * Allowlisted operational settings (Task 25). Only keys with real consumers
 * are listed; unknown keys, secrets and arbitrary environment-style entries
 * are rejected. Each key carries its own optimistic version.
 */
export const GENERAL_SETTING_DEFINITIONS: SettingDefinition[] = [
  {
    key: 'ads.review_required',
    defaultValue: true,
    description: 'When true, advertiser submissions wait in pending_review for staff approval before delivery.',
    validate(value) {
      if (typeof value !== 'boolean') {
        throw new UnprocessableEntityException('ads.review_required must be a boolean');
      }
    },
  },
  {
    key: 'support.first_response_sla_hours',
    defaultValue: 48,
    description: 'Target hours for the first customer-visible support reply; overdue computation lives in the dashboard batch.',
    validate(value) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 336) {
        throw new UnprocessableEntityException('support.first_response_sla_hours must be an integer between 1 and 336');
      }
    },
  },
  {
    key: 'platform.default_currency',
    defaultValue: 'NGN',
    description: 'Default ISO currency for new advertisements when the advertiser does not specify one.',
    validate(value) {
      if (typeof value !== 'string' || !SUPPORTED_CURRENCIES.includes(value.toUpperCase())) {
        throw new UnprocessableEntityException(`platform.default_currency must be one of ${SUPPORTED_CURRENCIES.join(', ')}`);
      }
    },
  },
  {
    key: 'staff.mfa_required',
    defaultValue: true,
    description: 'When true, all staff accounts must complete MFA on sign-in regardless of per-account MFA flags.',
    validate(value) {
      if (typeof value !== 'boolean') {
        throw new UnprocessableEntityException('staff.mfa_required must be a boolean');
      }
    },
  },
];

const DEFINITIONS = new Map(GENERAL_SETTING_DEFINITIONS.map((d) => [d.key, d]));

@Injectable()
export class AdminSettingsService {
  constructor(
    private readonly source: DataSource,
    @InjectRepository(AdminGeneralSetting)
    private readonly settingsRepository: Repository<AdminGeneralSetting>,
    @Optional() @Inject(AUDIT_WRITE_CONTRACT)
    private readonly audit?: AuditWriteContract,
  ) {}

  private definitionFor(key: string): SettingDefinition {
    const definition = DEFINITIONS.get(key as GeneralSettingKey);
    if (!definition) {
      throw new BadRequestException(`Unknown setting key: ${key}. Only allowlisted operational settings can be stored here.`);
    }
    return definition;
  }

  private normalize(definition: SettingDefinition, value: unknown): unknown {
    if (definition.key === 'platform.default_currency') return String(value).toUpperCase();
    return value;
  }

  async getEffective() {
    const rows = await this.settingsRepository.find();
    const byKey = new Map(rows.map((row) => [row.key, row]));
    return GENERAL_SETTING_DEFINITIONS.map((definition) => {
      const row = byKey.get(definition.key);
      return {
        key: definition.key,
        description: definition.description,
        value: row ? row.value : definition.defaultValue,
        defaultValue: definition.defaultValue,
        version: row?.version ?? 0,
        updatedBy: row?.updatedBy ?? null,
        updatedAt: row?.updatedAt ?? null,
        updateReason: row?.updateReason ?? null,
      };
    });
  }

  /** Effective value for a consumer; falls back to the allowlisted default. */
  async getValue(key: GeneralSettingKey): Promise<unknown> {
    const definition = this.definitionFor(key);
    const row = await this.settingsRepository.findOne({ where: { key } });
    return row ? row.value : definition.defaultValue;
  }

  async isAdReviewRequired(): Promise<boolean> {
    return (await this.getValue('ads.review_required')) === true;
  }

  async getDefaultCurrency(): Promise<string> {
    return String(await this.getValue('platform.default_currency')).toUpperCase();
  }

  async update(
    values: Record<string, unknown>,
    expectedVersions: Record<string, number>,
    reason: string,
    actor: { userId: string; requestId?: string },
  ) {
    const keys = Object.keys(values ?? {});
    if (!keys.length) throw new BadRequestException('At least one setting value is required');

    const changes: Array<{ key: string; before: unknown; after: unknown; version: number }> = [];
    await this.source.transaction(async (manager) => {
      const repository = manager.getRepository(AdminGeneralSetting);
      for (const key of keys) {
        const definition = this.definitionFor(key);
        definition.validate(values[key]);
        const value = this.normalize(definition, values[key]);

        const rows = await manager.query(
          'SELECT id, key, value, version FROM admin_general_settings WHERE key = $1 FOR UPDATE',
          [key],
        );
        const existing = rows[0] as AdminGeneralSetting | undefined;
        const currentVersion = existing?.version ?? 0;
        const expected = expectedVersions?.[key];
        if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) {
          throw new BadRequestException(`expectedVersions.${key} is required and must be a non-negative integer`);
        }
        if (expected !== currentVersion) {
          throw new ConflictException(`Setting ${key} changed since it was loaded (expected version ${expected}, current ${currentVersion}); reload before retrying`);
        }

        const entity = existing
          ? await repository.findOne({ where: { id: existing.id }, lock: { mode: 'pessimistic_write' } })
          : repository.create({ key, value, version: 1, updatedBy: actor.userId, updateReason: reason });
        if (existing) {
          if (!entity) throw new ConflictException(`Setting ${key} changed concurrently; reload before retrying`);
          entity.value = value;
          entity.version = currentVersion + 1;
          entity.updatedBy = actor.userId;
          entity.updateReason = reason;
        }
        try {
          await repository.save(entity!);
        } catch (error: any) {
          // Concurrent first-write of the same key loses the unique-key race.
          if (error?.code === '23505') {
            throw new ConflictException(`Setting ${key} was created concurrently; reload before retrying`);
          }
          throw error;
        }
        changes.push({
          key,
          before: existing ? existing.value : definition.defaultValue,
          after: value,
          version: entity!.version,
        });
      }

      if (!this.audit) throw new Error('Audit writer is not configured for settings updates');
      await this.audit.write(manager, {
        eventKey: `general-settings-update:${randomUUID()}`,
        actorId: actor.userId,
        action: AuditAction.SETTINGS_CHANGED,
        targetType: 'admin_general_settings',
        requestId: actor.requestId,
        metadata: { reason, changes },
      });
    });

    return this.getEffective();
  }
}
