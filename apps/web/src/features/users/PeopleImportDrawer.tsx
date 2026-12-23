import {
  PEOPLE_IMPORT_MAX_BYTES,
  peopleImportTemplateCsv,
  type PeopleImportAction,
  type PeopleImportApplyResult,
  type PeopleImportPreview,
  type PeopleImportRowResult,
} from '@skillforge/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, Download, TriangleAlert } from 'lucide-react';
import { useId, useMemo, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';

type Filter = 'ALL' | PeopleImportAction;

const FILTERS: { value: Filter; label: string; count: (p: PeopleImportPreview) => number }[] = [
  { value: 'ALL', label: 'All', count: (p) => p.counts.total },
  { value: 'NEW', label: 'New', count: (p) => p.counts.new },
  { value: 'UPDATE', label: 'Updates', count: (p) => p.counts.update },
  { value: 'ERROR', label: 'Errors', count: (p) => p.counts.error },
  { value: 'UNCHANGED', label: 'No change', count: (p) => p.counts.unchanged },
];

const ACTION_LABEL: Record<PeopleImportAction, { text: string; tone: PillTone }> = {
  NEW: { text: 'New', tone: 'dedicated' },
  UPDATE: { text: 'Update', tone: 'brand' },
  UNCHANGED: { text: 'No change', tone: 'neutral' },
  ERROR: { text: 'Error', tone: 'review' },
};

const headCell = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const errorMessage = (err: unknown) => (err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');

function downloadTemplate(domain: string) {
  const blob = new Blob([peopleImportTemplateCsv(domain)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'people-import-template.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formFor(file: File, createMissing: boolean, previewToken?: string): FormData {
  const form = new FormData();
  form.append('createMissing', String(createMissing));
  if (previewToken) form.append('previewToken', previewToken);
  form.append('file', file, file.name);
  return form;
}

/**
 * Adds and updates people from a CSV file (ADR-020): choose a file, check the preview (nothing is
 * saved), then apply it. Apply stays off while any row has an error; fix the file and upload again.
 */
export function PeopleImportDrawer({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const domain = useAuthStore((s) => s.user?.email.split('@')[1]) ?? 'yourcompany.com';
  const [file, setFile] = useState<File | null>(null);
  const [createMissing, setCreateMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PeopleImportPreview | null>(null);
  const [filter, setFilter] = useState<Filter>('ALL');
  const [result, setResult] = useState<PeopleImportApplyResult | null>(null);
  const baseId = useId();
  const ids = { file: `${baseId}-file`, create: `${baseId}-create`, createHelp: `${baseId}-create-help` };

  const runPreview = useMutation({
    mutationFn: (input: { file: File; createMissing: boolean }) =>
      api.post<PeopleImportPreview>('/users/import/preview', formFor(input.file, input.createMissing)),
    onSuccess: (res) => {
      setPreview(res);
      setFilter(res.counts.error > 0 ? 'ERROR' : 'ALL');
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const runApply = useMutation({
    mutationFn: (input: { file: File; preview: PeopleImportPreview }) =>
      api.post<PeopleImportApplyResult>('/users/import/apply', formFor(input.file, input.preview.createMissing, input.preview.previewToken)),
    onSuccess: async (res) => {
      setResult(res);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['users'] }),
        queryClient.invalidateQueries({ queryKey: ['people'] }),
        queryClient.invalidateQueries({ queryKey: ['matrix'] }),
      ]);
      toast.success(`Import done: ${res.created} added, ${res.updated} updated.`);
    },
    onError: (err, input) => {
      if (err instanceof ApiError && err.code === 'IMPORT_CHANGED') {
        // The preview no longer matches the data: show a fresh one to check before applying.
        setError('Something changed since the preview, so it has been refreshed below. Check it, then apply.');
        runPreview.mutate({ file: input.file, createMissing: input.preview.createMissing });
        return;
      }
      setError(errorMessage(err));
    },
  });

  const reset = () => {
    setFile(null);
    setPreview(null);
    setResult(null);
    setError(null);
  };

  const submitPreview = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!file) {
      setError('Choose a CSV file first.');
      return;
    }
    if (file.size > PEOPLE_IMPORT_MAX_BYTES) {
      setError('The file is larger than 1 MB. Split it into smaller files.');
      return;
    }
    runPreview.mutate({ file, createMissing });
  };

  const rows = useMemo(
    () => (preview ? preview.rows.filter((r) => filter === 'ALL' || r.action === filter) : []),
    [preview, filter],
  );
  const hasErrors = (preview?.counts.error ?? 0) > 0;
  const nothingToDo = preview !== null && preview.counts.new + preview.counts.update === 0;

  const footer = result ? (
    <div className="flex justify-end gap-2">
      <Button onClick={reset}>Import another file</Button>
      <Button variant="primary" onClick={onClose}>
        Close
      </Button>
    </div>
  ) : preview ? (
    <div className="flex flex-wrap items-center justify-end gap-3">
      {hasErrors && <p className="mr-auto text-sm text-fg-secondary">Fix the rows with errors in your file, then upload it again.</p>}
      {!hasErrors && nothingToDo && <p className="mr-auto text-sm text-fg-secondary">Nothing to change: everyone in the file is already up to date.</p>}
      <Button onClick={reset}>Choose another file</Button>
      <Button
        variant="primary"
        disabled={hasErrors || nothingToDo || runApply.isPending}
        onClick={() => {
          setError(null);
          if (file && preview) runApply.mutate({ file, preview });
        }}
      >
        {runApply.isPending ? 'Applying…' : `Apply ${preview.counts.new + preview.counts.update} change${preview.counts.new + preview.counts.update === 1 ? '' : 's'}`}
      </Button>
    </div>
  ) : (
    <div className="flex justify-end gap-2">
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" type="submit" form="people-import-form" disabled={runPreview.isPending}>
        {runPreview.isPending ? 'Checking…' : 'Preview'}
      </Button>
    </div>
  );

  return (
    <Drawer
      open
      onClose={onClose}
      size="wide"
      title="Import people from a CSV file"
      description="Adds new people and updates details of people already here, matched by email. Nothing is deleted. The optional role column can add a role, never take one away; passwords never change."
      footer={footer}
    >
      <div className="space-y-5">
        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}

        {result ? (
          <ImportSummary result={result} />
        ) : preview ? (
          <PreviewView preview={preview} rows={rows} filter={filter} onFilter={setFilter} />
        ) : (
          <form id="people-import-form" onSubmit={submitPreview} className="space-y-5">
            <section className="space-y-2 text-sm text-fg-secondary">
              <p>
                The first row must name the columns. <strong className="text-fg">email</strong> is always needed, and{' '}
                <strong className="text-fg">full_name</strong> for new people. The others are optional: a blank cell keeps what is there now.
              </p>
              <p>
                Weekly hours are spread evenly over Monday to Friday (40 becomes 8 hours a day). Up to 2,000 people and 1 MB per file.
              </p>
              <Button size="sm" onClick={() => downloadTemplate(domain)}>
                <Download size={14} aria-hidden="true" /> Download the template
              </Button>
            </section>

            <div className="space-y-1">
              <label htmlFor={ids.file} className="block text-sm font-medium text-fg">
                CSV file
              </label>
              <input
                id={ids.file}
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setError(null);
                }}
                className="block w-full text-sm text-fg file:mr-3 file:h-9 file:rounded-md file:border file:border-border-strong file:bg-surface file:px-3 file:text-fg"
              />
            </div>

            <div className="flex items-start gap-2">
              <input
                id={ids.create}
                type="checkbox"
                checked={createMissing}
                onChange={(e) => setCreateMissing(e.target.checked)}
                aria-describedby={ids.createHelp}
                className="mt-1 h-4 w-4"
              />
              <div>
                <label htmlFor={ids.create} className="text-sm font-medium text-fg">
                  Create missing departments and stacks
                </label>
                <p id={ids.createHelp} className="text-xs text-fg-muted">
                  Leave this off to catch spelling mistakes: a department or tech stack that does not exist yet is then shown as an error.
                </p>
              </div>
            </div>
          </form>
        )}
      </div>
    </Drawer>
  );
}

function ImportSummary({ result }: { result: PeopleImportApplyResult }) {
  return (
    <section aria-labelledby="import-done-heading" className="space-y-3">
      <h3 id="import-done-heading" className="flex items-center gap-2 text-base font-semibold text-fg">
        <CircleCheck size={18} aria-hidden="true" /> Import done
      </h3>
      <ul className="list-disc space-y-1 pl-5 text-sm text-fg-secondary">
        <li>
          {result.created} new {result.created === 1 ? 'person' : 'people'} added (as employees, plus any role from the role column)
        </li>
        <li>{result.updated} updated</li>
        <li>{result.unchanged} already up to date</li>
        {result.departmentsCreated.length > 0 && <li>New departments: {result.departmentsCreated.join(', ')}</li>}
        {result.stacksCreated.length > 0 && <li>New tech stacks: {result.stacksCreated.join(', ')}</li>}
      </ul>
      <p className="text-sm text-fg-secondary">
        New people can sign in with Google using their work email. For password sign-in, set a temporary password on their row.
      </p>
    </section>
  );
}

function PreviewView({
  preview,
  rows,
  filter,
  onFilter,
}: {
  preview: PeopleImportPreview;
  rows: PeopleImportRowResult[];
  filter: Filter;
  onFilter: (f: Filter) => void;
}) {
  return (
    <section aria-labelledby="import-preview-heading" className="space-y-4">
      <div>
        <h3 id="import-preview-heading" className="text-base font-semibold text-fg">
          Preview of {preview.fileName}
        </h3>
        <p className="text-sm text-fg-secondary">Nothing has been saved yet.</p>
      </div>

      {(preview.fileWarnings.length > 0 || preview.newDepartments.length > 0 || preview.newStacks.length > 0) && (
        <ul className="space-y-1 rounded-md bg-surface-subtle p-3 text-sm text-fg-secondary">
          {preview.fileWarnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
          {preview.newDepartments.length > 0 && <li>New departments to create: {preview.newDepartments.join(', ')}</li>}
          {preview.newStacks.length > 0 && <li>New tech stacks: {preview.newStacks.join(', ')}</li>}
        </ul>
      )}

      <div role="group" aria-label="Show rows" className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Button key={f.value} size="sm" variant={filter === f.value ? 'primary' : 'secondary'} aria-pressed={filter === f.value} onClick={() => onFilter(f.value)}>
            {f.label} ({f.count(preview)})
          </Button>
        ))}
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-fg-secondary">No rows in this group.</p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border-subtle">
          <table className="w-full border-collapse">
            <caption className="sr-only">Import preview, one row per line of the file</caption>
            <thead className="bg-surface-subtle">
              <tr>
                <th scope="col" className={headCell}>Line</th>
                <th scope="col" className={headCell}>Person</th>
                <th scope="col" className={headCell}>Result</th>
                <th scope="col" className={headCell}>Details</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.line} className="border-t border-border-subtle align-top">
                  <td className="px-3 py-2 text-sm tabular-nums text-fg-secondary">{r.line}</td>
                  <th scope="row" className="px-3 py-2 text-left font-normal">
                    <span className="block text-sm font-semibold text-fg">{r.fullName ?? '—'}</span>
                    <span className="block text-xs text-fg-secondary">{r.email || '(no email)'}</span>
                  </th>
                  <td className="px-3 py-2">
                    <Pill tone={ACTION_LABEL[r.action].tone}>{ACTION_LABEL[r.action].text}</Pill>
                  </td>
                  <td className="px-3 py-2 text-sm">
                    <RowDetails row={r} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function RowDetails({ row }: { row: PeopleImportRowResult }) {
  if (row.errors.length === 0 && row.changes.length === 0 && row.warnings.length === 0) return <span className="text-fg-muted">—</span>;
  return (
    <ul className="space-y-1">
      {row.errors.map((e) => (
        <li key={e} className="text-pill-review-fg">
          {e}
        </li>
      ))}
      {row.changes.map((c) => (
        <li key={c.field} className="text-fg-secondary">
          <span className="font-medium text-fg">{c.label}:</span> {c.from !== null ? `${c.from} → ` : ''}
          {c.to}
        </li>
      ))}
      {row.warnings.map((w) => (
        <li key={w} className="text-fg-secondary">
          <TriangleAlert size={12} aria-hidden="true" className="mr-1 inline" />
          {w}
        </li>
      ))}
    </ul>
  );
}
