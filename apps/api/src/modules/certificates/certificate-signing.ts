import type { SignatureCheck } from '@skillforge/shared';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '../../common/canonical-json';

/**
 * Certificate signatures (ADR-018): HMAC-SHA256 over the canonical JSON of the payload (sorted keys,
 * no spaces, RFC 8785 style), keyed with CERT_SIGNING_SECRET.
 */

/** Names the secret without revealing it: the first 16 hex characters of its SHA-256. */
export const signingKeyId = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16);

export function signPayload(payload: unknown, secret: string): string {
  return createHmac('sha256', secret).update(canonicalJson(payload), 'utf8').digest('hex');
}

/**
 * VALID when the signature matches; UNKNOWN_KEY when the certificate was signed with another secret
 * (rotated), so it cannot be checked; MISMATCH when it was signed with this secret but the stored record
 * no longer matches.
 */
export function checkSignature(payload: unknown, signature: string, keyId: string, secret: string): SignatureCheck {
  if (keyId !== signingKeyId(secret)) return 'UNKNOWN_KEY';
  const expected = Buffer.from(signPayload(payload, secret), 'hex');
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected) ? 'VALID' : 'MISMATCH';
}
