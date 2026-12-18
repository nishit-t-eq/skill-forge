import {
  PURGE_JOB_STATUS_LABELS,
  RETENTION_ACKNOWLEDGEMENT,
  RETENTION_AGE_WINDOW_LABELS,
  RETENTION_DATA_CLASS_HELP,
  RETENTION_DATA_CLASS_LABELS,
  RETENTION_DATA_CLASSES,
  retentionWindowsFor,
  type PurgeJobItem,
  type PurgeJobStatus,
  type RetentionAgeWindow,
  type RetentionDataClass,
  type RetentionPreview,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, Download, FileText, Search, TriangleAlert } from 'lucide-react';
import { useId, useState } from 'react';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { formatBytes } from '@/lib/formatters';
import { retentionApi, retentionKeys } from './retentionApi';

const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const fieldClass = 'h-9 rounded-md border border-border-strong bg-surface px-2 text-base text-fg';
const STATUS_TONE: Record<PurgeJobStatus, PillTone> = { QUEUED: 'neutral', RUNNING: 'brand', COMPLETED: 'dedicated', FAILED: 'review' };
const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
const day = (ymd: string) => dateFmt.format(new Date(`${ymd}T00:00:00Z`));
const n = (v: number) => v.toLocaleString();

/** The red warning from master spec 11.2. */
export function purgeWarning(p: RetentionPreview): string {
  return `You are about to permanently delete ${n(p.rows)} rows of ${RETENTION_DATA_CLASS_LABELS[p.dataClass]} older than ${p.cutoffDate}. This action is irreversible and may remove historical audit/attempt records.`;
}

/**
 * Data retention (ADR-022): pick a class and an age, preview what would go, then purge with the shared
 * danger dialog (typed phrase, tick box, own password). Jobs run in the background; each has a receipt and,
 * when kept, an archive to download.
 */
export function RetentionPanel() {
  const queryClient = useQueryClient();
  const ids = { dataClass: useId(), age: useId(), help: useId() };
  const overview = useQuery({
    queryKey: retentionKeys.overview,
    queryFn: ({ signal }) => retentionApi.overview(signal),
    refetchInterval: (q) => (q.state.data?.jobs.some((j) => j.status === 'QUEUED' || j.status === 'RUNNING') ? 5000 : false),
  });
  const [dataClass, setDataClass] = useState<RetentionDataClass>('attempt_events');
  const [age, setAge] = useState<RetentionAgeWindow>('5y');
  const [preview, setPreview] = useState<RetentionPreview | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [archive, setArchive] = useState(true);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const runPreview = useMutation({
    mutationFn: retentionApi.preview,
    onSuccess: setPreview,
    onError: (err) => toast.error(message(err, 'Could not preview. Please try again.')),
  });
  const purge = useMutation({
    mutationFn: retentionApi.purge,
    onSuccess: () => {
      setConfirming(false);
      setPreview(null);
      toast.success('Purge started. It runs in the background; its receipt appears below when it has finished.');
      void queryClient.invalidateQueries({ queryKey: retentionKeys.overview });
    },
    onError: (err) => setDialogError(message(err, 'Could not start the purge. Please try again.')),
  });

  const chooseClass = (c: RetentionDataClass) => {
    setDataClass(c);
    setPreview(null);
    if (!retentionWindowsFor(c).includes(age)) setAge('1y');
  };
  const download = (what: 'receipt' | 'archive', job: PurgeJobItem) =>
    retentionApi[what](job).catch((err: unknown) => toast.error(message(err, 'Could not download the file. Please try again.')));

  if (overview.isPending) {
    return (
      <Card>
        <div role="status" aria-label="Loading data retention" className="space-y-2 p-4">
          <div className="skeleton h-10" />
        </div>
      </Card>
    );
  }
  if (overview.isError) {
    return (
      <Card>
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load data retention" body="Please try again in a moment." />
      </Card>
    );
  }
  const { hasPassword, jobs } = overview.data;
  const active = jobs.find((j) => j.status === 'QUEUED' || j.status === 'RUNNING');

  return (
    <Card>
      <section aria-labelledby="retention-title" className="space-y-4 p-4 md:p-5">
        <div>
          <div className="flex items-center gap-2">
            <Archive size={18} aria-hidden="true" className="text-brand" />
            <h2 id="retention-title" className="text-lg font-semibold text-fg">
              Data retention
            </h2>
            <Pill tone="neutral">Keep everything</Pill>
          </div>
          <p className="mt-1 max-w-2xl text-sm text-fg-secondary">
            SkillForge keeps all records forever. Nothing is removed on a schedule. Here a Super Admin can permanently remove old
            records of one kind. People, courses, results, certificates and files are never removed here.
          </p>
        </div>

        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            runPreview.mutate({ dataClass, window: age });
          }}
        >
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.dataClass} className="text-sm font-medium text-fg">
              Records
            </label>
            <select id={ids.dataClass} value={dataClass} onChange={(e) => chooseClass(e.target.value as RetentionDataClass)} aria-describedby={ids.help} className={fieldClass}>
              {RETENTION_DATA_CLASSES.map((c) => (
                <option key={c} value={c}>
                  {RETENTION_DATA_CLASS_LABELS[c]}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.age} className="text-sm font-medium text-fg">
              Age
            </label>
            <select
              id={ids.age}
              value={age}
              onChange={(e) => {
                setAge(e.target.value as RetentionAgeWindow);
                setPreview(null);
              }}
              className={fieldClass}
            >
              {retentionWindowsFor(dataClass).map((w) => (
                <option key={w} value={w}>
                  {RETENTION_AGE_WINDOW_LABELS[w]}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" size="sm" disabled={runPreview.isPending}>
            <Search size={14} aria-hidden="true" />
            {runPreview.isPending ? 'Counting…' : 'Preview'}
          </Button>
        </form>
        <p id={ids.help} className="max-w-2xl text-sm text-fg-secondary">
          {RETENTION_DATA_CLASS_HELP[dataClass]}
        </p>

        {preview && (
          <div aria-label="Preview" role="region" className="space-y-3 rounded-md border border-border-subtle p-3">
            <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
              <Stat label="Rows that would be deleted" value={n(preview.rows)} />
              <Stat label="Older than" value={`${day(preview.cutoffDate)} (UTC)`} />
              <Stat label="Oldest" value={preview.oldestAt ? timeFmt.format(new Date(preview.oldestAt)) : 'None'} />
              <Stat label="Newest" value={preview.newestAt ? timeFmt.format(new Date(preview.newestAt)) : 'None'} />
              {preview.attempts != null && <Stat label="Test attempts" value={n(preview.attempts)} />}
              {preview.people != null && <Stat label="People" value={n(preview.people)} />}
              {preview.courses != null && <Stat label="Courses" value={n(preview.courses)} />}
              <Stat label="Rough size" value={formatBytes(preview.approxBytes)} />
            </dl>
            {preview.rows === 0 ? (
              <p className="text-sm text-fg-secondary">Nothing to delete for this choice.</p>
            ) : (
              <>
                <p role="alert" className="rounded-md bg-pill-review-bg px-3 py-2 text-sm font-medium text-pill-review-fg">
                  {purgeWarning(preview)}
                </p>
                {!hasPassword && (
                  <p className="text-sm text-fg">
                    To purge, you confirm with your own password. You do not have one yet: set one first with <strong>Change password</strong> (ask another Super
                    Admin for a temporary password if you have never had one). Confirming with Google comes later.
                  </p>
                )}
                {active && <p className="text-sm text-fg">A purge is already waiting or running. Only one runs at a time.</p>}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!hasPassword || Boolean(active)}
                  onClick={() => {
                    setDialogError(null);
                    setArchive(true);
                    setConfirming(true);
                  }}
                >
                  Purge these rows…
                </Button>
              </>
            )}
          </div>
        )}

        <h3 className="pt-2 text-base font-semibold text-fg">Purges</h3>
        {jobs.length === 0 ? (
          <p className="text-sm text-fg-secondary">No purge has been run.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <caption className="sr-only">Purges, newest first</caption>
              <thead className="border-b border-border-subtle">
                <tr>
                  <th className={headCell}>Started</th>
                  <th className={headCell}>Records</th>
                  <th className={headCell}>Older than</th>
                  <th className={headCell}>Status</th>
                  <th className={headCell}>Rows deleted</th>
                  <th className={headCell}>Files</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {jobs.map((j) => (
                  <tr key={j.id}>
                    <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">
                      {timeFmt.format(new Date(j.createdAt))}
                      {j.requestedBy && <span className="block text-xs text-fg-secondary">{j.requestedBy.fullName}</span>}
                    </td>
                    <td className="px-3 py-2 text-sm text-fg">{RETENTION_DATA_CLASS_LABELS[j.dataClass] ?? j.dataClass}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">{day(j.cutoffDate)}</td>
                    <td className="px-3 py-2 text-sm">
                      <Pill tone={STATUS_TONE[j.status]}>{PURGE_JOB_STATUS_LABELS[j.status]}</Pill>
                      {j.error && <span className="mt-1 block max-w-xs break-words text-xs text-fg-secondary">{j.error}</span>}
                    </td>
                    <td className="px-3 py-2 text-sm text-fg">
                      {n(j.deletedRows)} of {n(j.expectedRows)}
                    </td>
                    <td className="px-3 py-2 text-sm">
                      <div className="flex flex-wrap gap-1">
                        {(j.status === 'COMPLETED' || j.status === 'FAILED') && (
                          <Button size="sm" variant="ghost" aria-label={`Download receipt of the purge started ${timeFmt.format(new Date(j.createdAt))}`} onClick={() => void download('receipt', j)}>
                            <FileText size={14} aria-hidden="true" /> Receipt
                          </Button>
                        )}
                        {j.archiveFileName ? (
                          <Button size="sm" variant="ghost" aria-label={`Download archive ${j.archiveFileName}`} onClick={() => void download('archive', j)}>
                            <Download size={14} aria-hidden="true" /> Archive
                          </Button>
                        ) : (
                          !j.archiveRequested && <span className="text-xs text-fg-secondary">No archive kept</span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {preview && (
        <DangerConfirmModal
          open={confirming}
          title={`Purge ${RETENTION_DATA_CLASS_LABELS[preview.dataClass].toLowerCase()}?`}
          impact={
            <ul className="space-y-1">
              <li>
                <strong>{n(preview.rows)}</strong> rows of {RETENTION_DATA_CLASS_LABELS[preview.dataClass]} older than {day(preview.cutoffDate)}
              </li>
              {preview.oldestAt && preview.newestAt && (
                <li>
                  From {timeFmt.format(new Date(preview.oldestAt))} to {timeFmt.format(new Date(preview.newestAt))}
                </li>
              )}
              {preview.people != null && <li>{n(preview.people)} people{preview.courses != null ? `, ${n(preview.courses)} courses` : ''}</li>}
              <li>About {formatBytes(preview.approxBytes)}</li>
            </ul>
          }
          warning={purgeWarning(preview)}
          confirmLabel="Purge for good"
          typedPhrase={preview.phrase}
          acknowledgement={RETENTION_ACKNOWLEDGEMENT}
          password={{ label: 'Your password', hint: 'We ask again to check it is you. Wrong passwords count toward the usual lock.' }}
          pending={purge.isPending}
          error={dialogError}
          onCancel={() => setConfirming(false)}
          onConfirm={({ password }) => {
            setDialogError(null);
            purge.mutate({
              dataClass: preview.dataClass,
              window: preview.window,
              cutoffDate: preview.cutoffDate,
              phrase: preview.phrase,
              acknowledged: true,
              password,
              archive,
            });
          }}
        >
          <label className="flex items-start gap-2 text-sm text-fg">
            <input type="checkbox" checked={archive} onChange={(e) => setArchive(e.target.checked)} className="mt-0.5 h-4 w-4" />
            <span>
              Keep an archive first (recommended)
              <span className="block text-xs text-fg-muted">
                A compressed file of every deleted row, with its checksum, in the files folder on the server. Download it from the list below.
              </span>
            </span>
          </label>
        </DangerConfirmModal>
      )}
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-fg-secondary">{label}</dt>
      <dd className="text-fg">{value}</dd>
    </div>
  );
}
