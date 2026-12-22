import type { Insertable } from 'kysely';
import { loadConfigForTools } from '../config/tool-config';
import { createDatabase, type DB } from '../db/database';
import { newId } from '../db/ids';
import type { AttemptsTable, AuditLogsTable, ResourceAllocationsTable } from '../db/types';
import { DEMO_DOMAIN } from './demo-seed';

/**
 * `pnpm seed:volume [--people 200] [--days 365]`: adds made-up employees with a year of assignments,
 * attempts, schedule blocks, project hours and audit entries to the demo company, for the load test
 * (`loadtest/README.md`). Run after `pnpm seed:demo --reset`. Refused in production.
 */

const FIRST = ['ALEX', 'SAM', 'JORDAN', 'CASEY', 'RILEY', 'MORGAN', 'TAYLOR', 'JAMIE', 'AVERY', 'QUINN', 'ROWAN', 'SKYLER', 'DREW', 'PARKER', 'REESE', 'EMERY'];
const LAST = ['ALDER', 'BIRCH', 'CEDAR', 'ELM', 'FIR', 'HAZEL', 'LARCH', 'MAPLE', 'OAK', 'PINE', 'ROWE', 'SPRUCE', 'WILLOW', 'YEW'];
const MODELS = ['DEDICATED', 'DEDICATED', 'FLOATING', 'BENCH'] as const;

/** A small deterministic generator, so two runs produce the same data. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const weekday = (d: Date) => d.getUTCDay() >= 1 && d.getUTCDay() <= 5;

async function insertChunks<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>, size = 1000) {
  for (let i = 0; i < rows.length; i += size) await insert(rows.slice(i, i + size));
}

export async function seedVolume(db: DB, opts: { people: number; days: number; today: Date }) {
  const random = rng(42);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)]!;
  const tenant = await db.selectFrom('tenants').select('id').where('primary_domain', '=', DEMO_DOMAIN).executeTakeFirstOrThrow();
  const tenantId = tenant.id;
  const [departments, managers, employeeRole, lnd, bundles] = await Promise.all([
    db.selectFrom('departments').select(['id', 'name']).where('tenant_id', '=', tenantId).execute(),
    db.selectFrom('users').select(['id', 'email']).where('tenant_id', '=', tenantId).where('email', 'in', [`manager.eng@${DEMO_DOMAIN}`, `manager.sales@${DEMO_DOMAIN}`]).execute(),
    db.selectFrom('roles').select('id').where('tenant_id', '=', tenantId).where('code', '=', 'EMPLOYEE').executeTakeFirstOrThrow(),
    db.selectFrom('users').select('id').where('email', '=', `lnd@${DEMO_DOMAIN}`).executeTakeFirstOrThrow(),
    db
      .selectFrom('bundles as b')
      .innerJoin('bundle_items as i', 'i.bundle_id', 'b.id')
      .innerJoin('courses as c', 'c.id', 'i.course_id')
      .innerJoin('course_versions as v', 'v.id', 'c.current_version_id')
      .select(['b.id as bundleId', 'c.id as courseId', 'v.id as versionId', 'v.max_attempts'])
      .where('b.tenant_id', '=', tenantId)
      .execute(),
  ]);
  const byBundle = new Map<string, typeof bundles>();
  for (const b of bundles) byBundle.set(b.bundleId, [...(byBundle.get(b.bundleId) ?? []), b]);
  const bundleIds = [...byBundle.keys()];
  const start = addDays(opts.today, -opts.days);

  const counts = { people: 0, assignments: 0, enrollments: 0, attempts: 0, blocks: 0, allocations: 0, audit: 0, decisions: 0 };
  for (let p = 0; p < opts.people; p++) {
    const userId = newId();
    const dept = departments[p % departments.length]!;
    const manager = managers[p % managers.length]!;
    const model = MODELS[p % MODELS.length]!;
    await db
      .insertInto('users')
      .values({
        id: userId,
        tenant_id: tenantId,
        email: `load.${p + 1}@${DEMO_DOMAIN}`,
        employee_code: `L${String(p + 1).padStart(4, '0')}`,
        full_name: `${pick(FIRST)} ${pick(LAST)} ${p + 1}`,
        job_title: 'Load Test Employee',
        tech_stack: dept.name,
        department_id: dept.id,
        manager_id: manager.id,
        resource_model: model,
        weekly_capacity_hours: 40,
      })
      .execute();
    await db.insertInto('user_roles').values({ id: newId(), user_id: userId, role_id: employeeRole.id, scope_type: 'SELF' }).execute();
    counts.people++;

    // Project hours on working days for people on projects (8h dedicated, 4h floating).
    if (model !== 'BENCH') {
      const allocations: Insertable<ResourceAllocationsTable>[] = [];
      for (let d = start; d <= opts.today; d = addDays(d, 1)) {
        if (!weekday(d)) continue;
        allocations.push({ id: newId(), tenant_id: tenantId, user_id: userId, allocation_date: iso(d), project_name: `Project ${(p % 12) + 1}`, hours: model === 'DEDICATED' ? 8 : 4, source: 'RESOURCE_SYNC' });
      }
      await insertChunks(allocations, (c) => db.insertInto('resource_allocations').values(c).execute());
      counts.allocations += allocations.length;
    }

    // Four assignments spread over the period, each with its courses, blocks and attempts.
    for (let a = 0; a < 4; a++) {
      const bundleId = bundleIds[(p + a) % bundleIds.length]!;
      const courses = byBundle.get(bundleId)!;
      const assignStart = addDays(start, Math.floor((a * opts.days) / 4 + random() * 20));
      const due = addDays(assignStart, 30);
      const finished = due < opts.today && random() < 0.8;
      const assignmentId = newId();
      await db
        .insertInto('assignments')
        .values({ id: assignmentId, tenant_id: tenantId, assignee_id: userId, assigned_by_id: manager.id, bundle_id: bundleId, reason: 'SKILL_GAP', start_date: iso(assignStart), due_date: iso(due), scheduled_hours_per_day: 2, status: finished ? 'COMPLETED' : 'ACTIVE' })
        .execute();
      counts.assignments++;
      const blocks = [];
      const attempts: Insertable<AttemptsTable>[] = [];
      const decisions: { attemptId: string; at: Date }[] = [];
      for (const [i, c] of courses.entries()) {
        const enrollmentId = newId();
        const passed = finished || random() < 0.4;
        const begun = addDays(assignStart, i * 3);
        await db
          .insertInto('enrollments')
          .values({ id: enrollmentId, assignment_id: assignmentId, course_id: c.courseId, course_version_id: c.versionId, allowed_attempts: c.max_attempts, status: passed ? 'PASSED' : 'IN_PROGRESS', progress_pct: passed ? 100 : 40, started_at: begun, completed_at: passed ? addDays(begun, 2) : null })
          .execute();
        counts.enrollments++;
        for (let k = 0; k < 3; k++) {
          const day = addDays(begun, k);
          if (day > opts.today) break;
          blocks.push({ id: newId(), tenant_id: tenantId, user_id: userId, assignment_id: assignmentId, course_id: c.courseId, schedule_date: iso(day), planned_hours: 2, block_type: 'LEARNING' as const, status: passed ? ('COMPLETED' as const) : ('PLANNED' as const), created_by: manager.id });
        }
        const tries = 1 + Math.floor(random() * 3);
        for (let t = 0; t < tries; t++) {
          const at = new Date(begun.getTime() + (t + 1) * 3_600_000);
          if (at > opts.today) break;
          const ok = passed && t === tries - 1;
          const flag = random();
          const verdict = flag < 0.04 ? 'INVALID' : flag < 0.1 ? 'REVIEW' : 'CLEAN';
          const id = newId();
          attempts.push({ id, enrollment_id: enrollmentId, course_version_id: c.versionId, attempt_number: t + 1, status: ok ? 'PASSED' : 'FAILED', started_at: at, submitted_at: new Date(at.getTime() + (10 + Math.floor(random() * 30)) * 60_000), score: ok ? 70 + Math.floor(random() * 30) : Math.floor(random() * 60), passed: ok, integrity_score: verdict === 'CLEAN' ? 0 : verdict === 'REVIEW' ? 30 : 70, integrity_verdict: verdict, randomization_seed: `load-${t}` });
          if (verdict !== 'CLEAN' && random() < 0.7) decisions.push({ attemptId: id, at: addDays(at, 2) });
        }
      }
      await insertChunks(blocks, (c) => db.insertInto('learning_schedule_blocks').values(c).execute());
      await insertChunks(attempts, (c) => db.insertInto('attempts').values(c).execute());
      for (const d of decisions) {
        const a = attempts.find((x) => x.id === d.attemptId)!;
        await db
          .insertInto('review_decisions')
          .values({ id: newId(), tenant_id: tenantId, attempt_id: d.attemptId, action: a.status === 'PASSED' ? 'APPROVE_PASS' : 'CONFIRM_FAIL', decided_by: manager.id, decided_as: 'MANAGER', note: 'Load test decision.', status_before: 'NEEDS_REVIEW', status_after: a.status as string, previous_decision_id: null, created_at: d.at })
          .execute();
      }
      counts.blocks += blocks.length;
      counts.attempts += attempts.length;
      counts.decisions += decisions.length;
    }
  }

  // Audit entries: about 500 a working day across the company (sign-ins, saves, submits).
  const actions = ['auth.login', 'attempt.answer_saved', 'attempt.submit', 'assignment.create', 'report.export'];
  const audit: Insertable<AuditLogsTable>[] = [];
  for (let d = start; d <= opts.today; d = addDays(d, 1)) {
    if (!weekday(d)) continue;
    for (let i = 0; i < 500; i++) {
      audit.push({ tenant_id: tenantId, actor_id: lnd.id, actor_email: `lnd@${DEMO_DOMAIN}`, action: pick(actions), resource_type: 'load', resource_id: null, ip_address: '127.0.0.1', user_agent: 'load-test', details: JSON.stringify({ n: i }) as never, created_at: new Date(d.getTime() + i * 60_000) as never });
    }
  }
  await insertChunks(audit, (c) => db.insertInto('audit_logs').values(c).execute(), 2000);
  counts.audit = audit.length;
  return counts;
}

async function main() {
  const { DATABASE_URL, NODE_ENV } = loadConfigForTools();
  if (NODE_ENV === 'production') throw new Error('seed:volume is not allowed when NODE_ENV=production');
  const arg = (name: string, fallback: number) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? Number(process.argv[i + 1]) : fallback;
  };
  const db = createDatabase(DATABASE_URL, 4);
  try {
    const today = process.env.SKILLFORGE_FIXED_NOW ? new Date(process.env.SKILLFORGE_FIXED_NOW) : new Date();
    const counts = await seedVolume(db, { people: arg('people', 200), days: arg('days', 365), today });
    console.log(JSON.stringify({ msg: 'volume data loaded', ...counts }));
  } finally {
    await db.destroy();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
