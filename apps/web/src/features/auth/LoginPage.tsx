import { useMutation, useQuery } from '@tanstack/react-query';
import { LoaderCircle, TriangleAlert } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { BrandMark } from '@/app/shell/IconRail';
import { ThemeToggle } from '@/app/shell/ThemeToggle';
import { ApiError, type SessionResponse } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';
import { authErrorMessage, DEMO_ACCOUNTS, devLogin, fetchAuthConfig, GOOGLE_SIGN_IN_URL } from './authApi';
import { PasswordSignIn } from './PasswordSignIn';

function GoogleGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

export function LoginPage() {
  const status = useAuthStore((s) => s.status);
  const setSession = useAuthStore((s) => s.setSession);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const callbackError = authErrorMessage(params.get('error'));
  const [email, setEmail] = useState('');
  const emailId = useId();

  const config = useQuery({ queryKey: ['auth-config'], queryFn: fetchAuthConfig, retry: 1 });

  const startSession = (session: SessionResponse) => {
    setSession(session.accessToken, session.user);
    navigate('/', { replace: true });
  };
  const login = useMutation({ mutationFn: devLogin, onSuccess: startSession });

  if (status === 'authenticated') return <Navigate to="/" replace />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (email.trim()) login.mutate(email.trim());
  };

  const loginError =
    login.error instanceof ApiError && login.error.status === 404
      ? 'Development login is disabled on this server.'
      : login.error
        ? login.error.message || 'Sign-in failed.'
        : null;

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-app px-4 py-10">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <Card className="w-full max-w-md p-8">
        <div className="mb-6 flex items-center gap-3">
          <BrandMark size={40} />
          <div>
            <h1 className="text-xl font-bold text-fg">SkillForge</h1>
            <p className="text-sm text-fg-secondary">Sign in to your learning workspace</p>
          </div>
        </div>

        {callbackError && (
          <p role="alert" className="mb-4 flex gap-2 rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            {callbackError}
          </p>
        )}

        {config.isPending && (
          <p className="flex items-center gap-2 text-sm text-fg-secondary" role="status">
            <LoaderCircle size={16} className="animate-spin" aria-hidden="true" /> Loading sign-in options…
          </p>
        )}

        {config.isError && (
          <div role="alert" className="space-y-2 text-sm text-fg-secondary">
            <p>We couldn’t reach the SkillForge server.</p>
            <Button size="sm" onClick={() => void config.refetch()}>
              Try again
            </Button>
          </div>
        )}

        {config.data?.googleEnabled && (
          <a
            href={GOOGLE_SIGN_IN_URL}
            className="flex h-10 w-full items-center justify-center gap-2 rounded-md border border-border-strong bg-surface text-base font-medium text-fg hover:bg-surface-hover"
          >
            <GoogleGlyph />
            Sign in with Google
          </a>
        )}

        {config.data?.passwordLoginEnabled && (
          <section aria-labelledby="password-heading" className={config.data.googleEnabled ? 'mt-6 border-t border-border-subtle pt-6' : ''}>
            <h2 id="password-heading" className="mb-3 text-sm font-semibold uppercase tracking-wide text-fg-secondary">
              {config.data.googleEnabled ? 'Or sign in with a password' : 'Sign in with a password'}
            </h2>
            {config.data.trackerSignIn && (
              <p className="mb-3 text-sm text-fg-secondary">People with an @{config.data.trackerSignIn.emailDomain} email use their resource tracker password here.</p>
            )}
            <PasswordSignIn onSession={startSession} />
          </section>
        )}

        {config.data && !config.data.googleEnabled && !config.data.devLoginEnabled && !config.data.passwordLoginEnabled && (
          <p className="text-sm text-fg-secondary">No sign-in method is configured. Contact your administrator.</p>
        )}

        {config.data?.devLoginEnabled && (
          <section
            aria-labelledby="dev-login-heading"
            className={config.data.googleEnabled || config.data.passwordLoginEnabled ? 'mt-6 border-t border-border-subtle pt-6' : ''}
          >
            <h2 id="dev-login-heading" className="text-sm font-semibold uppercase tracking-wide text-fg-secondary">
              Development login
            </h2>
            <p className="mt-1 text-xs text-fg-secondary">For local development and demos only. Not available in production.</p>
            <form onSubmit={submit} className="mt-3 flex gap-2">
              <label htmlFor={emailId} className="sr-only">
                Email address
              </label>
              <input
                id={emailId}
                type="email"
                required
                autoComplete="email"
                placeholder="name@skillforge.test"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="h-9 min-w-0 flex-1 rounded-md border border-border-strong bg-surface px-3 text-base text-fg placeholder:text-fg-muted"
              />
              <Button type="submit" variant="primary" disabled={login.isPending}>
                Sign in
              </Button>
            </form>
            <div className="mt-4">
              <p className="mb-2 text-xs font-medium text-fg-secondary">Demo accounts</p>
              <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {DEMO_ACCOUNTS.map((acct) => (
                  <li key={acct.email}>
                    <button
                      type="button"
                      disabled={login.isPending}
                      onClick={() => {
                        setEmail(acct.email);
                        login.mutate(acct.email);
                      }}
                      className="flex w-full flex-col items-start rounded-md border border-border-subtle bg-surface-subtle px-3 py-2 text-left hover:border-brand hover:bg-brand-soft disabled:opacity-60"
                    >
                      <span className="text-sm font-semibold text-fg">{acct.label}</span>
                      <span className="text-xs text-fg-secondary">{acct.email}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
            {loginError && (
              <p role="alert" className="mt-3 text-sm text-pill-review-fg">
                {loginError}
              </p>
            )}
          </section>
        )}
      </Card>
    </div>
  );
}
