import type { CertificatePayload } from '@skillforge/shared';
import { describe, expect, it } from 'vitest';
import { readPdf } from '../../test/read-pdf';
import { canonicalJson } from '../../common/canonical-json';
import { checkSignature, signingKeyId, signPayload } from './certificate-signing';
import { InternalPdfExporter, OpenBadgeV3Exporter, type CertificateEntity } from './exporters';

const payload: CertificatePayload = {
  version: '1.0',
  credential_uuid: '6f1c1f5e-1c55-4a3e-9d55-0d1f3b1f2a11',
  issued_at: '2026-12-16T10:00:00.000Z',
  expires_at: null,
  recipient: { user_id: '0190a000-0000-7000-8000-000000000001', full_name: 'NINA PETROVA', employee_code: 'E106' },
  achievement: {
    course_id: '0190a000-0000-7000-8000-000000000002',
    course_title: 'Security Awareness',
    course_version: 3,
    module_type: 'ASSET_QUIZ',
    score: 92,
    passing_score: 80,
    hours_earned: 1.5,
  },
  evidence: { enrollment_id: '0190a000-0000-7000-8000-000000000003', attempt_id: null, integrity_verdict: null },
  issuer: { tenant_id: '0190a000-0000-7000-8000-000000000004', name: 'SkillForge Demo', verification_base_url: 'https://learn.skillforge.test/verify' },
};

const entity: CertificateEntity = {
  id: '0190a000-0000-7000-8000-000000000005',
  credentialUuid: payload.credential_uuid,
  payload,
  issuedAt: new Date(payload.issued_at),
  expiresAt: new Date('2027-12-16T10:00:00.000Z'),
  revokedAt: null,
  verificationUrl: `https://learn.skillforge.test/verify/${payload.credential_uuid}`,
};

describe('canonical JSON (RFC 8785 style)', () => {
  it('sorts keys at every level and leaves out spaces', () => {
    expect(canonicalJson({ b: [3, { z: true, a: null }], a: 'x' })).toBe('{"a":"x","b":[3,{"a":null,"z":true}]}');
  });

  it('sorts keys by UTF-16 code units and escapes like JSON', () => {
    expect(canonicalJson({ é: 1, z: 2, Z: 3, '\u20ac': 4 })).toBe('{"Z":3,"z":2,"é":1,"€":4}');
    expect(canonicalJson({ s: 'line\nbreak "quoted"' })).toBe('{"s":"line\\nbreak \\"quoted\\""}');
  });

  it('writes numbers the shortest way', () => {
    expect(canonicalJson([1.5, 100, 1e21, -0, 0.1])).toBe('[1.5,100,1e+21,0,0.1]');
  });

  it('gives the same text for the same content in any key order', () => {
    const reordered = Object.fromEntries(Object.entries(payload).reverse());
    expect(canonicalJson(reordered)).toBe(canonicalJson(payload));
  });
});

describe('certificate signature', () => {
  const secret = 'a-test-signing-secret-of-at-least-32-chars';

  it('is a 64-character HMAC-SHA256 that checks out with the same secret', () => {
    const sig = signPayload(payload, secret);
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(checkSignature(payload, sig, signingKeyId(secret), secret)).toBe('VALID');
  });

  it('does not match a changed record', () => {
    const sig = signPayload(payload, secret);
    const changed = { ...payload, recipient: { ...payload.recipient, full_name: 'SOMEONE ELSE' } };
    expect(checkSignature(changed, sig, signingKeyId(secret), secret)).toBe('MISMATCH');
    expect(checkSignature(payload, 'abc', signingKeyId(secret), secret)).toBe('MISMATCH');
  });

  it('cannot be checked after the secret is replaced', () => {
    const sig = signPayload(payload, secret);
    const other = 'another-signing-secret-of-at-least-32-chars';
    expect(checkSignature(payload, sig, signingKeyId(secret), other)).toBe('UNKNOWN_KEY');
    expect(signingKeyId(secret)).toMatch(/^[0-9a-f]{16}$/);
    expect(signingKeyId(secret)).not.toBe(signingKeyId(other));
  });
});

describe('Open Badges 3.0 exporter (spec test case 15)', () => {
  it('returns a valid, unsigned Open Badges 3.0 JSON-LD credential', async () => {
    const out = await new OpenBadgeV3Exporter().generate(entity);
    expect(out).toMatchObject({ mimeType: 'application/ld+json', extension: 'json' });
    const vc = JSON.parse(out.buffer.toString('utf8')) as Record<string, unknown>;
    expect(vc['@context']).toEqual(['https://www.w3.org/ns/credentials/v2', 'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json']);
    expect(vc).toMatchObject({
      id: `urn:uuid:${payload.credential_uuid}`,
      type: ['VerifiableCredential', 'OpenBadgeCredential'],
      issuer: { id: 'https://learn.skillforge.test', type: ['Profile'], name: 'SkillForge Demo' },
      validFrom: '2026-12-16T10:00:00.000Z',
      validUntil: '2027-12-16T10:00:00.000Z',
      credentialSubject: {
        type: ['AchievementSubject'],
        achievement: { type: ['Achievement'], name: 'Security Awareness', criteria: { narrative: 'Pass the course with at least 80%.' } },
      },
    });
    expect(vc).not.toHaveProperty('proof');
    expect(JSON.stringify(vc)).not.toMatch(/E106|employee|"score"|user_id/);
  });

  it('leaves out the end date of a certificate that never expires', async () => {
    const vc = new OpenBadgeV3Exporter().credential({ ...entity, expiresAt: null });
    expect(vc).not.toHaveProperty('validUntil');
  });
});

describe('PDF exporter', () => {
  it('makes an A4 landscape PDF', async () => {
    const out = await new InternalPdfExporter().generate(entity);
    expect(out).toMatchObject({ mimeType: 'application/pdf', extension: 'pdf' });
    const text = out.buffer.toString('latin1');
    expect(text.startsWith('%PDF-')).toBe(true);
    expect(text).toMatch(/\/MediaBox \[0 0 841\.89 595\.28\]/);
  });

  it('prints names and titles in Hindi and Gujarati (TD-RC2)', async () => {
    const generate = (full_name: string, course_title: string) =>
      new InternalPdfExporter().generate({ ...entity, payload: { ...payload, recipient: { ...payload.recipient, full_name }, achievement: { ...payload.achievement, course_title } } });
    const hindi = readPdf((await generate('श्रीकृष्ण चतुर्वेदी', 'कार्यस्थल सुरक्षा')).buffer).text.split('\n');
    expect(hindi).toEqual(expect.arrayContaining(['श्रीकृष्ण चतुर्वेदी', 'कार्यस्थल सुरक्षा', payload.credential_uuid, 'Issued on 16 December 2026   ·   Valid until 16 December 2027']));
    const gujarati = readPdf((await generate('જીજ્ઞેશ બ્રહ્મભટ્ટ', 'Security Awareness')).buffer).text.split('\n');
    expect(gujarati).toEqual(expect.arrayContaining(['જીજ્ઞેશ બ્રહ્મભટ્ટ', 'Security Awareness']));
  });

  it('is one page, small, and the same file each time it is downloaded', async () => {
    const exporter = new InternalPdfExporter();
    const [a, b] = [await exporter.generate(entity), await exporter.generate(entity)];
    expect(a.buffer.equals(b.buffer)).toBe(true);
    expect(readPdf(a.buffer).pages).toBe(1);
    expect(a.buffer.length).toBeLessThan(40_000);
  });
});
