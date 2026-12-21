import type { PasswordChangeRequired } from '@skillforge/shared';
import { useMutation } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { ApiError, type SessionResponse } from '@/lib/apiClient';
import { chooseFirstPassword, isChangeStep, passwordLogin } from './authApi';
import { NewPasswordFields, newPasswordReady } from './NewPasswordFields';

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg placeholder:text-fg-muted';

function errorText(error: unknown, fallback: string): string | null {
  if (!error) return null;
  if (error instanceof ApiError) {
    if (error.status === 404) return 'Password sign-in is turned off on this server.';
    if (error.status === 429) return 'Too many attempts from this device. Please wait a minute and try again.';
    if (error.code === 'CHANGE_TOKEN_INVALID') return 'This step took too long. Sign in with the temporary password again.';
    return error.message || fallback;
  }
  return fallback;
}

/** Email and password sign-in, the fallback when Google is unavailable (ADR-015). */
export function PasswordSignIn({ onSession }: { onSession: (session: SessionResponse) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [step, setStep] = useState<PasswordChangeRequired | null>(null);
  const id = useId();

  const signIn = useMutation({
    mutationFn: () => passwordLogin(email.trim(), password),
    onSuccess: (result) => {
      setPassword('');
      if (isChangeStep(result)) setStep(result);
      else onSession(result);
    },
  });

  if (step) return <ChooseFirstPassword step={step} onSession={onSession} onRestart={() => setStep(null)} />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (email.trim() && password) signIn.mutate();
  };
  const error = errorText(signIn.error, 'Sign-in failed. Please try again.');

  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Sign in with email and password">
      <div>
        <label htmlFor={`${id}-email`} className="mb-1 block text-sm font-medium text-fg">
          Work email
        </label>
        <input
          id={`${id}-email`}
          type="email"
          required
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className={inputClass}
        />
      </div>
      <div>
        <label htmlFor={`${id}-password`} className="mb-1 block text-sm font-medium text-fg">
          Password
        </label>
        <input
          id={`${id}-password`}
          type="password"
          required
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className={inputClass}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-pill-review-fg">
          {error}
        </p>
      )}
      <Button type="submit" variant="primary" className="w-full" disabled={signIn.isPending}>
        {signIn.isPending ? 'Signing in…' : 'Sign in'}
      </Button>
      <p className="text-xs text-fg-secondary">No password yet, or forgot it? Ask your L&amp;D administrator for a temporary one.</p>
    </form>
  );
}

function ChooseFirstPassword({
  step,
  onSession,
  onRestart,
}: {
  step: PasswordChangeRequired;
  onSession: (session: SessionResponse) => void;
  onRestart: () => void;
}) {
  const [value, setValue] = useState({ password: '', confirm: '' });
  const choose = useMutation({
    mutationFn: () => chooseFirstPassword(step.changeToken, value.password),
    onSuccess: onSession,
  });
  const expired = choose.error instanceof ApiError && choose.error.code === 'CHANGE_TOKEN_INVALID';
  const error = errorText(choose.error, 'Could not save your password. Please try again.');
  const ready = newPasswordReady(value, step.email);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) choose.mutate();
      }}
      className="space-y-3"
      aria-labelledby="choose-password-heading"
    >
      <div>
        <h2 id="choose-password-heading" className="text-base font-semibold text-fg">
          Choose your own password
        </h2>
        <p className="mt-1 text-sm text-fg-secondary">
          You signed in as {step.email} with a temporary password. Choose a new one to continue; the temporary one stops working.
        </p>
      </div>
      <NewPasswordFields value={value} onChange={setValue} email={step.email} />
      {error && (
        <p role="alert" className="text-sm text-pill-review-fg">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        {expired ? (
          <Button type="button" variant="primary" onClick={onRestart}>
            Start again
          </Button>
        ) : (
          <Button type="submit" variant="primary" disabled={!ready || choose.isPending}>
            {choose.isPending ? 'Saving…' : 'Save and sign in'}
          </Button>
        )}
      </div>
    </form>
  );
}
