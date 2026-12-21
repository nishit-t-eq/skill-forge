import { Inject, Injectable } from '@nestjs/common';
import { DEFAULT_INTEGRITY_RULES, sameIntegrityRules, type IntegrityPolicyView, type IntegrityRules } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { currentPolicy, policyHistory, saveNewVersion } from './integrity-policy';

export const POLICY_AUDIT_ACTION = 'integrity_policy.update';

/**
 * Settings → Exam integrity (spec 4.4, Q7.6). One policy per company; saving or resetting creates a new
 * version, audited with the old and new rules. Attempts keep the version they started with.
 */
@Injectable()
export class IntegrityPolicyService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
  ) {}

  async view(actor: Actor): Promise<IntegrityPolicyView> {
    const current = await currentPolicy(this.db, actor.tenantId);
    const history = await policyHistory(this.db, actor.tenantId);
    const by = history.find((h) => h.id === current.id);
    return {
      id: current.id,
      version: current.version,
      createdAt: current.createdAt.toISOString(),
      createdBy: current.createdBy && by?.full_name ? { id: current.createdBy, fullName: by.full_name } : null,
      rules: current.rules,
      isDefault: sameIntegrityRules(current.rules, DEFAULT_INTEGRITY_RULES),
      defaults: DEFAULT_INTEGRITY_RULES,
      history: history.map((h) => ({
        id: h.id,
        version: h.version,
        createdAt: new Date(h.created_at).toISOString(),
        createdBy: h.created_by && h.full_name ? { id: h.created_by, fullName: h.full_name } : null,
      })),
    };
  }

  update(actor: Actor, meta: RequestMeta, rules: IntegrityRules): Promise<IntegrityPolicyView> {
    return this.save(actor, meta, rules, false);
  }

  /** "Reset to defaults": a new version with the spec 6.3 rules. */
  reset(actor: Actor, meta: RequestMeta): Promise<IntegrityPolicyView> {
    return this.save(actor, meta, DEFAULT_INTEGRITY_RULES, true);
  }

  private async save(actor: Actor, meta: RequestMeta, rules: IntegrityRules, reset: boolean): Promise<IntegrityPolicyView> {
    await currentPolicy(this.db, actor.tenantId);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      // Lock the current row so two saves cannot both become the next version.
      await ctx.tx.selectFrom('integrity_policies').select('id').where('tenant_id', '=', actor.tenantId).where('is_current', '=', 1).forUpdate().executeTakeFirst();
      const current = await currentPolicy(ctx.tx, actor.tenantId);
      const saved = await saveNewVersion(ctx.tx, current, rules, actor.userId);
      if (!saved) {
        throw AppError.conflict('POLICY_UNCHANGED', reset ? 'The rules are already the defaults.' : 'Nothing changed. Change a rule before saving.');
      }
      await ctx.audit({
        action: POLICY_AUDIT_ACTION,
        resourceType: 'integrity_policy',
        resourceId: saved.id,
        details: { reset, oldVersion: current.version, newVersion: saved.version, oldRules: current.rules, newRules: saved.rules },
      });
    });
    return this.view(actor);
  }
}
