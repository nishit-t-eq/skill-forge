import { Copy, KeyRound } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/Button';

/** Shows a new API key or webhook secret once, with a copy button. SkillForge does not keep it readable. */
export function SecretReveal({ label, value, help }: { label: string; value: string; help: string }) {
  const id = useId();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="space-y-2 rounded-md border border-border-strong bg-surface-subtle p-3">
      <div className="flex items-center gap-2 text-sm font-semibold text-fg">
        <KeyRound size={16} aria-hidden="true" className="text-brand" />
        <label htmlFor={id}>{label}</label>
      </div>
      <div className="flex gap-2">
        <input
          id={id}
          readOnly
          value={value}
          onFocus={(e) => e.currentTarget.select()}
          aria-describedby={`${id}-help`}
          className="h-9 min-w-0 flex-1 rounded-md border border-border-strong bg-surface px-2 font-mono text-sm text-fg"
        />
        <Button size="md" onClick={() => void copy()}>
          <Copy size={14} aria-hidden="true" />
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p id={`${id}-help`} className="text-sm text-fg-secondary">
        {help}
      </p>
    </div>
  );
}
