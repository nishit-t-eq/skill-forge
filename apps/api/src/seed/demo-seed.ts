import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { AUTHORABLE_MODULE_TYPES, DEFAULT_INTEGRITY_RULES, DEFAULT_ROLE_PERMISSIONS, ROLE_CODES, ROLE_NAMES, type ContentItem, type CourseConfig, type RoleCode } from '@skillforge/shared';
import { DEV_CERT_SIGNING_SECRET } from '../config/config';
import type { UowContext } from '../common/unit-of-work';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import type { ModuleType, ResourceModel } from '../db/types';
import { CertificateIssuer } from '../modules/certificates/certificate-issuer';
import { snapshotHash, type CourseSnapshot } from '../modules/content/course-snapshot';
import { storedFileIdsOf } from '../modules/content/course.service';
import type { FileStorage } from '../modules/content/storage/file-storage';
import { loadBank, publishSnapshot } from '../modules/content/test-freeze';
import { POLICY_NAME } from '../modules/integrity/integrity-policy';
import { blockTypeFor, planCourseDays } from '../modules/delivery/assignment.service';
import {
  CRM_QUESTIONS,
  OBJECTION_DECK,
  PITCH_GUIDE,
  PITCH_QUESTIONS,
  SECURITY_HANDBOOK,
  SECURITY_QUESTIONS,
  SECURITY_TEST,
  crmTest,
  makeDemoPdf,
  pitchGuided,
  type DemoQuestion,
  CONSULTATIVE_QUESTIONS,
  consultativeTest,
  DATA_REFLECTION_HOMEWORK,
} from './demo-tests';
import { seedStarterPackage } from './demo-scorm';

/**
 * Demo data (spec Section 17) with made-up names (user decision 2026-12-16).
 * Reproduces the reference screenshot week, Dec 14–18 2026.
 */
export const DEMO_DOMAIN = 'skillforge.test';
export const DEMO_WEEK = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'] as const;

interface SeedUser {
  key: string;
  email: string;
  fullName: string;
  code: string;
  jobTitle: string;
  stack: string | null;
  dept: string;
  manager?: string;
  model: ResourceModel;
  roles: RoleCode[];
}

const USERS: SeedUser[] = [
  { key: 'admin', email: 'admin', fullName: 'VERA KOVAC', code: 'E001', jobTitle: 'Platform Owner', stack: null, dept: 'Operations', model: 'UNASSIGNED', roles: ['SUPER_ADMIN'] },
  { key: 'lnd', email: 'lnd', fullName: 'HELENA BROOKS', code: 'E002', jobTitle: 'L&D Lead', stack: null, dept: 'Operations', model: 'UNASSIGNED', roles: ['LND_ADMIN'] },
  { key: 'auditor', email: 'auditor', fullName: 'GITA RAO', code: 'E003', jobTitle: 'Compliance Auditor', stack: null, dept: 'Operations', model: 'UNASSIGNED', roles: ['AUDITOR'] },
  { key: 'mgrEng', email: 'manager.eng', fullName: 'MARCUS REID', code: 'E004', jobTitle: 'Engineering Manager', stack: 'Engineering', dept: 'Engineering', model: 'UNASSIGNED', roles: ['MANAGER', 'EMPLOYEE'] },
  { key: 'mgrSales', email: 'manager.sales', fullName: 'DANIELA CRUZ', code: 'E005', jobTitle: 'Sales Manager', stack: 'Sales', dept: 'Sales', model: 'UNASSIGNED', roles: ['MANAGER', 'EMPLOYEE'] },
  { key: 'ravi', email: 'ravi', fullName: 'RAVI KUMAR SHAH', code: 'E101', jobTitle: 'Software Engineer', stack: 'Engineering', dept: 'Engineering', manager: 'mgrEng', model: 'FLOATING', roles: ['EMPLOYEE'] },
  { key: 'priya', email: 'priya', fullName: 'PRIYA MEHRA DESAI', code: 'E102', jobTitle: 'Python Developer', stack: 'Python Developers', dept: 'Python Developers', manager: 'mgrEng', model: 'DEDICATED', roles: ['EMPLOYEE'] },
  { key: 'tomas', email: 'tomas', fullName: 'TOMAS LINDQVIST', code: 'E103', jobTitle: 'SEO Specialist', stack: 'SEO & Organic', dept: 'SEO & Organic', manager: 'mgrEng', model: 'DEDICATED', roles: ['EMPLOYEE'] },
  { key: 'kiran', email: 'kiran', fullName: 'KIRAN JOSHI', code: 'E104', jobTitle: 'Software Engineer', stack: 'Engineering', dept: 'Engineering', manager: 'mgrEng', model: 'DEDICATED', roles: ['EMPLOYEE'] },
  { key: 'omar', email: 'omar', fullName: 'OMAR FARUK', code: 'E105', jobTitle: 'Software Engineer', stack: 'Engineering', dept: 'Engineering', manager: 'mgrEng', model: 'BENCH', roles: ['EMPLOYEE'] },
  { key: 'nina', email: 'nina', fullName: 'NINA PETROVA', code: 'E106', jobTitle: 'Graduate Engineer', stack: 'Engineering', dept: 'Engineering', manager: 'mgrEng', model: 'BENCH', roles: ['EMPLOYEE'] },
  { key: 'sofia', email: 'sofia', fullName: 'SOFIA ROSSI', code: 'E201', jobTitle: 'Account Executive', stack: 'Sales', dept: 'Sales', manager: 'mgrSales', model: 'BENCH', roles: ['EMPLOYEE'] },
  { key: 'liam', email: 'liam', fullName: 'LIAM OCONNOR', code: 'E202', jobTitle: 'Sales Executive', stack: 'Sales', dept: 'Sales', manager: 'mgrSales', model: 'DEDICATED', roles: ['EMPLOYEE'] },
];

const DEPARTMENTS = ['Engineering', 'Python Developers', 'SEO & Organic', 'Sales', 'Customer Success', 'Operations'];

/** Company public holidays for the demo (ADR-008): the week after the reference week has a Friday holiday. */
export const DEMO_HOLIDAYS: [date: string, name: string][] = [
  ['2026-12-25', 'Christmas Day'],
  ['2027-01-01', "New Year's Day"],
];

/** Demo exception to the standard 8-hour day (ADR-009): a part-time employee, from 1 December 2026. */
export const DEMO_WORK_PATTERNS: [userKey: string, effectiveFrom: string, hours: [number, number, number, number, number]][] = [
  ['sofia', '2026-12-01', [4, 4, 4, 4, 4]],
];

/** [user key, day index 0–4, project, hours] — floating engineer totals 24h deployed / 16h bench. */
const ALLOCATIONS: [string, number, string, number][] = [
  ['ravi', 0, 'Northwind Portal', 4],
  ['ravi', 0, 'Bluefin Analytics', 4],
  ['ravi', 1, 'Bluefin Analytics', 5.5],
  ['ravi', 1, 'Northwind Portal', 2.5],
  ['ravi', 2, 'Bluefin Analytics', 8],
  ...[0, 1, 2, 3, 4].map((d) => ['priya', d, 'Orchid CRM', 8] as [string, number, string, number]),
  ...[0, 1, 2, 3, 4].map((d) => ['tomas', d, 'SEO Work', 8] as [string, number, string, number]),
  ['kiran', 0, 'Lumen Health', 3],
  ...[0, 1, 2, 3, 4].map((d) => ['liam', d, 'Enterprise Pipeline', 8] as [string, number, string, number]),
];

interface SeedCourse {
  key: string;
  title: string;
  category: string;
  moduleType: ModuleType;
  /** Null for types without a test (Flashcards, Guided Learning). */
  passing: number | null;
  config: Record<string, unknown>;
  proctored?: boolean;
  timeLimit?: number;
  /** Estimated effort in hours (ADR-012). */
  hours: number;
}

const COURSES: SeedCourse[] = [
  { key: 'git', hours: 3, title: 'Git Fundamentals', category: 'Engineering', moduleType: 'SCORM_2004', passing: 70, config: {} },
  { key: 'security', hours: 1.5, title: 'Security Awareness', category: 'Compliance', moduleType: 'ASSET_QUIZ', passing: 80, config: { assets: [], quiz: { question_ids: [], shuffle_questions: true, shuffle_options: true, show_explanations: true } } },
  { key: 'objections', hours: 2, title: 'Sales Objection Terms', category: 'Sales', moduleType: 'FLASHCARDS', passing: null, config: {} },
  { key: 'crm', hours: 2, title: 'CRM Scenarios', category: 'Sales', moduleType: 'PRACTICE_TEST', passing: 70, config: { question_ids: [], time_limit_minutes: null, allow_hints: true, unlimited_attempts: true, show_answers_after_submit: true } },
  { key: 'dataReflection', hours: 2, title: 'Data Handling Reflection', category: 'Compliance', moduleType: 'HOMEWORK_HELPER', passing: 70, config: { instructions_md: 'Describe how you classify and store customer data.', submission_type: 'TEXT_OR_FILE', allow_ai_hint_scaffold: false } },
  { key: 'pitch', hours: 3, title: 'Product Pitch Mastery', category: 'Sales', moduleType: 'GUIDED_LEARNING', passing: null, config: {} },
  { key: 'consultative', hours: 1, title: 'Consultative Selling Exam', category: 'Sales', moduleType: 'DESCRIPTIVE_EXAM', passing: 70, config: { question_ids: [], grading_mode: 'RUBRIC_AUTO_OR_MANUAL', rubric_min_score_pct: 70, allow_llm_draft: false }, proctored: true, timeLimit: 30 },
  { key: 'aiTools', hours: 1.5, title: 'Responsible AI Tool Usage', category: 'Engineering', moduleType: 'ASSET_QUIZ', passing: 80, config: { assets: [], quiz: { question_ids: [], shuffle_questions: true, shuffle_options: true, show_explanations: true } } },
];

const BUNDLES: { key: string; title: string; description: string; stack: string | null; courses: string[] }[] = [
  { key: 'ENG-ONBOARD-01', title: 'ENG-ONBOARD-01 · Engineering Onboarding', description: 'Version control, security basics and responsible AI use for new engineers.', stack: 'Engineering', courses: ['git', 'security', 'aiTools'] },
  { key: 'SALES-CERT-01', title: 'SALES-CERT-01 · Sales Certification', description: 'Objection handling, CRM practice, pitch and the consultative selling exam.', stack: 'Sales', courses: ['objections', 'crm', 'pitch', 'consultative'] },
  { key: 'SECURITY-MANDATORY', title: 'SECURITY-MANDATORY · Annual Security', description: 'Mandatory yearly security and data handling.', stack: null, courses: ['security', 'dataReflection'] },
  { key: 'AI-TOOL-USAGE', title: 'AI-TOOL-USAGE · AI Tools at Work', description: 'Safe and effective use of AI assistants.', stack: null, courses: ['aiTools'] },
];


export interface SeedOptions {
  /**
   * Where to store the demo course files. Without it (the test suite) no files are written and the
   * Security Awareness quiz has its test only.
   */
  storage?: FileStorage;
  /** Signs the demo certificates; the development secret when not given (ADR-018). */
  certSigningSecret?: string;
  /** The app address for the certificates' verification links. */
  appBaseUrl?: string;
}

export async function seedDemo(db: DB, opts: SeedOptions = {}): Promise<{ tenantId: string; users: Record<string, string> }> {
  return db.transaction().execute(async (tx) => {
    const tenantId = newId();
    await tx
      .insertInto('tenants')
      .values({ id: tenantId, name: 'SkillForge Demo', primary_domain: DEMO_DOMAIN, settings: JSON.stringify({ autoProvision: false }) })
      .execute();

    const deptIds: Record<string, string> = {};
    for (const name of DEPARTMENTS) {
      deptIds[name] = newId();
      await tx.insertInto('departments').values({ id: deptIds[name]!, tenant_id: tenantId, name }).execute();
    }

    const roleIds = {} as Record<RoleCode, string>;
    for (const code of ROLE_CODES) {
      roleIds[code] = newId();
      await tx
        .insertInto('roles')
        .values({
          id: roleIds[code],
          tenant_id: tenantId,
          code,
          name: ROLE_NAMES[code],
          permissions: JSON.stringify(DEFAULT_ROLE_PERMISSIONS[code]),
          is_system: true,
        })
        .execute();
    }

    const userIds: Record<string, string> = {};
    for (const u of USERS) userIds[u.key] = newId();
    // Managers first so manager_id foreign keys resolve.
    const ordered = [...USERS].sort((a, b) => Number(Boolean(a.manager)) - Number(Boolean(b.manager)));
    for (const u of ordered) {
      await tx
        .insertInto('users')
        .values({
          id: userIds[u.key]!,
          tenant_id: tenantId,
          email: `${u.email}@${DEMO_DOMAIN}`,
          employee_code: u.code,
          full_name: u.fullName,
          job_title: u.jobTitle,
          tech_stack: u.stack,
          department_id: deptIds[u.dept] ?? null,
          manager_id: u.manager ? userIds[u.manager]! : null,
          resource_model: u.model,
          weekly_capacity_hours: 40,
        })
        .execute();
      for (const code of u.roles) {
        await tx
          .insertInto('user_roles')
          .values({ id: newId(), user_id: userIds[u.key]!, role_id: roleIds[code], scope_type: code === 'EMPLOYEE' ? 'SELF' : 'TENANT' })
          .execute();
      }
    }

    for (const [key, day, project, hours] of ALLOCATIONS) {
      await tx
        .insertInto('resource_allocations')
        .values({ id: newId(), tenant_id: tenantId, user_id: userIds[key]!, allocation_date: DEMO_WEEK[day]!, project_name: project, hours, source: 'RESOURCE_SYNC' })
        .execute();
    }

    for (const [key, effectiveFrom, [mon, tue, wed, thu, fri]] of DEMO_WORK_PATTERNS) {
      await tx
        .insertInto('work_patterns')
        .values({ id: newId(), tenant_id: tenantId, user_id: userIds[key]!, effective_from: effectiveFrom, mon_hours: mon, tue_hours: tue, wed_hours: wed, thu_hours: thu, fri_hours: fri })
        .execute();
    }

    for (const [date, name] of DEMO_HOLIDAYS) {
      await tx.insertInto('public_holidays').values({ id: newId(), tenant_id: tenantId, holiday_date: date, name }).execute();
    }

    const policyId = newId();
    await tx
      .insertInto('integrity_policies')
      .values({ id: policyId, tenant_id: tenantId, version: 1, name: POLICY_NAME, rules: JSON.stringify(DEFAULT_INTEGRITY_RULES), is_default: true, is_current: 1 })
      .execute();

    const adminId = userIds.admin!;
    const lndId = userIds.lnd!;

    // Question bank (Content Studio Part 2): written by the L&D admin, oldest first so pools freeze in order.
    const insertQuestions = async (questions: DemoQuestion[], start: number): Promise<string[]> => {
      const ids: string[] = [];
      for (const [i, q] of questions.entries()) {
        const id = newId();
        ids.push(id);
        await tx
          .insertInto('question_bank_items')
          .values({
            id,
            tenant_id: tenantId,
            question_type: q.type,
            prompt: q.prompt,
            options: JSON.stringify(q.options),
            rubric: q.written ? JSON.stringify(q.written) : null,
            explanation: q.explanation,
            hint: q.hint,
            points: q.points,
            difficulty: q.difficulty,
            tags: JSON.stringify(q.tags),
            created_by: lndId,
            updated_by: lndId,
            created_at: new Date(Date.UTC(2026, 11, 1, 8, 0, start + i)),
          })
          .execute();
      }
      return ids;
    };
    await insertQuestions(SECURITY_QUESTIONS, 0);
    const crmQuestionIds = await insertQuestions(CRM_QUESTIONS, SECURITY_QUESTIONS.length);
    const pitchQuestionIds = await insertQuestions(PITCH_QUESTIONS, SECURITY_QUESTIONS.length + CRM_QUESTIONS.length);
    const consultativeQuestionIds = await insertQuestions(CONSULTATIVE_QUESTIONS, SECURITY_QUESTIONS.length + CRM_QUESTIONS.length + PITCH_QUESTIONS.length);
    const bank = await loadBank(tx, tenantId);

    // Demo PDFs (the Security Awareness handbook and the pitch guide) when the seed has somewhere to store files.
    const storePdf = async (pages: string[][], filename: string): Promise<string | null> => {
      if (!opts.storage) return null;
      const pdf = makeDemoPdf(pages);
      const temp = await opts.storage.receive(Readable.from([pdf]), pdf.length + 1);
      const key = await opts.storage.commit(temp, tenantId);
      const assetId = newId();
      await tx
        .insertInto('content_assets')
        .values({
          id: assetId,
          tenant_id: tenantId,
          course_version_id: null,
          asset_role: 'PDF',
          original_filename: filename,
          storage_key: key,
          mime_type: 'application/pdf',
          size_bytes: pdf.length,
          sha256: createHash('sha256').update(pdf).digest('hex'),
          duration_seconds: null,
          page_count: pages.length,
          extracted_text: pages.map((page) => page.join('\n')).join('\n\n'),
          uploaded_by: lndId,
        })
        .execute();
      return assetId;
    };
    const handbookId = await storePdf(SECURITY_HANDBOOK, 'security-awareness-handbook.pdf');
    const pitchGuideId = await storePdf(PITCH_GUIDE, 'product-pitch-guide.pdf');
    const securityItems: ContentItem[] = handbookId ? [{ assetId: handbookId, role: 'PRIMARY', requiredPct: 100 }] : [];
    const authoredConfig: Record<string, CourseConfig> = {
      // Quizzes issue a certificate when passed (ADR-018): Security Awareness for a year, the AI quiz for good.
      security: { contentItems: securityItems, test: SECURITY_TEST, flashcards: null, guided: null, homework: null, certificate: { enabled: true, validMonths: 12 }, scorm: null },
      crm: { contentItems: [], test: crmTest(crmQuestionIds), flashcards: null, guided: null, homework: null, certificate: null, scorm: null },
      objections: { contentItems: [], test: null, flashcards: OBJECTION_DECK, guided: null, homework: null, certificate: null, scorm: null },
      pitch: { contentItems: [], test: null, flashcards: null, guided: pitchGuided(pitchQuestionIds, pitchGuideId), homework: null, certificate: null, scorm: null },
      aiTools: { contentItems: [], test: null, flashcards: null, guided: null, homework: null, certificate: { enabled: true, validMonths: null }, scorm: null },
      // Part 4b: written work graded by a person (ADR-025).
      consultative: { contentItems: [], test: consultativeTest(consultativeQuestionIds), flashcards: null, guided: null, homework: null, certificate: null, scorm: null },
      dataReflection: { contentItems: [], test: null, flashcards: null, guided: null, homework: DATA_REFLECTION_HOMEWORK, certificate: null, scorm: null },
    };

    // Git Fundamentals plays the SCORM 2004 starter package (master spec 5.3) when there is file storage.
    const starter = opts.storage ? await seedStarterPackage(tx, opts.storage, tenantId, lndId) : null;
    authoredConfig.git = { contentItems: [], test: null, flashcards: null, guided: null, homework: null, certificate: null, scorm: starter?.ref ?? null };

    const courseInfo: Record<string, { id: string; versionId: string; moduleType: ModuleType; title: string; maxAttempts: number | null }> = {};
    for (const c of COURSES) {
      const id = newId();
      const versionId = newId();
      // Authorable types use the Content Studio configuration shape; other types keep theirs until their
      // builders exist. The draft starts equal to the published version (ADR-012), with the same hash.
      const authorable = (AUTHORABLE_MODULE_TYPES as readonly string[]).includes(c.moduleType);
      const snapshot: CourseSnapshot = {
        moduleType: c.moduleType,
        estimatedHours: c.hours,
        passingScore: c.passing,
        maxAttempts: c.moduleType === 'ASSET_QUIZ' || c.moduleType === 'DESCRIPTIVE_EXAM' || c.moduleType === 'HOMEWORK_HELPER' ? 3 : null,
        timeLimitMinutes: c.timeLimit ?? null,
        isProctored: c.proctored ?? false,
        config: authorable ? (authoredConfig[c.key] ?? { contentItems: [] }) : c.config,
      };
      // The draft keeps the test settings; the published version holds the frozen questions.
      const draftConfig = JSON.stringify(snapshot.config);
      const published = publishSnapshot(snapshot, bank);
      if (published.problems.length) throw new Error(`Demo course ${c.title}: ${published.problems.map((p) => p.message).join(' ')}`);
      const config = JSON.stringify(published.snapshot.config);
      await tx.insertInto('courses').values({ id, tenant_id: tenantId, title: c.title, category: c.category, created_by: adminId }).execute();
      await tx
        .insertInto('course_versions')
        .values({
          id: versionId,
          course_id: id,
          version_number: 1,
          module_type: c.moduleType,
          estimated_hours: c.hours,
          config,
          passing_score: c.passing,
          time_limit_minutes: snapshot.timeLimitMinutes,
          max_attempts: snapshot.maxAttempts,
          is_proctored: snapshot.isProctored,
          integrity_policy_id: c.proctored ? policyId : null,
          content_hash: snapshotHash(published.snapshot),
          change_summary: JSON.stringify([{ field: 'initial', label: 'First published version' }]),
          published_at: new Date('2026-12-01T09:00:00Z'),
          published_by: adminId,
          created_by: adminId,
        })
        .execute();
      await tx
        .insertInto('course_drafts')
        .values({
          course_id: id,
          tenant_id: tenantId,
          module_type: c.moduleType,
          config: draftConfig,
          estimated_hours: c.hours,
          passing_score: c.passing,
          max_attempts: snapshot.maxAttempts,
          time_limit_minutes: snapshot.timeLimitMinutes,
          is_proctored: snapshot.isProctored,
          updated_by: adminId,
        })
        .execute();
      if (c.key === 'git' && starter) await starter.record(id);
      for (const assetId of authorable ? storedFileIdsOf(snapshot.config) : []) {
        await tx.insertInto('course_version_assets').values({ course_version_id: versionId, asset_id: assetId }).execute();
      }
      await tx.updateTable('courses').set({ current_version_id: versionId }).where('id', '=', id).execute();
      courseInfo[c.key] = { id, versionId, moduleType: c.moduleType, title: c.title, maxAttempts: snapshot.maxAttempts };
    }

    const bundleIds: Record<string, string> = {};
    for (const b of BUNDLES) {
      const id = newId();
      bundleIds[b.key] = id;
      await tx.insertInto('bundles').values({ id, tenant_id: tenantId, title: b.title, description: b.description, target_stack: b.stack, created_by: adminId }).execute();
      let seq = 1;
      for (const ck of b.courses) {
        await tx.insertInto('bundle_items').values({ id: newId(), bundle_id: id, course_id: courseInfo[ck]!.id, sequence_order: seq++ }).execute();
      }
    }

    // Assignments: bench employees learning during the demo week, plus one overdue mandatory bundle.
    const assign = async (opts: {
      user: string;
      by: string;
      bundle: string;
      reason: 'BENCH' | 'SKILL_GAP' | 'MANDATORY';
      days: string[];
      start: string;
      due: string;
      hours: number;
      completedThrough?: string;
      progress?: number;
    }) => {
      const b = BUNDLES.find((x) => x.key === opts.bundle)!;
      const courses = b.courses.map((k) => courseInfo[k]!);
      const assignmentId = newId();
      await tx
        .insertInto('assignments')
        .values({
          id: assignmentId,
          tenant_id: tenantId,
          assignee_id: userIds[opts.user]!,
          assigned_by_id: userIds[opts.by]!,
          bundle_id: bundleIds[opts.bundle]!,
          reason: opts.reason,
          start_date: opts.start,
          due_date: opts.due,
          scheduled_hours_per_day: opts.hours,
        })
        .execute();
      for (const [i, c] of courses.entries()) {
        await tx
          .insertInto('enrollments')
          .values({
            id: newId(),
            assignment_id: assignmentId,
            course_id: c.id,
            course_version_id: c.versionId,
            allowed_attempts: c.maxAttempts,
            status: i === 0 && opts.progress ? 'IN_PROGRESS' : 'NOT_STARTED',
            progress_pct: i === 0 ? (opts.progress ?? 0) : 0,
            started_at: i === 0 && opts.progress ? new Date(`${opts.start}T09:00:00Z`) : null,
          })
          .execute();
      }
      for (const p of planCourseDays(opts.days, courses)) {
        await tx
          .insertInto('learning_schedule_blocks')
          .values({
            id: newId(),
            tenant_id: tenantId,
            user_id: userIds[opts.user]!,
            assignment_id: assignmentId,
            course_id: p.course.id,
            schedule_date: p.date,
            planned_hours: opts.hours,
            block_type: blockTypeFor(p.course.moduleType),
            status: opts.completedThrough && p.date <= opts.completedThrough ? 'COMPLETED' : 'PLANNED',
            created_by: userIds[opts.by]!,
          })
          .execute();
      }
    };

    await assign({ user: 'omar', by: 'mgrEng', bundle: 'ENG-ONBOARD-01', reason: 'BENCH', days: [...DEMO_WEEK], start: '2026-12-14', due: '2026-12-18', hours: 4, completedThrough: '2026-12-15', progress: 60 });
    await assign({ user: 'sofia', by: 'mgrSales', bundle: 'SALES-CERT-01', reason: 'BENCH', days: [...DEMO_WEEK], start: '2026-12-14', due: '2026-12-18', hours: 3, completedThrough: '2026-12-14', progress: 40 });
    await assign({ user: 'nina', by: 'mgrEng', bundle: 'SECURITY-MANDATORY', reason: 'SKILL_GAP', days: ['2026-12-09', '2026-12-10', '2026-12-11'], start: '2026-12-09', due: '2026-12-11', hours: 2, progress: 30 });

    // Courses passed before the demo week, with their certificates (ADR-018). The seed writes no audit
    // entries, so the issuer's audit and event calls do nothing here.
    const issuer = new CertificateIssuer({
      secret: opts.certSigningSecret ?? DEV_CERT_SIGNING_SECRET,
      appBaseUrl: opts.appBaseUrl ?? 'http://localhost:5173',
    });
    const seedCtx: UowContext = { tx, audit: async () => {}, emit: async () => {} };
    const passed = async (p: { user: string; by: string; bundle: string; reason: 'SKILL_GAP' | 'MANDATORY'; start: string; due: string; passedAt: string; passedCourses: string[]; scores?: number[] }) => {
      const b = BUNDLES.find((x) => x.key === p.bundle)!;
      const assignmentId = newId();
      const allPassed = b.courses.every((k) => p.passedCourses.includes(k));
      await tx
        .insertInto('assignments')
        .values({ id: assignmentId, tenant_id: tenantId, assignee_id: userIds[p.user]!, assigned_by_id: userIds[p.by]!, bundle_id: bundleIds[p.bundle]!, reason: p.reason, start_date: p.start, due_date: p.due, scheduled_hours_per_day: null, status: allPassed ? 'COMPLETED' : 'ACTIVE' })
        .execute();
      const certificates: string[] = [];
      for (const key of b.courses) {
        const c = courseInfo[key]!;
        const done = p.passedCourses.includes(key);
        const enrollmentId = newId();
        const at = new Date(p.passedAt);
        await tx
          .insertInto('enrollments')
          .values({ id: enrollmentId, assignment_id: assignmentId, course_id: c.id, course_version_id: c.versionId, allowed_attempts: c.maxAttempts, status: done ? 'PASSED' : 'NOT_STARTED', progress_pct: done ? 100 : 0, started_at: done ? at : null, completed_at: done ? at : null })
          .execute();
        if (!done) continue;
        const course = COURSES.find((x) => x.key === key)!;
        // Quiz attempts behind the pass, one hour apart, the last one passing (for the reports, ADR-019).
        const scores = p.scores ?? [];
        for (const [i, score] of scores.entries()) {
          const ok = i === scores.length - 1;
          const started = new Date(at.getTime() - (scores.length - i) * 3_600_000);
          await tx
            .insertInto('attempts')
            .values({
              id: newId(),
              enrollment_id: enrollmentId,
              course_version_id: c.versionId,
              attempt_number: i + 1,
              status: ok ? 'PASSED' : 'FAILED',
              started_at: started,
              submitted_at: new Date(started.getTime() + 20 * 60_000),
              score,
              passed: ok,
              randomization_seed: `demo-${i + 1}`,
            })
            .execute();
        }
        const issued = await issuer.issue(seedCtx, {
          enrollmentId,
          tenantId,
          userId: userIds[p.user]!,
          course: { id: c.id, title: c.title },
          version: { id: c.versionId, number: 1, moduleType: c.moduleType, passingScore: course.passing, estimatedHours: course.hours, certificate: authoredConfig[key]?.certificate ?? null },
          attemptId: null,
          now: at,
        });
        if (issued) certificates.push(issued.id);
      }
      return certificates;
    };
    await passed({ user: 'kiran', by: 'mgrEng', bundle: 'AI-TOOL-USAGE', reason: 'SKILL_GAP', start: '2026-12-02', due: '2026-12-04', passedAt: '2026-12-03T14:20:00Z', passedCourses: ['aiTools'], scores: [90] });
    await passed({ user: 'liam', by: 'mgrSales', bundle: 'SECURITY-MANDATORY', reason: 'MANDATORY', start: '2026-12-02', due: '2026-12-31', passedAt: '2026-12-04T10:05:00Z', passedCourses: ['security'], scores: [60, 85] });
    const [revoked] = await passed({ user: 'priya', by: 'mgrEng', bundle: 'AI-TOOL-USAGE', reason: 'SKILL_GAP', start: '2026-12-02', due: '2026-12-04', passedAt: '2026-12-02T16:45:00Z', passedCourses: ['aiTools'], scores: [80] });
    if (revoked) {
      await tx
        .updateTable('certificates')
        .set({ revoked_at: new Date('2026-12-07T09:30:00Z'), revoked_by: lndId, revoke_reason: 'Passed on a shared computer; retake requested.' })
        .where('id', '=', revoked)
        .execute();
    }

    return { tenantId, users: userIds };
  });
}
