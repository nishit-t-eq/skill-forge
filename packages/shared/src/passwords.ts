import { z } from 'zod';

/** Password sign-in, the fallback to Google (ADR-015). */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
/** Wrong passwords in a row before the account locks, and for how long. */
export const MAX_FAILED_SIGN_INS = 5;
export const LOCK_MINUTES = 15;
/** How long a temporary password set by an admin stays valid. */
export const TEMPORARY_PASSWORD_HOURS = 72;

// Passwords that are long enough but guessed first. Compared in lower case without spaces.
const COMMON = new Set([
  'password1234', 'password12345', 'password123456', 'passwordpassword', '123456789012', '1234567890123',
  'qwertyuiopas', 'qwerty123456', 'qwertyuiop12', '1q2w3e4r5t6y', 'iloveyou1234', 'welcome12345',
  'welcome123456', 'letmein12345', 'administrator', 'admin1234567', 'changeme1234', 'abcdefghijkl',
  'abc123456789', 'aaaaaaaaaaaa', '111111111111', '000000000000', 'skillforge123', 'skillforge1234',
  'trustno11234', 'football1234', 'baseball1234', 'sunshine1234', 'princess1234', 'superman1234',
]);

/** Problems with a new password, in words a person can act on. Empty when the password is fine. */
export function passwordProblems(password: string, email: string | null = null): string[] {
  const problems: string[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) problems.push(`Use at least ${PASSWORD_MIN_LENGTH} characters.`);
  if (password.length > PASSWORD_MAX_LENGTH) problems.push(`Use at most ${PASSWORD_MAX_LENGTH} characters.`);
  const plain = password.toLowerCase().replace(/\s+/g, '');
  if (COMMON.has(plain) || /^(.)\1+$/.test(plain)) problems.push('This password is too easy to guess. Try a few unrelated words.');
  const name = email?.split('@')[0]?.toLowerCase();
  if (name && name.length >= 3 && plain.includes(name.replace(/[^a-z0-9]/g, ''))) {
    problems.push('Do not use your email name in the password.');
  }
  return problems;
}

export const passwordSignInSchema = z.object({
  email: z.string().trim().email().max(190),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});
export type PasswordSignInInput = z.infer<typeof passwordSignInSchema>;

export const firstPasswordSchema = z.object({
  changeToken: z.string().min(20).max(2000),
  newPassword: z.string().max(PASSWORD_MAX_LENGTH),
});
export type FirstPasswordInput = z.infer<typeof firstPasswordSchema>;

export const changePasswordSchema = z.object({
  currentPassword: z.string().max(PASSWORD_MAX_LENGTH),
  newPassword: z.string().max(PASSWORD_MAX_LENGTH),
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/** Signing in with a temporary password: choose a new one before a session starts. */
export interface PasswordChangeRequired {
  passwordChangeRequired: true;
  changeToken: string;
  email: string;
}

export interface TemporaryPasswordResult {
  temporaryPassword: string;
  expiresAt: string;
}

/** Password sign-in state of a user, for admins. */
export type PasswordStatus = 'NONE' | 'TEMPORARY' | 'EXPIRED' | 'SET' | 'LOCKED';
