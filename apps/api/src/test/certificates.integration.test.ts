import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CertificateItem, CertificateListResponse, CertificatePayload, CourseDetail, CourseListItem, LearnerAttempt, LearningRecord, PublicCertificate } from '@skillforge/shared';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../common/unit-of-work';
import type { DB } from '../db/database';
import { CertificateIssuer } from '../modules/certificates/certificate-issuer';
import { checkSignature } from '../modules/certificates/certificate-signing';
import { pdf as pdfFile } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR, testConfig } from './helpers';
import { enroll, mcq, publishCourse, type PublishedCourse } from './learning-fixtures';
import { clock } from '../common/clock';

describe('certificates (ADR-018)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let quiz: PublishedCourse;
  let noCert: PublishedCourse;
  const secret = testConfig().CERT_SIGNING_SECRET;

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'manager.sales', 'ravi', 'priya', 'tomas', 'liam']) tokens[who] = (await login(app, who)).token;
    quiz = await publishCourse(app, tokens.lnd!, {
      title: 'Clean Desk Quiz',
      files: [{ body: pdfFile(1), name: 'Clean desk.pdf', role: 'SUPPLEMENTAL' }],
      questions: [mcq('Lock your screen')],
      test: { shuffle: false, revealRule: 'AFTER_PASS_OR_LAST', hintsAllowed: false },
      passingScore: 50,
      certificate: { enabled: true, validMonths: 12 },
    });
    noCert = await publishCourse(app, tokens.lnd!, {
      title: 'Desk Quiz Without Certificate',
      files: [{ body: pdfFile(2), name: 'Tidy desk.pdf', role: 'SUPPLEMENTAL' }],
      questions: [mcq('Tidy up')],
      test: { shuffle: false, revealRule: 'AFTER_PASS_OR_LAST', hintsAllowed: false },
      passingScore: 50,
      certificate: null,
    });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const pass = async (who: string, enrollmentId: string) => {
    const a = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as(who)).expect(201)).body as LearnerAttempt;
    for (const q of a.questions) await http().put(`/api/v1/my/attempts/${a.id}/answers/${q.key}`).set(as(who)).send({ optionIds: ['a'] }).expect(200);
    const done = (await http().post(`/api/v1/my/attempts/${a.id}/submit`).set(as(who)).expect(200)).body as LearnerAttempt;
    expect(done.status).toBe('PASSED');
    return a.id;
  };

  describe('course setting', () => {
    it('is on for a new Quiz and off for a new Practice Test, which cannot turn it on', async () => {
      const q = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Fresh Quiz', moduleType: 'ASSET_QUIZ' }).expect(201)).body as CourseDetail;
      expect(q.draft.config.certificate).toEqual({ enabled: true, validMonths: null });
      const p = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Fresh Practice', moduleType: 'PRACTICE_TEST' }).expect(201)).body as CourseDetail;
      expect(p.draft.config.certificate).toBeNull();
      const res = await http()
        .put(`/api/v1/courses/${p.id}/draft`)
        .set(as('lnd'))
        .send({ config: { contentItems: [], test: null, certificate: { enabled: true, validMonths: null } }, estimatedHours: 1, passingScore: null, maxAttempts: null, timeLimitMinutes: null, isProctored: false })
        .expect(422);
      expect(res.body.error.code).toBe('CERTIFICATE_NOT_ALLOWED');
      const bad = await http()
        .put(`/api/v1/courses/${q.id}/draft`)
        .set(as('lnd'))
        .send({ config: { contentItems: [], certificate: { enabled: true, validMonths: 121 } }, estimatedHours: 1, passingScore: 70, maxAttempts: 3, timeLimitMinutes: null, isProctored: false });
      expect(bad.status).toBe(400);
    });

    it('leaves the published demo courses unchanged, and names a change in the version summary', async () => {
      const list = (await http().get('/api/v1/courses').set(as('lnd')).expect(200)).body as CourseListItem[];
      expect(list.filter((c) => c.currentVersion != null && c.hasUnpublishedChanges)).toEqual([]);

      const draft = (await http().get(`/api/v1/courses/${quiz.courseId}`).set(as('lnd')).expect(200)).body as CourseDetail;
      expect(draft.draft.config.certificate).toEqual({ enabled: true, validMonths: 12 });
      await http()
        .put(`/api/v1/courses/${quiz.courseId}/draft`)
        .set(as('lnd'))
        .send({
          config: { ...draft.draft.config, certificate: { enabled: true, validMonths: 24 } },
          estimatedHours: 1,
          passingScore: 50,
          maxAttempts: 3,
          timeLimitMinutes: null,
          isProctored: false,
        })
        .expect(200);
      const published = (await http().post(`/api/v1/courses/${quiz.courseId}/publish`).set(as('lnd')).expect(200)).body as CourseDetail;
      expect(published.currentVersion!.changeSummary).toContainEqual({
        field: 'certificate',
        label: 'Certificate when passed',
        before: 'On, valid for 12 months',
        after: 'On, valid for 24 months',
      });
      quiz = { ...quiz, versionId: published.currentVersion!.id };
    });
  });

  let ravisEnrollment: string;
  let cert: CertificateItem;

  describe('issuing', () => {
    it('issues one signed certificate in the same step that passes the course', async () => {
      ravisEnrollment = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.mgrEng!, courseId: quiz.courseId });
      const attemptId = await pass('ravi', ravisEnrollment);
      const rows = await db.selectFrom('certificates').selectAll().where('enrollment_id', '=', ravisEnrollment).execute();
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      const payload = row.payload_json as unknown as CertificatePayload;
      expect(payload).toMatchObject({
        version: '1.0',
        credential_uuid: row.credential_uuid,
        recipient: { user_id: users.ravi, full_name: 'RAVI KUMAR SHAH', employee_code: 'E101' },
        achievement: { course_id: quiz.courseId, course_title: 'Clean Desk Quiz', course_version: 2, module_type: 'ASSET_QUIZ', score: 100, passing_score: 50, hours_earned: 1 },
        evidence: { enrollment_id: ravisEnrollment, attempt_id: attemptId, integrity_verdict: null },
        issuer: { tenant_id: tenantId, name: 'SkillForge Demo', verification_base_url: 'http://localhost:5173/verify' },
      });
      expect(JSON.stringify(payload)).not.toMatch(/@skillforge\.test|email/);
      expect(row.credential_uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
      expect(checkSignature(payload, row.signature_hash, row.signing_key_id, secret)).toBe('VALID');
      // Valid for 24 months, the setting of the version Ravi took.
      const months = (new Date(row.expires_at!).getUTCFullYear() - new Date(row.issued_at).getUTCFullYear()) * 12 + new Date(row.expires_at!).getUTCMonth() - new Date(row.issued_at).getUTCMonth();
      expect(months).toBe(24);
      const audit = await db.selectFrom('audit_logs').select(['action', 'details']).where('resource_id', '=', row.id).execute();
      expect(audit.map((a) => a.action)).toEqual(['certificate.issue']);
      const events = await db.selectFrom('domain_events').select('event_type').where('aggregate_id', '=', row.id).execute();
      expect(events.map((e) => e.event_type)).toEqual(['certificate.issued']);
    });

    it('never issues a second certificate for the same enrollment', async () => {
      const issuer = CertificateIssuer.fromConfig(testConfig());
      const again = await new UnitOfWork(db).run({ tenantId, userId: null, email: null }, null, (ctx) =>
        issuer.issue(ctx, {
          enrollmentId: ravisEnrollment,
          tenantId,
          userId: users.ravi!,
          course: { id: quiz.courseId, title: 'Clean Desk Quiz' },
          version: { id: quiz.versionId, number: 2, moduleType: 'ASSET_QUIZ', passingScore: 50, estimatedHours: 1, certificate: { enabled: true, validMonths: null } },
          attemptId: null,
          now: clock.now(),
        }),
      );
      expect(again).toBeNull();
      expect(await db.selectFrom('certificates').select('id').where('enrollment_id', '=', ravisEnrollment).execute()).toHaveLength(1);
    });

    it('issues nothing when the course has the setting off', async () => {
      const e = await enroll(db, { tenantId, userId: users.tomas!, byUserId: users.lnd!, courseId: noCert.courseId });
      await pass('tomas', e);
      expect(await db.selectFrom('certificates').select('id').where('enrollment_id', '=', e).execute()).toHaveLength(0);
    });

    it('lists the certificate for its owner only', async () => {
      const mine = (await http().get('/api/v1/my/certificates').set(as('ravi')).expect(200)).body as CertificateItem[];
      expect(mine).toHaveLength(1);
      cert = mine[0]!;
      expect(cert).toMatchObject({ status: 'VALID', course: { id: quiz.courseId, title: 'Clean Desk Quiz' }, versionNumber: 2, recipient: { fullName: 'RAVI KUMAR SHAH' }, revokedAt: null, verifyPath: `/verify/${cert.credentialUuid}` });
      expect((await http().get('/api/v1/my/certificates').set(as('tomas')).expect(200)).body).toEqual([]);
    });
  });

  describe('public verification', () => {
    it('shows only the public facts, without sign-in', async () => {
      const res = await http().get(`/api/v1/public/certificates/${cert.credentialUuid}`).expect(200);
      const body = res.body as PublicCertificate;
      expect(Object.keys(body).sort()).toEqual(['completedByHand', 'courseTitle', 'courseVersion', 'credentialUuid', 'expiresAt', 'fullName', 'issuedAt', 'issuerName', 'revokedAt', 'signature', 'status']);
      expect(body).toMatchObject({ fullName: 'RAVI KUMAR SHAH', courseTitle: 'Clean Desk Quiz', courseVersion: 2, status: 'VALID', revokedAt: null, issuerName: 'SkillForge Demo', signature: 'VALID', completedByHand: false });
      expect(JSON.stringify(body)).not.toMatch(/E101|@skillforge|score|user/i);
      expect(res.headers['ratelimit-limit']).toBeDefined();
    });

    it('answers 404 for an unknown or malformed number', async () => {
      await http().get('/api/v1/public/certificates/00000000-0000-4000-8000-000000000000').expect(404);
      await http().get('/api/v1/public/certificates/not-a-number').expect(404);
    });

    it('tells a changed record from one signed with another secret', async () => {
      const row = await db.selectFrom('certificates').select(['id', 'payload_json', 'signing_key_id']).where('credential_uuid', '=', cert.credentialUuid).executeTakeFirstOrThrow();
      const payload = row.payload_json as unknown as CertificatePayload;
      const changed = { ...payload, achievement: { ...payload.achievement, course_title: 'Something Else' } };
      await db.updateTable('certificates').set({ payload_json: JSON.stringify(changed) }).where('id', '=', row.id).execute();
      expect((await http().get(`/api/v1/public/certificates/${cert.credentialUuid}`).expect(200)).body.signature).toBe('MISMATCH');
      await db.updateTable('certificates').set({ payload_json: JSON.stringify(payload), signing_key_id: '0123456789abcdef' }).where('id', '=', row.id).execute();
      expect((await http().get(`/api/v1/public/certificates/${cert.credentialUuid}`).expect(200)).body.signature).toBe('UNKNOWN_KEY');
      await db.updateTable('certificates').set({ signing_key_id: row.signing_key_id }).where('id', '=', row.id).execute();
      await db.updateTable('certificates').set({ expires_at: new Date('2099-01-01T00:00:00Z') }).where('id', '=', row.id).execute();
      expect((await http().get(`/api/v1/public/certificates/${cert.credentialUuid}`).expect(200)).body.signature).toBe('MISMATCH');
      await db.updateTable('certificates').set({ expires_at: payload.expires_at ? new Date(payload.expires_at) : null }).where('id', '=', row.id).execute();
      expect((await http().get(`/api/v1/public/certificates/${cert.credentialUuid}`).expect(200)).body.signature).toBe('VALID');
    });
  });

  describe('PDF', () => {
    const pdf = (who: string) => http().get(`/api/v1/certificates/${cert.id}/pdf`).set(as(who)).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

    it('downloads for the owner, the manager, L&D, Super Admin and Auditor', async () => {
      for (const who of ['ravi', 'manager.eng', 'lnd', 'admin', 'auditor']) {
        const res = await pdf(who).expect(200);
        expect(res.headers['content-type']).toBe('application/pdf');
        expect(res.headers['content-disposition']).toMatch(/^attachment; filename="certificate-clean-desk-quiz-/);
        expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
      }
    });

    it('is not found for anyone else', async () => {
      await pdf('manager.sales').expect(404);
      await pdf('priya').expect(404);
      await http().get(`/api/v1/certificates/${cert.id}/pdf`).expect(401);
    });
  });

  describe('register', () => {
    it('shows everyone to tenant-wide roles and only the team to a manager', async () => {
      const all = (await http().get('/api/v1/certificates').set(as('lnd')).expect(200)).body as CertificateListResponse;
      expect(all.total).toBe(4);
      expect(all.items.map((i) => i.recipient.fullName).sort()).toEqual(['KIRAN JOSHI', 'LIAM OCONNOR', 'PRIYA MEHRA DESAI', 'RAVI KUMAR SHAH']);
      expect(all.courses.map((c) => c.title)).toEqual(['Clean Desk Quiz', 'Responsible AI Tool Usage', 'Security Awareness']);
      expect(((await http().get('/api/v1/certificates').set(as('auditor')).expect(200)).body as CertificateListResponse).total).toBe(4);
      const sales = (await http().get('/api/v1/certificates').set(as('manager.sales')).expect(200)).body as CertificateListResponse;
      expect(sales.items.map((i) => i.recipient.fullName)).toEqual(['LIAM OCONNOR']);
      expect(sales.courses.map((c) => c.title)).toEqual(['Security Awareness']);
      await http().get('/api/v1/certificates').set(as('ravi')).expect(403);
    });

    it('filters by status, course and person', async () => {
      const get = async (query: Record<string, string>) =>
        ((await http().get('/api/v1/certificates').query(query).set(as('lnd')).expect(200)).body as CertificateListResponse).items.map((i) => i.recipient.fullName);
      expect(await get({ status: 'REVOKED' })).toEqual(['PRIYA MEHRA DESAI']);
      expect((await get({ status: 'VALID' })).sort()).toEqual(['KIRAN JOSHI', 'LIAM OCONNOR', 'RAVI KUMAR SHAH']);
      expect(await get({ status: 'EXPIRED' })).toEqual([]);
      expect(await get({ courseId: quiz.courseId })).toEqual(['RAVI KUMAR SHAH']);
      expect(await get({ q: 'kiran' })).toEqual(['KIRAN JOSHI']);
      expect(await get({ q: 'E202' })).toEqual(['LIAM OCONNOR']);
      expect(await get({ q: '%' })).toEqual([]);
    });

    it('shows the certificate in the manager’s course details', async () => {
      const record = (await http().get(`/api/v1/enrollments/${ravisEnrollment}/learning-record`).set(as('manager.eng')).expect(200)).body as LearningRecord;
      expect(record.certificate).toMatchObject({ id: cert.id, status: 'VALID', verifyPath: cert.verifyPath });
    });
  });

  describe('revoking', () => {
    it('is for L&D Admins and Super Admins only, with a reason', async () => {
      await http().post(`/api/v1/certificates/${cert.id}/revoke`).set(as('auditor')).send({ reason: 'Not allowed here' }).expect(403);
      await http().post(`/api/v1/certificates/${cert.id}/revoke`).set(as('manager.eng')).send({ reason: 'Not allowed here' }).expect(403);
      await http().post(`/api/v1/certificates/${cert.id}/revoke`).set(as('lnd')).send({ reason: 'no' }).expect(400);
      await http().post(`/api/v1/certificates/${cert.id}/revoke`).set(as('lnd')).send({}).expect(400);
    });

    it('revokes, audits the reason and shows the revoke date publicly without the reason', async () => {
      const res = (await http().post(`/api/v1/certificates/${cert.id}/revoke`).set(as('lnd')).send({ reason: 'Answers were shared in a chat group' }).expect(200)).body as CertificateItem;
      expect(res).toMatchObject({ status: 'REVOKED', revokeReason: 'Answers were shared in a chat group' });
      const audit = await db.selectFrom('audit_logs').select(['action', 'details', 'actor_id']).where('resource_id', '=', cert.id).where('action', '=', 'certificate.revoke').executeTakeFirstOrThrow();
      expect(audit.actor_id).toBe(users.lnd);
      expect(audit.details).toMatchObject({ reason: 'Answers were shared in a chat group', statusBefore: 'VALID' });
      const pub = (await http().get(`/api/v1/public/certificates/${cert.credentialUuid}`).expect(200)).body as PublicCertificate;
      expect(pub.status).toBe('REVOKED');
      expect(pub.revokedAt).toBe(res.revokedAt);
      expect(JSON.stringify(pub)).not.toMatch(/chat group/);
      // Revoking does not touch the signed record.
      expect(pub.signature).toBe('VALID');
      expect((await http().post(`/api/v1/certificates/${cert.id}/revoke`).set(as('admin')).send({ reason: 'Second time round' }).expect(409)).body.error.code).toBe('ALREADY_REVOKED');
    });
  });

  describe('demo data', () => {
    it('has signed certificates for the passed demo enrollments', async () => {
      const rows = await db
        .selectFrom('certificates as c')
        .innerJoin('enrollments as e', 'e.id', 'c.enrollment_id')
        .select(['c.payload_json', 'c.signature_hash', 'c.signing_key_id', 'c.revoked_at', 'e.status'])
        .where('c.user_id', 'in', [users.kiran!, users.liam!, users.priya!])
        .execute();
      expect(rows).toHaveLength(3);
      for (const r of rows) {
        expect(r.status).toBe('PASSED');
        expect(checkSignature(r.payload_json, r.signature_hash, r.signing_key_id, secret)).toBe('VALID');
      }
      expect(rows.filter((r) => r.revoked_at)).toHaveLength(1);
      const liam = (await http().get('/api/v1/my/certificates').set(as('liam')).expect(200)).body as CertificateItem[];
      expect(liam).toMatchObject([{ course: { title: 'Security Awareness' }, status: 'VALID', expiresAt: '2027-12-04T10:05:00.000Z' }]);
    });
  });
});
