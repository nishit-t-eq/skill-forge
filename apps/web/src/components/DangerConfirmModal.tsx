import { TriangleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button } from './ui/Button';

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export interface DangerReasonField {
  label: string;
  minLength: number;
  maxLength: number;
  /** Shown under the field, e.g. who will see the reason. */
  hint?: string;
}

export interface DangerConfirmModalProps {
  open: boolean;
  title: string;
  /** What the action changes: the record, the person, the numbers (spec 11.3 "impact summary"). */
  impact: ReactNode;
  /** One or two plain sentences on what cannot be undone. */
  warning: string;
  confirmLabel: string;
  /** When set, the action waits until this exact phrase is typed. */
  typedPhrase?: string;
  /** When set, a reason of this length is required and passed to onConfirm. */
  reason?: DangerReasonField;
  /** When set, a tick box with this label must be ticked (e.g. "I have kept an archive"). */
  acknowledgement?: string;
  /** When set, the person types their own password again; it is passed to onConfirm and never kept. */
  password?: { label: string; hint?: string };
  /** Extra choices shown under the fields, such as an option the action takes. */
  children?: ReactNode;
  /** True while the action runs: the buttons are disabled and Escape does nothing. */
  pending?: boolean;
  /** A message from the server, shown in the dialog. */
  error?: string | null;
  onConfirm: (input: { reason: string; password: string }) => void;
  onCancel: () => void;
}

/**
 * Double confirmation for final or destructive actions (master spec 11.3): impact summary, warning,
 * optional typed phrase, reason, tick box and password. The confirm button stays disabled until everything
 * asked for is filled in. Escape and Cancel close it; focus stays inside while it is open and returns afterwards.
 */
export function DangerConfirmModal(props: DangerConfirmModalProps) {
  if (!props.open) return null;
  return <DangerDialog {...props} />;
}

function DangerDialog({
  title,
  impact,
  warning,
  confirmLabel,
  typedPhrase,
  reason,
  acknowledgement,
  password,
  children,
  pending = false,
  error,
  onConfirm,
  onCancel,
}: DangerConfirmModalProps) {
  const [phrase, setPhrase] = useState('');
  const [why, setWhy] = useState('');
  const [ticked, setTicked] = useState(false);
  const [secret, setSecret] = useState('');
  const panelRef = useRef<HTMLDivElement>(null);
  const ids = { title: useId(), warning: useId(), phrase: useId(), reason: useId(), reasonHint: useId(), ack: useId(), password: useId(), passwordHint: useId() };
  const state = useRef({ pending, onCancel });
  state.current = { pending, onCancel };

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const field = panel?.querySelector<HTMLElement>('textarea,input');
    if (field) field.focus();
    else panel?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (!state.current.pending) state.current.onCancel();
        return;
      }
      if (e.key !== 'Tab' || !panel) return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      previouslyFocused?.focus?.();
    };
  }, []);

  const trimmed = why.trim();
  const reasonOk = !reason || (trimmed.length >= reason.minLength && trimmed.length <= reason.maxLength);
  const phraseOk = !typedPhrase || phrase.trim() === typedPhrase;
  const ackOk = !acknowledgement || ticked;
  const passwordOk = !password || secret.length > 0;
  const ready = reasonOk && phraseOk && ackOk && passwordOk && !pending;
  const inputClass = 'w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';

  return (
    <div className="fixed inset-0 z-[55] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-slate-900/50" aria-hidden="true" onClick={() => !pending && onCancel()} />
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={ids.title}
        aria-describedby={ids.warning}
        tabIndex={-1}
        className="relative w-full max-w-lg rounded-lg border border-border-subtle bg-surface shadow-popover outline-none"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) onConfirm({ reason: trimmed, password: secret });
          }}
          noValidate
        >
          <header className="flex items-start gap-3 border-b border-border-subtle px-5 py-4">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-pill bg-pill-review-bg text-pill-review-fg">
              <TriangleAlert size={16} aria-hidden="true" />
            </span>
            <h2 id={ids.title} className="text-lg font-semibold text-fg">
              {title}
            </h2>
          </header>
          <div className="space-y-4 px-5 py-4">
            <div className="rounded-md bg-surface-subtle p-3 text-sm text-fg">{impact}</div>
            <p id={ids.warning} className="text-sm font-medium text-pill-review-fg">
              {warning}
            </p>
            {reason && (
              <div className="space-y-1">
                <label htmlFor={ids.reason} className="block text-sm font-medium text-fg">
                  {reason.label}
                </label>
                <textarea
                  id={ids.reason}
                  rows={3}
                  maxLength={reason.maxLength}
                  value={why}
                  onChange={(e) => setWhy(e.target.value)}
                  aria-describedby={ids.reasonHint}
                  aria-required="true"
                  className={`${inputClass} py-2`}
                />
                <p id={ids.reasonHint} className="text-xs text-fg-muted">
                  {reason.hint ? `${reason.hint} ` : ''}
                  {reason.minLength} to {reason.maxLength} characters.
                </p>
              </div>
            )}
            {typedPhrase && (
              <div className="space-y-1">
                <label htmlFor={ids.phrase} className="block text-sm font-medium text-fg">
                  Type <strong className="font-mono">{typedPhrase}</strong> to confirm
                </label>
                <input
                  id={ids.phrase}
                  value={phrase}
                  onChange={(e) => setPhrase(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  aria-required="true"
                  className={`${inputClass} h-9 font-mono`}
                />
              </div>
            )}
            {acknowledgement && (
              <label htmlFor={ids.ack} className="flex items-start gap-2 text-sm text-fg">
                <input
                  id={ids.ack}
                  type="checkbox"
                  checked={ticked}
                  onChange={(e) => setTicked(e.target.checked)}
                  aria-required="true"
                  className="mt-0.5 h-4 w-4"
                />
                <span>{acknowledgement}</span>
              </label>
            )}
            {password && (
              <div className="space-y-1">
                <label htmlFor={ids.password} className="block text-sm font-medium text-fg">
                  {password.label}
                </label>
                <input
                  id={ids.password}
                  type="password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  autoComplete="current-password"
                  aria-required="true"
                  aria-describedby={password.hint ? ids.passwordHint : undefined}
                  className={`${inputClass} h-9`}
                />
                {password.hint && (
                  <p id={ids.passwordHint} className="text-xs text-fg-muted">
                    {password.hint}
                  </p>
                )}
              </div>
            )}
            {children}
            {error && (
              <p role="alert" className="rounded-md bg-pill-review-bg px-3 py-2 text-sm text-pill-review-fg">
                {error}
              </p>
            )}
          </div>
          <footer className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3">
            <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
              Cancel
            </Button>
            <button
              type="submit"
              disabled={!ready}
              className="inline-flex h-9 items-center justify-center whitespace-nowrap rounded-md border border-transparent bg-pill-review-fg px-4 text-base font-medium text-surface transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pending ? 'Working…' : confirmLabel}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
