import { describe, expect, it } from 'vitest';
import { generateTemporaryPassword, hashPassword, verifyPassword } from './password-hash';

describe('password hashing', () => {
  it('verifies the right password and refuses a wrong one', async () => {
    const stored = await hashPassword('river lantern copper ninety');
    expect(stored).toMatch(/^scrypt\$15\$8\$3\$/);
    expect(await verifyPassword('river lantern copper ninety', stored)).toEqual({ ok: true, needsRehash: false });
    expect((await verifyPassword('river lantern copper ninety!', stored)).ok).toBe(false);
  });

  it('salts every hash', async () => {
    expect(await hashPassword('same password here')).not.toBe(await hashPassword('same password here'));
  });

  it('asks for a new hash when the settings were older, and refuses malformed hashes', async () => {
    const { scryptSync, randomBytes } = await import('node:crypto');
    const salt = randomBytes(16);
    const key = scryptSync('older settings pass', salt, 64, { N: 2 ** 14, r: 8, p: 1 });
    const old = ['scrypt', 14, 8, 1, salt.toString('base64'), key.toString('base64')].join('$');
    expect(await verifyPassword('older settings pass', old)).toEqual({ ok: true, needsRehash: true });
    expect((await verifyPassword('x', 'plain-text')).ok).toBe(false);
    expect((await verifyPassword('x', 'scrypt$40$8$1$aa$bb')).ok).toBe(false);
  });

  it('generates readable temporary passwords', () => {
    const a = generateTemporaryPassword();
    expect(a).toMatch(/^[a-hjkmnp-zA-HJ-NP-Z2-9]{4}(-[a-hjkmnp-zA-HJ-NP-Z2-9]{4}){3}$/);
    expect(generateTemporaryPassword()).not.toBe(a);
  });
});
