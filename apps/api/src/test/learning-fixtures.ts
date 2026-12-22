import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CertificateConfig, CourseDetail, QuestionItem, TestConfig } from '@skillforge/shared';
import request from 'supertest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';

/** Test fixtures for My Learning: publish a course through the API, then enroll an employee directly. */

export interface FileSpec {
  body: Buffer;
  name: string;
  role?: 'PRIMARY' | 'SUPPLEMENTAL';
  requiredPct?: number;
}

export interface CourseSpec {
  title: string;
  moduleType?: 'ASSET_QUIZ' | 'PRACTICE_TEST' | 'DESCRIPTIVE_EXAM';
  files?: FileSpec[];
  questions?: Record<string, unknown>[];
  test?: Omit<TestConfig, 'selection'> & { selection?: TestConfig['selection'] };
  passingScore?: number | null;
  maxAttempts?: number | null;
  timeLimitMinutes?: number | null;
  certificate?: CertificateConfig | null;
  /** Proctored exam (ADR-024). */
  isProctored?: boolean;
}

export interface PublishedCourse {
  courseId: string;
  versionId: string;
  assetIds: string[];
  questions: QuestionItem[];
}

export const mcq = (prompt: string, correct = 'a', points = 1) => ({
  type: 'MCQ_SINGLE',
  prompt,
  options: [
    { id: 'a', text: 'First', isCorrect: correct === 'a' },
    { id: 'b', text: 'Second', isCorrect: correct === 'b' },
    { id: 'c', text: 'Third', isCorrect: correct === 'c' },
  ],
  explanation: `Because of ${prompt}`,
  hint: `Hint for ${prompt}`,
  points,
  difficulty: 'EASY',
  tags: ['drill'],
});

export async function publishCourse(app: NestExpressApplication, token: string, spec: CourseSpec): Promise<PublishedCourse> {
  const http = () => request(app.getHttpServer());
  const auth = { authorization: `Bearer ${token}` };
  const assetIds: string[] = [];
  for (const f of spec.files ?? []) {
    const res = await http().post('/api/v1/assets').set(auth).attach('file', f.body, f.name).expect(201);
    assetIds.push(res.body.asset.id as string);
  }
  const questions: QuestionItem[] = [];
  for (const q of spec.questions ?? []) questions.push((await http().post('/api/v1/questions').set(auth).send(q).expect(201)).body);
  const moduleType = spec.moduleType ?? 'ASSET_QUIZ';
  const course = (await http().post('/api/v1/courses').set(auth).send({ title: spec.title, moduleType }).expect(201)).body as CourseDetail;
  const test: TestConfig | null = spec.test
    ? { ...spec.test, selection: spec.test.selection ?? { mode: 'FIXED', questionIds: questions.map((q) => q.id) } }
    : null;
  await http()
    .put(`/api/v1/courses/${course.id}/draft`)
    .set(auth)
    .send({
      config: {
        contentItems: (spec.files ?? []).map((f, i) => ({
          assetId: assetIds[i],
          role: f.role ?? 'PRIMARY',
          requiredPct: f.requiredPct ?? (f.role === 'SUPPLEMENTAL' ? 0 : 90),
        })),
        test,
        certificate: spec.certificate ?? null,
      },
      estimatedHours: 1,
      passingScore: spec.passingScore === undefined ? 70 : spec.passingScore,
      maxAttempts: spec.maxAttempts === undefined ? 3 : spec.maxAttempts,
      timeLimitMinutes: spec.timeLimitMinutes ?? null,
      isProctored: spec.isProctored ?? false,
    })
    .expect((res) => {
      if (res.status !== 200) throw new Error(`Saving the draft failed: ${JSON.stringify(res.body)}`);
    });
  const published = (await http().post(`/api/v1/courses/${course.id}/publish`).set(auth).expect(200)).body as CourseDetail;
  return { courseId: course.id, versionId: published.currentVersion!.id, assetIds, questions };
}

/** Assigns one published course to an employee, as an assignment would, and returns the enrollment id. */
export async function enroll(db: DB, opts: { tenantId: string; userId: string; byUserId: string; courseId: string }): Promise<string> {
  const course = await db
    .selectFrom('courses as c')
    .innerJoin('course_versions as v', 'v.id', 'c.current_version_id')
    .select(['v.id as versionId', 'v.max_attempts'])
    .where('c.id', '=', opts.courseId)
    .executeTakeFirstOrThrow();
  const bundle = await db.selectFrom('bundles').select('id').where('tenant_id', '=', opts.tenantId).executeTakeFirstOrThrow();
  const assignmentId = newId();
  const enrollmentId = newId();
  await db
    .insertInto('assignments')
    .values({
      id: assignmentId,
      tenant_id: opts.tenantId,
      assignee_id: opts.userId,
      assigned_by_id: opts.byUserId,
      bundle_id: bundle.id,
      reason: 'SKILL_GAP',
      start_date: '2026-12-17',
      due_date: '2026-12-31',
      scheduled_hours_per_day: 2,
    })
    .execute();
  await db
    .insertInto('enrollments')
    .values({
      id: enrollmentId,
      assignment_id: assignmentId,
      course_id: opts.courseId,
      course_version_id: course.versionId,
      allowed_attempts: course.max_attempts,
    })
    .execute();
  return enrollmentId;
}
