import { CalendarDays, ChevronLeft, ChevronRight, Plus, Search } from 'lucide-react';
import { forwardRef, useEffect, useId, useState } from 'react';
import type { ExportFormat } from '@skillforge/shared';
import { Button } from '@/components/ui/Button';
import { ExportMenu } from '@/features/reports/ExportMenu';
import { formatWeekRange } from '@/lib/formatters';
import { MATRIX_STATUSES, type MatrixFilters, type MatrixStatus } from './matrixApi';

export interface MatrixToolbarProps {
  filters: MatrixFilters;
  isCurrentWeek: boolean;
  stacks: string[];
  managers: { id: string; fullName: string }[];
  canAssign: boolean;
  /** Shows the Export menu (current week and filters, as CSV or Excel). */
  canExport?: boolean;
  exporting?: boolean;
  onExport?: (format: ExportFormat) => void;
  onPrevWeek: () => void;
  onNextWeek: () => void;
  onThisWeek: () => void;
  onChange: (patch: { stack?: string; manager?: string; status?: MatrixStatus; q?: string }) => void;
  onAssign: () => void;
}

const selectClass =
  'h-9 rounded-md border border-border-strong bg-surface px-2 text-sm text-fg hover:bg-surface-hover max-w-[220px]';

export const MatrixToolbar = forwardRef<HTMLInputElement, MatrixToolbarProps>(function MatrixToolbar(
  { filters, isCurrentWeek, stacks, managers, canAssign, canExport, exporting, onExport, onPrevWeek, onNextWeek, onThisWeek, onChange, onAssign },
  searchRef,
) {
  const ids = { stack: useId(), manager: useId(), status: useId(), search: useId() };
  const [query, setQuery] = useState(filters.q);

  useEffect(() => setQuery(filters.q), [filters.q]);
  useEffect(() => {
    if (query === filters.q) return;
    const t = setTimeout(() => onChange({ q: query }), 300);
    return () => clearTimeout(t);
  }, [query, filters.q, onChange]);

  return (
    <div className="flex flex-col gap-3 border-b border-border-subtle p-4 xl:flex-row xl:items-center xl:justify-between">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Week navigation">
        <Button size="sm" variant="secondary" onClick={onPrevWeek} aria-label="Previous week" className="px-2">
          <ChevronLeft size={16} aria-hidden="true" />
        </Button>
        <Button size="sm" variant={isCurrentWeek ? 'primary' : 'secondary'} onClick={onThisWeek} aria-pressed={isCurrentWeek}>
          Current Week
        </Button>
        <Button size="sm" variant="secondary" onClick={onNextWeek} aria-label="Next week" className="px-2">
          <ChevronRight size={16} aria-hidden="true" />
        </Button>
        <span className="ml-1 inline-flex items-center gap-1.5 text-sm font-semibold text-fg" aria-live="polite">
          <CalendarDays size={16} aria-hidden="true" className="text-fg-secondary" />
          {formatWeekRange(filters.weekStart)}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={ids.stack} className="sr-only">
          Tech stack
        </label>
        <select id={ids.stack} className={selectClass} value={filters.stack} onChange={(e) => onChange({ stack: e.target.value })}>
          <option value="">All Tech Stacks / Roles</option>
          {stacks.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>

        <label htmlFor={ids.manager} className="sr-only">
          Reporting manager
        </label>
        <select
          id={ids.manager}
          className={selectClass}
          value={filters.managerId}
          onChange={(e) => onChange({ manager: e.target.value })}
        >
          <option value="">All Managers</option>
          {managers.map((m) => (
            <option key={m.id} value={m.id}>
              {m.fullName}
            </option>
          ))}
        </select>

        <label htmlFor={ids.status} className="sr-only">
          Status
        </label>
        <select
          id={ids.status}
          className={selectClass}
          value={filters.status}
          onChange={(e) => onChange({ status: e.target.value as MatrixStatus })}
        >
          {MATRIX_STATUSES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>

        <div className="relative">
          <label htmlFor={ids.search} className="sr-only">
            Search resource
          </label>
          <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted" />
          <input
            ref={searchRef}
            id={ids.search}
            type="search"
            placeholder="Search resource…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') (e.target as HTMLInputElement).blur();
            }}
            aria-keyshortcuts="/"
            className="h-9 w-52 rounded-md border border-border-strong bg-surface pl-8 pr-2 text-sm text-fg placeholder:text-fg-muted"
          />
        </div>

        {canExport && onExport && <ExportMenu onExport={onExport} busy={exporting} />}

        {canAssign && (
          <Button variant="primary" onClick={onAssign}>
            <Plus size={16} aria-hidden="true" />
            Assign Bundle
          </Button>
        )}
      </div>
    </div>
  );
});
