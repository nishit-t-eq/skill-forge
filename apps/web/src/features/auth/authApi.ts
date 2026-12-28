import type { PasswordChangeRequired } from '@skillforge/shared';
import { api, type SessionResponse } from '@/lib/apiClient';

export interface AuthConfig {
  devLoginEnabled: boolean;
  googleEnabled: boolean;
  /** Email and password sign-in, the fallback when Google is unavailable (ADR-015). */
  passwordLoginEnabled?: boolean;
  /** People on this email domain sign in with their resource tracker password (ADR-034); null when off. */
  trackerSignIn?: { emailDomain: string } | null;
}

export const fetchAuthConfig = (): Promise<AuthConfig> => api.get<AuthConfig>('/auth/config');

export const devLogin = (email: string): Promise<SessionResponse> =>
  api.post<SessionResponse>('/auth/dev-login', { email }, { noRetry: true });

/** A session, or a change step when the password was a temporary one. */
export type PasswordSignInResult = SessionResponse | PasswordChangeRequired;

export const isChangeStep = (r: PasswordSignInResult): r is PasswordChangeRequired => 'passwordChangeRequired' in r;

export const passwordLogin = (email: string, password: string): Promise<PasswordSignInResult> =>
  api.post<PasswordSignInResult>('/auth/password-login', { email, password }, { noRetry: true });

export const chooseFirstPassword = (changeToken: string, newPassword: string): Promise<SessionResponse> =>
  api.post<SessionResponse>('/auth/password/first', { changeToken, newPassword }, { noRetry: true });

export const changeOwnPassword = (currentPassword: string, newPassword: string): Promise<SessionResponse> =>
  api.post<SessionResponse>('/auth/password', { currentPassword, newPassword });

export const GOOGLE_SIGN_IN_URL = '/api/v1/auth/google';

/** Messages for `?error=<code>` on the Google callback. */
export const AUTH_ERROR_MESSAGES: Record<string, string> = {
  domain_not_allowed: 'That Google account is not from an allowed company domain.',
  account_inactive: 'Your SkillForge account is inactive. Contact your L&D administrator.',
  no_account: 'No SkillForge account exists for that Google account yet. Ask your administrator to add you.',
  google_failed: 'Google sign-in did not complete. Please try again.',
};

export function authErrorMessage(code: string | null): string | null {
  if (!code) return null;
  return AUTH_ERROR_MESSAGES[code] ?? AUTH_ERROR_MESSAGES.google_failed ?? null;
}

export const DEMO_ACCOUNTS: { email: string; label: string }[] = [
  { email: 'admin@skillforge.test', label: 'Super Admin' },
  { email: 'lnd@skillforge.test', label: 'L&D Admin' },
  { email: 'manager.eng@skillforge.test', label: 'Manager' },
  { email: 'ravi@skillforge.test', label: 'Employee' },
  { email: 'auditor@skillforge.test', label: 'Auditor' },
];
