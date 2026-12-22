import type { ExportFormat } from '@skillforge/shared';
import { ChevronDown, Download } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';

const ITEMS: { format: ExportFormat; label: string }[] = [
  { format: 'csv', label: 'CSV file' },
  { format: 'xlsx', label: 'Excel file' },
  { format: 'pdf', label: 'PDF file' },
];

/** "Export" button with a small menu: CSV or Excel. Arrow keys move, Escape closes. */
export function ExportMenu({ onExport, busy, label = 'Export' }: { onExport: (format: ExportFormat) => void; busy?: boolean; label?: string }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[0]?.focus();
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  return (
    <div ref={wrapRef} className="relative">
      <Button
        ref={buttonRef}
        variant="secondary"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={busy}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Download size={16} aria-hidden="true" />
        {busy ? 'Preparing…' : label}
        <ChevronDown size={14} aria-hidden="true" />
      </Button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          className="absolute right-0 z-20 mt-1 min-w-[160px] rounded-md border border-border-subtle bg-surface p-1 shadow-card"
          onKeyDown={(e) => {
            const i = itemRefs.current.findIndex((el) => el === document.activeElement);
            if (e.key === 'Escape' || e.key === 'Tab') {
              e.preventDefault();
              close();
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const next = (i + (e.key === 'ArrowDown' ? 1 : -1) + ITEMS.length) % ITEMS.length;
              itemRefs.current[next]?.focus();
            }
          }}
        >
          {ITEMS.map((item, i) => (
            <button
              key={item.format}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="menuitem"
              className="block w-full rounded px-3 py-2 text-left text-sm text-fg hover:bg-surface-hover focus:bg-surface-hover focus:outline-none"
              onClick={() => {
                close();
                onExport(item.format);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
