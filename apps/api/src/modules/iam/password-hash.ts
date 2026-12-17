import { randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Password hashing with Node's built-in scrypt (ADR-015). The stored string records its settings,
 * `scrypt$<log2 N>$<r>$<p>$<salt>$<key>`, so they can be raised later; older hashes are then
 * replaced at the person's next sign-in.
 */
const CURRENT = { logN: 15, r: 8, p: 3 };
const KEY_BYTES = 64;
const SALT_BYTES = 16;

function scrypt(password: string, salt: Buffer, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize('NFKC'), salt, KEY_BYTES, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

const options = (logN: number, r: number, p: number): ScryptOptions => ({
  N: 2 ** logN,
  r,
  p,
  // scrypt needs about 128 * N * r bytes; allow twice that.
  maxmem: 256 * 2 ** logN * r + 1024 * 1024,
});

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const { logN, r, p } = CURRENT;
  const key = await scrypt(password, salt, options(logN, r, p));
  return ['scrypt', logN, r, p, salt.toString('base64'), key.toString('base64')].join('$');
}

/** Checks a password. `needsRehash` is true when the hash uses older settings than today's. */
export async function verifyPassword(password: string, stored: string): Promise<{ ok: boolean; needsRehash: boolean }> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return { ok: false, needsRehash: false };
  const [logN, r, p] = parts.slice(1, 4).map(Number) as [number, number, number];
  if (![logN, r, p].every((n) => Number.isInteger(n) && n > 0) || logN > 20 || r > 32 || p > 16) {
    return { ok: false, needsRehash: false };
  }
  const salt = Buffer.from(parts[4]!, 'base64');
  const expected = Buffer.from(parts[5]!, 'base64');
  const actual = await scrypt(password, salt, options(logN, r, p));
  const ok = actual.length === expected.length && timingSafeEqual(actual, expected);
  const needsRehash = ok && (logN !== CURRENT.logN || r !== CURRENT.r || p !== CURRENT.p);
  return { ok, needsRehash };
}

// A hash of a random password, checked when there is no account or no password, so a wrong
// email takes as long as a wrong password and cannot be told apart by timing.
let dummy: Promise<string> | null = null;
export async function spendVerifyTime(password: string): Promise<void> {
  dummy ??= hashPassword(randomBytes(18).toString('base64'));
  await verifyPassword(password, await dummy);
}

// No 0/O, 1/l/I: easy to read out or type from a note. 16 characters from 55 is about 92 bits.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** A temporary password for an admin to pass on, in groups of four: `abcd-efgh-jkmn-pqrs`. */
export function generateTemporaryPassword(): string {
  const chars = Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]!);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join('')).join('-');
}
