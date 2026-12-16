import { api, type SessionResponse } from '@/lib/apiClient';

export interface AuthConfig {
  devLoginEnabled: boolean;
  googleEnabled: boolean;
}

export const fetchAuthConfig = (): Promise<AuthConfig> => api.get<AuthConfig>('/auth/config');

export const devLogin = (email: string): Promise<SessionResponse> =>
  api.post<SessionResponse>('/auth/dev-login', { email }, { noRetry: true });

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
