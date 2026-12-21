import { z } from 'zod';
import {
  countPeopleImport,
  planPeopleImport,
  type PeopleImportAction,
  type PeopleImportChange,
  type PeopleImportExistingUser,
  type PeopleImportInputRow,
  type PeopleImportRowPlan,
  type PeopleImportWrite,
} from './people-import';
import { DEFAULT_WORK_WEEK } from './matrix';

/**
 * Google Directory sync (ADR-027, master spec 9.2). Off unless an admin turns it on in the settings
 * file. Pure rules shared by the API (which decides) and the web app (labels). The planning reuses
 * the people import rules (ADR-020): matching by email, a missing value keeps the current one, and
 * roles, passwords and sign-in state never change.
 */

/** One person as read from the Google directory, reduced to what SkillForge uses. */
export interface DirectoryPerson {
  /** Google's id for the account; the same value Google sign-in calls `sub`. */
  googleId: string;
  email: string;
  fullName: string;
  orgUnitPath: string;
  jobTitle: string | null;
  managerEmail: string | null;
  /** Suspended or archived in Google: treated as not in the directory. */
  suspended: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Reads one user object of the Admin SDK Directory API (`users.list`, projection full). The manager
 * comes from a custom schema field named `managerEmail` (any schema), else Google's own "manager"
 * relation. The job title comes from the primary organization entry. Returns null for an entry
 * without an id or a primary email.
 */
export function directoryPersonFromGoogle(raw: unknown): DirectoryPerson | null {
  const u = obj(raw);
  if (!u) return null;
  const googleId = str(u.id);
  const email = str(u.primaryEmail)?.toLowerCase() ?? null;
  if (!googleId || !email) return null;
  const name = obj(u.name);
  const fullName =
    str(name?.fullName) ?? ([str(name?.givenName), str(name?.familyName)].filter(Boolean).join(' ') || email.split('@')[0]!);
  const orgs = arr(u.organizations).map(obj).filter((o): o is Record<string, unknown> => o !== null);
  const org = orgs.find((o) => o.primary === true) ?? orgs[0];
  let managerEmail: string | null = null;
  for (const schema of Object.values(obj(u.customSchemas) ?? {})) {
    const value = str(obj(schema)?.managerEmail);
    if (value) {
      managerEmail = value.toLowerCase();
      break;
    }
  }
  if (!managerEmail) {
    const rel = arr(u.relations).map(obj).find((r) => r?.type === 'manager');
    managerEmail = str(rel?.value)?.toLowerCase() ?? null;
  }
  return {
    googleId,
    email,
    fullName,
    orgUnitPath: normalizeOrgUnitPath(str(u.orgUnitPath) ?? '/'),
    jobTitle: str(org?.title),
    managerEmail,
    suspended: u.suspended === true || u.archived === true,
  };
}

/** "/Engineering/QA/" and "engineering/qa" both become "/Engineering/QA" (letter case kept). */
export function normalizeOrgUnitPath(path: string): string {
  const parts = path.split('/').map((p) => p.trim()).filter(Boolean);
  return `/${parts.join('/')}`;
}

/** Reads GOOGLE_DIRECTORY_ORG_UNITS: comma-separated paths. Empty means the whole directory. */
export function parseOrgUnitList(text: string | undefined | null): string[] {
  if (!text) return [];
  return [...new Set(text.split(',').map((p) => p.trim()).filter(Boolean).map(normalizeOrgUnitPath))];
}

/** True when `path` is one of `units` or under one of them (letter case ignored). No units: everything. */
export function inOrgUnits(path: string, units: readonly string[]): boolean {
  if (units.length === 0) return true;
  const p = normalizeOrgUnitPath(path).toLowerCase();
  return units.some((unit) => {
    const u = normalizeOrgUnitPath(unit).toLowerCase();
    return u === '/' || p === u || p.startsWith(`${u}/`);
  });
}

export interface DirectoryDepartment {
  id: string;
  name: string;
  orgUnitPath: string | null;
}

/** The department linked to this org unit, or to the nearest org unit above it. */
export function departmentForOrgUnit(path: string, departments: readonly DirectoryDepartment[]): DirectoryDepartment | null {
  const byPath = new Map<string, DirectoryDepartment>();
  for (const d of departments) if (d.orgUnitPath) byPath.set(normalizeOrgUnitPath(d.orgUnitPath).toLowerCase(), d);
  let cur = normalizeOrgUnitPath(path);
  for (;;) {
    const hit = byPath.get(cur.toLowerCase());
    if (hit) return hit;
    if (cur === '/') return null;
    cur = cur.slice(0, cur.lastIndexOf('/')) || '/';
  }
}

// ---------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------

export interface DirectorySyncExistingUser extends Omit<PeopleImportExistingUser, 'week'> {
  googleSub: string | null;
  /** Holds the Super Admin role: never offboarded by the sync. */
  superAdmin: boolean;
}

export interface DirectorySyncContext {
  primaryDomain: string;
  /** Only people in these org units are added or updated. Empty: everyone. */
  orgUnits: string[];
  /** GOOGLE_DIRECTORY_OFFBOARD_MISSING. Off: people missing from the directory are only listed. */
  offboardMissing: boolean;
  users: DirectorySyncExistingUser[];
  departments: DirectoryDepartment[];
}

export type DirectorySyncField = PeopleImportChange['field'] | 'googleAccount';

export interface DirectorySyncChange {
  field: DirectorySyncField;
  label: string;
  from: string | null;
  to: string | null;
}

/** ERROR rows are skipped: everyone else is still synced. */
export interface DirectorySyncRow {
  email: string;
  fullName: string;
  orgUnitPath: string;
  action: PeopleImportAction;
  changes: DirectorySyncChange[];
  errors: string[];
  warnings: string[];
}

export interface DirectorySyncWrite extends PeopleImportWrite {
  /** Google account id to store; only when the person has none yet. */
  googleSub?: string;
}

export interface DirectorySyncRowPlan extends DirectorySyncRow {
  write: DirectorySyncWrite | null;
}

export type DirectoryLeaverReason = 'NOT_IN_DIRECTORY' | 'SUSPENDED_IN_GOOGLE';
/** OFFBOARD: will be offboarded on apply. LIST_ONLY: offboarding is off. PROTECTED: a Super Admin, never offboarded. */
export type DirectoryLeaverAction = 'OFFBOARD' | 'LIST_ONLY' | 'PROTECTED';

export interface DirectoryLeaver {
  userId: string;
  email: string;
  fullName: string;
  reason: DirectoryLeaverReason;
  action: DirectoryLeaverAction;
}

export interface DirectoryUnlinkedOrgUnit {
  orgUnitPath: string;
  people: number;
}

export interface DirectorySyncPlan {
  rows: DirectorySyncRowPlan[];
  leavers: DirectoryLeaver[];
  /** Org units with people but no linked department (their department stays as it is). */
  unlinkedOrgUnits: DirectoryUnlinkedOrgUnit[];
}

export interface DirectorySyncCounts {
  /** People in the chosen org units (not suspended in Google). */
  total: number;
  new: number;
  update: number;
  unchanged: number;
  /** Rows skipped because of an error. */
  error: number;
  /** People in SkillForge but not in the directory (or suspended there). */
  missing: number;
  /** Of those, how many applying would offboard. */
  offboard: number;
}

const lower = (s: string) => s.toLowerCase();

export const LEAVER_REASON_LABELS: Record<DirectoryLeaverReason, string> = {
  NOT_IN_DIRECTORY: 'Not in the Google directory',
  SUSPENDED_IN_GOOGLE: 'Suspended in Google',
};

/**
 * Works out what a sync would do. Uses the people import rules for each person (ADR-020); rows with
 * an error are skipped and the rest are planned again without them, so one bad entry in the
 * directory never blocks everyone else. A manager who cannot be used is left out with a warning
 * instead of skipping the person.
 */
export function planDirectorySync(people: readonly DirectoryPerson[], ctx: DirectorySyncContext): DirectorySyncPlan {
  const domain = lower(ctx.primaryDomain);
  const usersByEmail = new Map<string, DirectorySyncExistingUser>();
  for (const u of ctx.users) {
    const key = lower(u.email);
    if (!usersByEmail.has(key) || usersByEmail.get(key)!.deleted) usersByEmail.set(key, u);
  }

  // Everyone Google knows as active, in or out of the chosen org units.
  const activeInGoogle = new Map<string, DirectoryPerson>();
  const suspendedInGoogle = new Set<string>();
  for (const p of people) {
    if (p.suspended) suspendedInGoogle.add(lower(p.email));
    else activeInGoogle.set(lower(p.email), p);
  }
  const inScope = [...activeInGoogle.values()].filter((p) => inOrgUnits(p.orgUnitPath, ctx.orgUnits));
  const inScopeEmails = new Set(inScope.map((p) => lower(p.email)));

  // Departments: one per name for the import rules, preferring the one linked to an org unit.
  const deptByName = new Map<string, DirectoryDepartment>();
  for (const d of ctx.departments) {
    const prev = deptByName.get(lower(d.name));
    if (!prev || (!prev.orgUnitPath && d.orgUnitPath)) deptByName.set(lower(d.name), d);
  }

  const extraWarnings = new Map<string, string[]>();
  const warn = (email: string, message: string) => extraWarnings.set(email, [...(extraWarnings.get(email) ?? []), message]);
  const unlinked = new Map<string, number>();

  const input: PeopleImportInputRow[] = inScope.map((p, i) => {
    const email = lower(p.email);
    const values: PeopleImportInputRow['values'] = { email, full_name: p.fullName.slice(0, 150) };
    if (p.jobTitle) values.job_title = p.jobTitle.slice(0, 120);
    const dept = departmentForOrgUnit(p.orgUnitPath, ctx.departments);
    if (dept) values.department = dept.name;
    else unlinked.set(p.orgUnitPath, (unlinked.get(p.orgUnitPath) ?? 0) + 1);
    const m = p.managerEmail ? lower(p.managerEmail) : null;
    if (m) {
      const known = usersByEmail.get(m);
      const usable = inScopeEmails.has(m) || (known && !known.deleted && known.status !== 'OFFBOARDED');
      if (m === email) warn(email, 'Google lists this person as their own manager, so the manager was left as it is.');
      else if (!usable) warn(email, `The manager in Google (${m}) is not in SkillForge or in the synced org units, so the manager was left as it is.`);
      else values.manager_email = m;
    }
    return { line: i + 1, values, errors: [] };
  });

  // Plan, drop rows with errors, plan again until stable.
  const skipped = new Map<string, PeopleImportRowPlan>();
  let rows = input;
  let plan = planPeopleImport({ rows, unknownColumns: [] }, planContext(ctx, deptByName));
  for (let pass = 0; pass < 20; pass++) {
    const bad = plan.rows.filter((r) => r.action === 'ERROR');
    if (bad.length === 0) break;
    for (const r of bad) skipped.set(r.email, r);
    const badEmails = new Set(bad.map((r) => r.email));
    rows = rows
      .filter((r) => !badEmails.has(lower(r.values.email ?? '')))
      .map((r) => {
        const m = r.values.manager_email;
        // The manager was skipped and is not in SkillForge yet: keep the person, leave out the manager.
        const known = m ? usersByEmail.get(m) : undefined;
        if (m && badEmails.has(m) && (!known || known.deleted || known.status === 'OFFBOARDED')) {
          warn(lower(r.values.email!), `The manager ${m} was skipped (see their row), so the manager was left as it is.`);
          const { manager_email: _drop, ...values } = r.values;
          return { ...r, values };
        }
        return r;
      });
    plan = planPeopleImport({ rows, unknownColumns: [] }, planContext(ctx, deptByName));
  }

  // Google account ids: stored for new people and people without one, when no one else has it.
  const subOwner = new Map<string, string>();
  for (const u of ctx.users) if (u.googleSub) subOwner.set(u.googleSub, lower(u.email));

  const byEmail = new Map(inScope.map((p) => [lower(p.email), p]));
  const out: DirectorySyncRowPlan[] = [];
  for (const r of plan.rows) {
    const person = byEmail.get(r.email)!;
    const existing = usersByEmail.get(r.email);
    const warnings = [...r.warnings, ...(extraWarnings.get(r.email) ?? [])];
    const changes: DirectorySyncChange[] = [...r.changes];
    let write: DirectorySyncWrite | null = r.write ? { ...r.write } : null;
    let action = r.action;
    const owner = subOwner.get(person.googleId);
    if (owner && owner !== r.email) {
      warnings.push(`This Google account is already linked to ${owner}, so it was not linked here.`);
    } else if (!existing) {
      if (write) write.googleSub = person.googleId;
    } else if (existing.googleSub === null) {
      write = write ?? { userId: existing.id, email: r.email };
      write.googleSub = person.googleId;
      changes.push({ field: 'googleAccount', label: 'Google account', from: null, to: 'Linked' });
      if (action === 'UNCHANGED') action = 'UPDATE';
    } else if (existing.googleSub !== person.googleId) {
      warnings.push('This person is linked to a different Google account in SkillForge. The link was not changed.');
    }
    out.push({ email: r.email, fullName: person.fullName, orgUnitPath: person.orgUnitPath, action, changes, errors: [], warnings, write: action === 'UNCHANGED' ? null : write });
  }
  for (const r of skipped.values()) {
    const person = byEmail.get(r.email)!;
    out.push({
      email: r.email,
      fullName: person.fullName,
      orgUnitPath: person.orgUnitPath,
      action: 'ERROR',
      changes: [],
      errors: r.errors,
      warnings: [...r.warnings, ...(extraWarnings.get(r.email) ?? [])],
      write: null,
    });
  }
  out.sort((a, b) => a.email.localeCompare(b.email));

  // People in SkillForge that the directory no longer has (company domain only).
  const leavers: DirectoryLeaver[] = [];
  for (const u of ctx.users) {
    const email = lower(u.email);
    if (u.deleted || u.status === 'OFFBOARDED' || email.split('@')[1] !== domain || activeInGoogle.has(email)) continue;
    const reason: DirectoryLeaverReason = suspendedInGoogle.has(email) ? 'SUSPENDED_IN_GOOGLE' : 'NOT_IN_DIRECTORY';
    const action: DirectoryLeaverAction = u.superAdmin ? 'PROTECTED' : ctx.offboardMissing ? 'OFFBOARD' : 'LIST_ONLY';
    leavers.push({ userId: u.id, email, fullName: u.fullName, reason, action });
  }
  leavers.sort((a, b) => a.email.localeCompare(b.email));

  return {
    rows: out,
    leavers,
    unlinkedOrgUnits: [...unlinked.entries()].map(([orgUnitPath, n]) => ({ orgUnitPath, people: n })).sort((a, b) => a.orgUnitPath.localeCompare(b.orgUnitPath)),
  };
}

function planContext(ctx: DirectorySyncContext, deptByName: Map<string, DirectoryDepartment>) {
  return {
    primaryDomain: ctx.primaryDomain,
    createMissing: false,
    users: ctx.users.map((u) => ({ ...u, week: [...DEFAULT_WORK_WEEK] })),
    departments: [...deptByName.values()].map((d) => ({ id: d.id, name: d.name })),
    stacks: [],
  };
}

export function countDirectorySync(plan: Pick<DirectorySyncPlan, 'rows' | 'leavers'>): DirectorySyncCounts {
  const c = countPeopleImport(plan.rows);
  return {
    total: c.total,
    new: c.new,
    update: c.update,
    unchanged: c.unchanged,
    error: c.error,
    missing: plan.leavers.length,
    offboard: plan.leavers.filter((l) => l.action === 'OFFBOARD').length,
  };
}

/**
 * The nightly job applies on its own (GOOGLE_DIRECTORY_AUTO_APPLY) only when it would offboard at most
 * a quarter of the active people: a directory answer that is suddenly much smaller waits for an admin.
 */
export function autoApplyAllowed(counts: DirectorySyncCounts, activePeople: number): boolean {
  return counts.offboard === 0 || counts.offboard * 4 <= activePeople;
}

// ---------------------------------------------------------------------------------------------
// API shapes
// ---------------------------------------------------------------------------------------------

/** off: GOOGLE_DIRECTORY_SYNC is not true. incomplete: on, but a setting is missing or wrong. */
export type DirectorySyncState = 'off' | 'incomplete' | 'on';
export type DirectorySyncRunStatus = 'PREVIEWED' | 'APPLIED' | 'FAILED' | 'REPLACED';
export type DirectorySyncTrigger = 'MANUAL' | 'NIGHTLY';

export interface DirectorySyncRunSummary {
  id: string;
  trigger: DirectorySyncTrigger;
  status: DirectorySyncRunStatus;
  startedAt: string;
  startedBy: string | null;
  appliedAt: string | null;
  appliedBy: string | null;
  counts: DirectorySyncCounts | null;
  error: string | null;
}

export interface DirectorySyncSettingsView {
  domain: string | null;
  orgUnits: string[];
  offboardMissing: boolean;
  autoApply: boolean;
  nightlyHourUtc: number;
}

export interface DirectorySyncPreview {
  runId: string;
  trigger: DirectorySyncTrigger;
  startedAt: string;
  /** Send back to apply; apply refuses when anything changed since. */
  previewToken: string;
  counts: DirectorySyncCounts;
  rows: DirectorySyncRow[];
  leavers: DirectoryLeaver[];
  unlinkedOrgUnits: DirectoryUnlinkedOrgUnit[];
}

export interface DirectorySyncOverview {
  state: DirectorySyncState;
  /** Plain reasons when the state is incomplete. */
  problems: string[];
  settings: DirectorySyncSettingsView;
  /** Up to 10, most recent first. */
  runs: DirectorySyncRunSummary[];
  /** The latest preview, while it can still be applied. */
  pending: DirectorySyncPreview | null;
  /** Departments and the org unit each is linked to. */
  departments: DirectoryDepartment[];
}

export interface DirectorySyncApplyResult {
  runId: string;
  created: number;
  updated: number;
  offboarded: number;
  skipped: number;
}

export const directorySyncApplySchema = z
  .object({ runId: z.string().uuid(), previewToken: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();
export type DirectorySyncApplyInput = z.infer<typeof directorySyncApplySchema>;

export const directoryOrgUnitLinkSchema = z
  .object({
    orgUnitPath: z.string().trim().min(1).max(255).regex(/^\//, 'An org unit path starts with /'),
    /** null removes the link. */
    departmentId: z.string().uuid().nullable(),
  })
  .strict();
export type DirectoryOrgUnitLinkInput = z.infer<typeof directoryOrgUnitLinkSchema>;
