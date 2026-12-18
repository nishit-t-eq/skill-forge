import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Webhook signing secrets (ADR-023). A secret must be readable to sign each request, so it is stored
 * encrypted (AES-256-GCM), not hashed. The encryption key is derived from CERT_SIGNING_SECRET, which
 * never changes in normal operation. If it is ever changed, every endpoint needs a new secret.
 */
const VERSION = 'v1';

export function webhookEncryptionKey(rootSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', rootSecret, 'skillforge', 'webhook-secret-encryption-v1', 32));
}

/** A new endpoint secret, shown once: `whsec_` and 43 characters (256 random bits). */
export const generateWebhookSecret = () => `whsec_${randomBytes(32).toString('base64url')}`;

export function encryptWebhookSecret(secret: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join(':');
}

/** Throws when the value was encrypted with another key (CERT_SIGNING_SECRET changed) or was altered. */
export function decryptWebhookSecret(stored: string, key: Buffer): string {
  const [version, iv, tag, data] = stored.split(':');
  if (version !== VERSION || !iv || !tag || !data) throw new Error('Unknown webhook secret format');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

/** `X-SkillForge-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + raw body)>` (master spec 13.1). */
export function signWebhook(secret: string, rawBody: string, unixSeconds: number): string {
  const v1 = createHmac('sha256', secret).update(`${unixSeconds}.${rawBody}`, 'utf8').digest('hex');
  return `t=${unixSeconds},v1=${v1}`;
}
