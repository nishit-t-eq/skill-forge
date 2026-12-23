import {
  ACTIVITY_GROUPING_LABELS,
  ACTIVITY_GROUPINGS,
  addDays,
  EXPORT_ROW_LIMIT,
  INTEGRITY_REPORT_VERDICTS,
  INTEGRITY_VERDICT_LABELS,
  PDF_ROW_LIMIT,
  formatHours,
  mondayOf,
  PROGRESS_STATUS_LABELS,
  PROGRESS_STATUSES,
  REGISTER_REPORT_STATUS_LABELS,
  REGISTER_REPORT_STATUSES,
  REPORT_TITLES,
  REVIEW_OUTCOME_LABELS,
  REVIEW_OUTCOMES,
  type ExportFormat,
  type ReportCell,
  type ReportColumn,
  type ReportFilterOptions,
  type ReportKey,
  type ReportPreview,
} from '@skillforge/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChartBar, Download, TriangleAlert, UserX } from 'lucide-react';
import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { StateMessage } from '@/components/ui/StateMessage';
import { ApiError } from '@/lib/apiClient';
import { formatLongDate, todayIso } from '@/lib/formatters';
import { useCan } from '@/lib/permissions';
import { reportKeys, reportsApi, type ReportFilters } from './reportsApi';
import { useReportDownload } from './useReportDownload';

type FieldType = 'date' | 'select' | 'text' | 'number' | 'checkbox';

interface FilterField {
  name: string;
  label: string;
  type: FieldType;
  /** Choices for a select; the first is "all". */
  choices?: (o: ReportFilterOptions) => { value: string; label: string }[];
  allLabel?: string;
  placeholder?: string;
  showIf?: (f: ReportFilters) => boolean;
  required?: boolean;
  /** A select with no "all" choice (it always has a value). */
  noAll?: boolean;
}

interface TabDef {
  key: ReportKey;
  description: string;
  fields: FilterField[];
  initial: () => ReportFilters;
}

const stackField: FilterField = { name: 'stack', label: 'Tech stack', type: 'select', allLabel: 'All tech stacks', choices: (o) => o.stacks.map((s) => ({ value: s, label: s })) };
const departmentField: FilterField = {
  name: 'departmentId',
  label: 'Department',
  type: 'select',
  allLabel: 'All departments',
  choices: (o) => o.departments.map((d) => ({ value: d.id, label: d.name })),
};
const managerField: FilterField = {
  name: 'managerId',
  label: 'Manager',
  type: 'select',
  allLabel: 'All managers',
  choices: (o) => o.managers.map((m) => ({ value: m.id, label: m.fullName })),
};
const courseField: FilterField = { name: 'courseId', label: 'Course', type: 'select', allLabel: 'All courses', choices: (o) => o.courses.map((c) => ({ value: c.id, label: c.title })) };

function thisWeek(): ReportFilters {
  const monday = mondayOf(todayIso());
  return { from: monday, to: addDays(monday, 4) };
}

/** The last 30 days, today included; today is the company date (ADR-030). */
export function last30Days(now: Date = new Date()): ReportFilters {
  const today = todayIso(now);
  return { from: addDays(today, -29), to: today };
}

/** The last 12 weeks, from a Monday to today, by week. */
function last12Weeks(): ReportFilters {
  const today = todayIso();
  return { from: mondayOf(addDays(today, -7 * 11)), to: today, groupBy: 'week' };
}

const TABS: TabDef[] = [
  {
    key: 'employee-progress',
    description: 'Each employee’s courses: status, progress, best score, attempts and due dates.',
    fields: [
      { name: 'dueFrom', label: 'Due from', type: 'date' },
      { name: 'dueTo', label: 'Due to', type: 'date' },
      stackField,
      departmentField,
      managerField,
      {
        name: 'status',
        label: 'Status',
        type: 'select',
        allLabel: 'Any status',
        choices: () => PROGRESS_STATUSES.map((s) => ({ value: s, label: PROGRESS_STATUS_LABELS[s]! })),
      },
    ],
    initial: () => ({}),
  },
  {
    key: 'bench-utilization',
    description: 'How much bench time went to training, and who has bench time with nothing assigned.',
    fields: [
      { name: 'from', label: 'From', type: 'date', required: true },
      { name: 'to', label: 'To', type: 'date', required: true },
      stackField,
      departmentField,
      managerField,
      { name: 'onlyUnassigned', label: 'Only people with nothing assigned', type: 'checkbox' },
    ],
    initial: thisWeek,
  },
  {
    key: 'course-effectiveness',
    description: 'For each course: enrollments, completion, attempts and scores.',
    fields: [
      { name: 'from', label: 'Assignments starting from', type: 'date' },
      { name: 'to', label: 'Assignments starting to', type: 'date' },
      stackField,
      departmentField,
      managerField,
      courseField,
    ],
    initial: () => ({}),
  },
  {
    key: 'certificate-register',
    description: 'Certificates issued, expiring soon and revoked: the same list as the Certificates page.',
    fields: [
      { name: 'q', label: 'Person', type: 'text', placeholder: 'Name or employee code' },
      courseField,
      {
        name: 'status',
        label: 'Status',
        type: 'select',
        allLabel: 'Any status',
        choices: () => REGISTER_REPORT_STATUSES.map((s) => ({ value: s, label: REGISTER_REPORT_STATUS_LABELS[s] })),
      },
      { name: 'expiringWithinDays', label: 'Expiring within (days)', type: 'number', showIf: (f) => f.status === 'EXPIRING' },
    ],
    initial: () => ({ expiringWithinDays: '30' }),
  },
  {
    key: 'integrity-review',
    description: 'Proctored attempts the integrity check flagged or voided: why, and what the reviewer decided.',
    fields: [
      { name: 'from', label: 'Handed in from', type: 'date', required: true },
      { name: 'to', label: 'Handed in to', type: 'date', required: true },
      stackField,
      departmentField,
      managerField,
      courseField,
      {
        name: 'verdict',
        label: 'Verdict',
        type: 'select',
        allLabel: 'Review and Invalid',
        choices: () => INTEGRITY_REPORT_VERDICTS.map((v) => ({ value: v, label: INTEGRITY_VERDICT_LABELS[v]! })),
      },
      {
        name: 'outcome',
        label: 'Outcome',
        type: 'select',
        allLabel: 'Any outcome',
        choices: () => REVIEW_OUTCOMES.map((o) => ({ value: o, label: REVIEW_OUTCOME_LABELS[o] })),
      },
    ],
    initial: () => last30Days(),
  },
  {
    key: 'activity',
    description: 'Learning activity by day, week or month: active learners, attempts, completions, passes, certificates and time spent.',
    fields: [
      { name: 'from', label: 'From', type: 'date', required: true },
      { name: 'to', label: 'To', type: 'date', required: true },
      {
        name: 'groupBy',
        label: 'Group by',
        type: 'select',
        noAll: true,
        choices: () => ACTIVITY_GROUPINGS.map((g) => ({ value: g, label: ACTIVITY_GROUPING_LABELS[g] })),
      },
      stackField,
      departmentField,
      managerField,
      courseField,
    ],
    initial: last12Weeks,
  },
  {
    key: 'audit-log',
    description: 'Every change in the system, with the Audit Log filters, as a download.',
    fields: [
      { name: 'from', label: 'From', type: 'date' },
      { name: 'to', label: 'To', type: 'date' },
      { name: 'action', label: 'Action starts with', type: 'text', placeholder: 'course.' },
      { name: 'resourceType', label: 'Record type', type: 'text', placeholder: 'enrollment' },
    ],
    initial: () => ({}),
  },
];

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const NUMERIC: ReadonlySet<ReportColumn['kind']> = new Set(['number', 'hours', 'percent']);

/** A cell as the screen shows it: dates in the app format, hours as "4h", percentages with "%". */
export function formatCell(column: ReportColumn, value: ReportCell): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'number') {
    if (column.kind === 'hours') return formatHours(value);
    if (column.kind === 'percent') return `${value}%`;
    return String(value);
  }
  if (column.kind === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return formatLongDate(value);
  if (column.kind === 'datetime' && !Number.isNaN(Date.parse(value))) return timeFmt.format(new Date(value));
  return value;
}

const DOWNLOADS: { format: ExportFormat; label: string }[] = [
  { format: 'csv', label: 'Download CSV' },
  { format: 'xlsx', label: 'Download Excel' },
  { format: 'pdf', label: 'Download PDF' },
];

/**
 * Reports & Exports (master spec 10, ADR-019, ADR-028): one tab per report with filters, a preview of the
 * first rows, and Download CSV / Excel / PDF. Managers see their team only.
 */
export function ReportsPage() {
  const canAuditLog = useCan('audit:read');
  const canRegister = useCan('certificate:register');
  const tabs = useMemo(
    () => TABS.filter((t) => (t.key === 'audit-log' ? canAuditLog : t.key === 'certificate-register' ? canRegister : true)),
    [canAuditLog, canRegister],
  );
  const [params, setParams] = useSearchParams();
  const active = tabs.find((t) => t.key === params.get('report')) ?? tabs[0]!;
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const baseId = useId();

  const select = (key: ReportKey) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('report', key);
        return next;
      },
      { replace: true },
    );

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const last = tabs.length - 1;
    const to = e.key === 'ArrowRight' ? (i === last ? 0 : i + 1) : e.key === 'ArrowLeft' ? (i === 0 ? last : i - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? last : -1;
    if (to < 0) return;
    e.preventDefault();
    select(tabs[to]!.key);
    tabRefs.current[to]?.focus();
  };

  return (
    <div className="space-y-4">
      <Card>
        <div role="tablist" aria-label="Reports" className="flex flex-wrap gap-1 border-b border-border-subtle px-4">
          {tabs.map((t, i) => {
            const selected = t.key === active.key;
            return (
              <button
                key={t.key}
                ref={(el) => {
                  tabRefs.current[i] = el;
                }}
                id={`${baseId}-tab-${t.key}`}
                role="tab"
                type="button"
                aria-selected={selected}
                aria-controls={`${baseId}-panel`}
                tabIndex={selected ? 0 : -1}
                onClick={() => select(t.key)}
                onKeyDown={(e) => onTabKey(e, i)}
                className={cx('-mb-px h-11 border-b-2 px-3 text-base font-medium', selected ? 'border-brand text-fg' : 'border-transparent text-fg-secondary hover:text-fg')}
              >
                {REPORT_TITLES[t.key]}
              </button>
            );
          })}
        </div>
        <div id={`${baseId}-panel`} role="tabpanel" aria-labelledby={`${baseId}-tab-${active.key}`} className="p-4">
          <ReportPanel key={active.key} tab={active} />
        </div>
      </Card>
    </div>
  );
}

function ReportPanel({ tab }: { tab: TabDef }) {
  const canExport = useCan('report:export');
  const [draft, setDraft] = useState<ReportFilters>(tab.initial);
  const [filters, setFilters] = useState<ReportFilters>(tab.initial);
  const { busy, download } = useReportDownload();
  const idPrefix = useId();
  const title = REPORT_TITLES[tab.key];

  const query = useQuery({
    queryKey: reportKeys.preview(tab.key, filters),
    queryFn: ({ signal }) => reportsApi.preview(tab.key, filters, signal),
    placeholderData: keepPreviousData,
  });
  const data = query.data;
  const options = data?.options ?? { stacks: [], departments: [], managers: [], courses: [] };
  const missingRequired = tab.fields.some((f) => f.required && !draft[f.name]);

  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-secondary">{tab.description}</p>
      <form
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
        aria-label={`${title} filters`}
        onSubmit={(e) => {
          e.preventDefault();
          if (!missingRequired) setFilters({ ...draft });
        }}
      >
        {tab.fields
          .filter((f) => !f.showIf || f.showIf(draft))
          .map((f) => {
            const id = `${idPrefix}-${f.name}`;
            const value = draft[f.name] ?? '';
            const set = (v: string) => setDraft((d) => ({ ...d, [f.name]: v }));
            if (f.type === 'checkbox') {
              return (
                <label key={f.name} htmlFor={id} className="flex items-end gap-2 pb-2 text-sm font-medium text-fg">
                  <input id={id} type="checkbox" className="h-4 w-4" checked={value === 'true'} onChange={(e) => set(e.target.checked ? 'true' : '')} />
                  {f.label}
                </label>
              );
            }
            return (
              <div key={f.name}>
                <label htmlFor={id} className="mb-1 block text-sm font-medium text-fg">
                  {f.label}
                </label>
                {f.type === 'select' ? (
                  <select id={id} className={inputClass} value={value} onChange={(e) => set(e.target.value)}>
                    {!f.noAll && <option value="">{f.allLabel ?? 'All'}</option>}
                    {(f.choices?.(options) ?? []).map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={id}
                    type={f.type}
                    className={inputClass}
                    value={value}
                    placeholder={f.placeholder}
                    required={f.required}
                    min={f.type === 'number' ? 1 : undefined}
                    max={f.type === 'number' ? 365 : undefined}
                    maxLength={f.type === 'text' ? 100 : undefined}
                    onChange={(e) => set(e.target.value)}
                  />
                )}
              </div>
            );
          })}
        <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-4">
          <Button type="submit" variant="primary" disabled={missingRequired}>
            Apply filters
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setDraft(tab.initial());
              setFilters(tab.initial());
            }}
          >
            Clear
          </Button>
        </div>
      </form>

      <div aria-busy={query.isFetching} className={query.isPlaceholderData ? 'opacity-60 transition-opacity' : undefined}>
        {query.isPending ? (
          <div role="status" aria-label={`Loading ${title}`} className="space-y-2">
            <div className="skeleton h-10" />
            <div className="skeleton h-10" />
          </div>
        ) : query.isError ? (
          <StateMessage
            role="alert"
            icon={TriangleAlert}
            title="Could not load the report"
            body={query.error instanceof ApiError && query.error.status === 400 ? 'Check the filters: the dates may be in the wrong order or too far apart.' : 'Please try again in a moment.'}
            action={<Button onClick={() => void query.refetch()}>Try again</Button>}
          />
        ) : (
          <ReportResult preview={data!} tooBig={data!.total > EXPORT_ROW_LIMIT} pdfLimitId={canExport ? `${idPrefix}-pdf-limit` : undefined}>
            {canExport && (
              <div className="flex flex-wrap gap-2">
                {DOWNLOADS.map((d) => (
                  <Button
                    key={d.format}
                    size="sm"
                    disabled={!!busy || data!.total === 0 || (d.format === 'pdf' && data!.total > PDF_ROW_LIMIT)}
                    aria-describedby={d.format === 'pdf' && data!.total > PDF_ROW_LIMIT && data!.total <= EXPORT_ROW_LIMIT ? `${idPrefix}-pdf-limit` : undefined}
                    onClick={() => void download(tab.key, filters, d.format)}
                  >
                    <Download size={14} aria-hidden="true" />
                    {busy === d.format ? 'Preparing…' : d.label}
                  </Button>
                ))}
              </div>
            )}
          </ReportResult>
        )}
      </div>
    </div>
  );
}

function ReportResult({ preview, tooBig, pdfLimitId, children }: { preview: ReportPreview; tooBig: boolean; pdfLimitId?: string; children?: ReactNode }) {
  const shown = preview.rows.length;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-fg-secondary" aria-live="polite">
          {preview.total === 0
            ? 'No rows match these filters.'
            : shown < preview.total
              ? `Showing the first ${shown} of ${preview.total.toLocaleString()} rows. Downloads include every row.`
              : `${preview.total.toLocaleString()} row${preview.total === 1 ? '' : 's'}.`}
        </p>
        {children}
      </div>
      {tooBig && (
        <p role="alert" className="rounded-md border border-border-strong bg-surface-hover p-3 text-sm text-fg">
          This report has more than {EXPORT_ROW_LIMIT.toLocaleString()} rows, the most one download can hold. Narrow the dates or filters to download it.
        </p>
      )}
      {!tooBig && pdfLimitId && preview.total > PDF_ROW_LIMIT && (
        <p id={pdfLimitId} className="text-sm text-fg-secondary">
          A PDF holds at most {PDF_ROW_LIMIT.toLocaleString()} rows. Download CSV or Excel, or narrow the filters for a PDF.
        </p>
      )}
      {preview.total === 0 ? (
        <StateMessage icon={ChartBar} title="Nothing to show" body="Try a wider date range or fewer filters." />
      ) : (
        // Focusable so the table can be scrolled sideways with the keyboard.
        <div
          role="region"
          aria-label={preview.title}
          tabIndex={0}
          className="overflow-x-auto rounded-md border border-border-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand"
        >
          <table className="w-full border-collapse">
            <caption className="sr-only">
              {preview.title}
              {shown < preview.total ? `, first ${shown} of ${preview.total} rows` : ''}
            </caption>
            <thead className="border-b border-border-subtle">
              <tr>
                {preview.columns.map((c) => (
                  <th key={c.key} scope="col" className={cx(headCell, NUMERIC.has(c.kind) && 'text-right')}>
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {preview.rows.map((row, i) => (
                <tr key={i}>
                  {preview.columns.map((c, ci) =>
                    ci === 0 ? (
                      <th key={c.key} scope="row" className="whitespace-nowrap px-3 py-2 text-left text-sm font-medium text-fg">
                        {formatCell(c, row[c.key] ?? null)}
                      </th>
                    ) : (
                      <td key={c.key} className={cx('px-3 py-2 text-sm text-fg', NUMERIC.has(c.kind) ? 'whitespace-nowrap text-right tabular-nums' : 'max-w-xs break-words')}>
                        {formatCell(c, row[c.key] ?? null)}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {preview.unassigned && (
        <section aria-labelledby="unassigned-heading" className="rounded-md border border-border-subtle p-3">
          <h3 id="unassigned-heading" className="flex items-center gap-2 text-base font-semibold text-fg">
            <UserX size={16} aria-hidden="true" />
            Bench time with nothing assigned ({preview.unassigned.length})
          </h3>
          {preview.unassigned.length === 0 ? (
            <p className="mt-1 text-sm text-fg-secondary">Everyone with bench time in this range has training booked.</p>
          ) : (
            <ul className="mt-2 grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
              {preview.unassigned.map((u) => (
                <li key={u.id} className="text-sm text-fg">
                  <span className="font-medium">{u.fullName}</span>
                  <span className="text-fg-secondary">
                    {' '}
                    · {u.stack ?? 'No stack'} · {formatHours(u.benchHours)} bench
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <details className="text-sm text-fg-secondary">
        <summary className="cursor-pointer font-medium text-fg">How the numbers are worked out</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          {preview.help.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}
