import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptWebhookSecret, encryptWebhookSecret, generateWebhookSecret, signWebhook, webhookEncryptionKey } from './webhook-secret';

describe('webhook secrets and signatures (ADR-023)', () => {
  const key = webhookEncryptionKey('a-certificate-signing-secret-of-enough-length');

  it('stores the secret encrypted and reads it back only with the same key', () => {
    const secret = generateWebhookSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const stored = encryptWebhookSecret(secret, key);
    expect(stored).not.toContain(secret.slice(6));
    expect(encryptWebhookSecret(secret, key)).not.toBe(stored);
    expect(decryptWebhookSecret(stored, key)).toBe(secret);
    expect(() => decryptWebhookSecret(stored, webhookEncryptionKey('another-certificate-signing-secret-value'))).toThrow();
    const [v, iv, tag, data] = stored.split(':') as [string, string, string, string];
    const flipped = Buffer.from(data, 'base64url');
    flipped[0] = flipped[0]! ^ 1;
    expect(() => decryptWebhookSecret([v, iv, tag, flipped.toString('base64url')].join(':'), key)).toThrow();
  });

  it('signs t + "." + raw body with HMAC-SHA256 (master spec 13.1)', () => {
    const body = '{"id":"evt_1","type":"assignment.created"}';
    const header = signWebhook('whsec_test', body, 1766053200);
    const expected = createHmac('sha256', 'whsec_test').update(`1766053200.${body}`).digest('hex');
    expect(header).toBe(`t=1766053200,v1=${expected}`);
  });
});
