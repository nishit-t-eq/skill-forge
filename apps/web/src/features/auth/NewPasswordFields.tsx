import { PASSWORD_MIN_LENGTH, passwordProblems } from '@skillforge/shared';
import { useId } from 'react';

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';

export interface NewPasswordValue {
  password: string;
  confirm: string;
}

/** Problems that stop the form from being sent; empty when the new password is acceptable. */
export function newPasswordProblems(value: NewPasswordValue, email?: string): string[] {
  if (!value.password) return [];
  const problems = passwordProblems(value.password, email);
  if (problems.length === 0 && value.confirm && value.confirm !== value.password) problems.push('The two passwords do not match.');
  return problems;
}

export const newPasswordReady = (value: NewPasswordValue, email?: string) =>
  value.password.length > 0 && value.confirm === value.password && newPasswordProblems(value, email).length === 0;

/** New password and its confirmation, with the rules shown as the person types (ADR-015). */
export function NewPasswordFields({
  value,
  onChange,
  email,
  label = 'New password',
}: {
  value: NewPasswordValue;
  onChange: (next: NewPasswordValue) => void;
  email?: string;
  label?: string;
}) {
  const id = useId();
  const problems = newPasswordProblems(value, email);
  return (
    <div className="space-y-3">
      <div>
        <label htmlFor={`${id}-new`} className="mb-1 block text-sm font-medium text-fg">
          {label}
        </label>
        <input
          id={`${id}-new`}
          type="password"
          autoComplete="new-password"
          required
          value={value.password}
          onChange={(e) => onChange({ ...value, password: e.target.value })}
          aria-describedby={`${id}-rules`}
          aria-invalid={problems.length > 0 || undefined}
          className={inputClass}
        />
        <p id={`${id}-rules`} className="mt-1 text-xs text-fg-muted">
          At least {PASSWORD_MIN_LENGTH} characters. A few unrelated words are easy to remember and hard to guess.
        </p>
      </div>
      <div>
        <label htmlFor={`${id}-confirm`} className="mb-1 block text-sm font-medium text-fg">
          Type it again
        </label>
        <input
          id={`${id}-confirm`}
          type="password"
          autoComplete="new-password"
          required
          value={value.confirm}
          onChange={(e) => onChange({ ...value, confirm: e.target.value })}
          className={inputClass}
        />
      </div>
      {problems.length > 0 && (
        <ul aria-live="polite" className="list-disc space-y-0.5 pl-5 text-sm text-pill-review-fg">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
