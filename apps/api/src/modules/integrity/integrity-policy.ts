import { DEFAULT_INTEGRITY_RULES, parseIntegrityRules, sameIntegrityRules, type IntegrityRules } from '@skillforge/shared';
import type { Kysely } from 'kysely';
import { clock } from '../../common/clock';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';

/**
 * Versioned exam integrity policy per company (ADR-024, Q7.6). Plain functions, so the worker (which
 * runs without Nest) scores attempts with the same code as the API.
 */

export interface PolicyRow {
  id: string;
  tenantId: string;
  version: number;
  rules: IntegrityRules;
  createdAt: Date;
  createdBy: string | null;
}

export const POLICY_NAME = 'Exam integrity rules';

const isDuplicate = (err: unknown) => (err as { code?: string } | null)?.code === 'ER_DUP_ENTRY';

const toRow = (r: { id: string; tenant_id: string; version: number; rules: unknown; created_at: Date; created_by: string | null }): PolicyRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  version: r.version,
  rules: parseIntegrityRules(r.rules),
  createdAt: new Date(r.created_at),
  createdBy: r.created_by,
});

const COLUMNS = ['id', 'tenant_id', 'version', 'rules', 'created_at', 'created_by'] as const;

/**
 * The company's current policy. A company created after migration 0017 has none yet: version 1 with the
 * spec 6.3 rules is written on first use (the unique keys make two simultaneous first uses safe).
 */
export async function currentPolicy(db: Kysely<Database>, tenantId: string): Promise<PolicyRow> {
  const find = () => db.selectFrom('integrity_policies').select(COLUMNS).where('tenant_id', '=', tenantId).where('is_current', '=', 1).executeTakeFirst();
  const row = await find();
  if (row) return toRow(row);
  try {
    await db
      .insertInto('integrity_policies')
      .values({ id: newId(), tenant_id: tenantId, version: 1, name: POLICY_NAME, rules: JSON.stringify(DEFAULT_INTEGRITY_RULES), is_default: 1, is_current: 1, created_at: clock.now() })
      .execute();
  } catch (err) {
    if (!isDuplicate(err)) throw err;
  }
  const again = await find();
  if (!again) throw new Error(`No integrity policy for company ${tenantId}`);
  return toRow(again);
}

/** One version, by id (an attempt is always scored with the version it started with). */
export async function policyById(db: Kysely<Database>, id: string): Promise<PolicyRow | null> {
  const row = await db.selectFrom('integrity_policies').select(COLUMNS).where('id', '=', id).executeTakeFirst();
  return row ? toRow(row) : null;
}

/** Every version of the company's policy, newest first. */
export async function policyHistory(db: Kysely<Database>, tenantId: string) {
  return db
    .selectFrom('integrity_policies as p')
    .leftJoin('users as u', 'u.id', 'p.created_by')
    .select(['p.id', 'p.version', 'p.created_at', 'p.created_by', 'u.full_name'])
    .where('p.tenant_id', '=', tenantId)
    .orderBy('p.version', 'desc')
    .execute();
}

/**
 * Saves rules as a new current version. The caller holds the transaction and has locked the current row.
 * Returns null when the rules equal the current ones (nothing to save).
 */
export async function saveNewVersion(tx: Kysely<Database>, current: PolicyRow, rules: IntegrityRules, userId: string): Promise<PolicyRow | null> {
  if (sameIntegrityRules(current.rules, rules)) return null;
  const id = newId();
  const now = clock.now();
  await tx.updateTable('integrity_policies').set({ is_current: null }).where('id', '=', current.id).execute();
  await tx
    .insertInto('integrity_policies')
    .values({
      id,
      tenant_id: current.tenantId,
      version: current.version + 1,
      name: POLICY_NAME,
      rules: JSON.stringify(rules),
      is_default: sameIntegrityRules(rules, DEFAULT_INTEGRITY_RULES) ? 1 : 0,
      is_current: 1,
      created_by: userId,
      created_at: now,
    })
    .execute();
  return { id, tenantId: current.tenantId, version: current.version + 1, rules, createdAt: now, createdBy: userId };
}
