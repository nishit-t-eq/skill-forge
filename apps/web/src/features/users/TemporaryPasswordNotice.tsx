import { Copy } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { toast } from '@/components/ui/Toast';

/** A temporary password shown once, with a copy button (ADR-015). It is never stored in the browser. */
export function TemporaryPasswordNotice({ password, expiresAt, fullName }: { password: string; expiresAt: string; fullName: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(password);
      toast.success('Temporary password copied.');
    } catch {
      toast.error('Could not copy. Select the password and copy it by hand.');
    }
  };
  return (
    <section aria-label="Temporary password" className="space-y-3 rounded-md border border-border-strong p-4">
      <p className="text-sm font-medium text-fg">Temporary password for {fullName}. It is shown only now.</p>
      <p className="select-all rounded-md border border-border-strong bg-surface-subtle p-3 text-center font-mono text-lg text-fg" data-testid="temporary-password">
        {password}
      </p>
      <Button onClick={() => void copy()}>
        <Copy size={14} aria-hidden="true" /> Copy
      </Button>
      <ul className="list-disc space-y-1 pl-5 text-sm text-fg-secondary">
        <li>Valid until {new Date(expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. At sign-in they must choose their own.</li>
        <li>Give it to them in person or by phone, not by email. People with a Google account can also sign in with Google.</li>
      </ul>
    </section>
  );
}
