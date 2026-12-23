import { CERTIFICATE_STATUSES, CERTIFICATE_STATUS_LABELS, type CertificateItem } from '@skillforge/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Award, TriangleAlert } from 'lucide-react';
import { useId, useState } from 'react';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { useCan } from '@/lib/permissions';
import { certificateKeys, certificatesApi, REGISTER_PAGE_SIZE, type RegisterFilters } from './certificatesApi';
import { CertificateActions, certificateDate, CertificateStatusPill, CompletedByHandPill, validityText } from './CertificateParts';

const EMPTY: RegisterFilters = { status: '', courseId: '', q: '' };
const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';

/**
 * The certificate register (ADR-018): L&D Admins, Super Admins and Auditors see every certificate,
 * managers their team's. L&D Admins and Super Admins can revoke.
 */
export function CertificatesPage() {
  const canRevoke = useCan('certificate:revoke');
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<RegisterFilters>(EMPTY);
  const [filters, setFilters] = useState<RegisterFilters>(EMPTY);
  const [offset, setOffset] = useState(0);
  const [revoking, setRevoking] = useState<CertificateItem | null>(null);
  const ids = { status: useId(), course: useId(), q: useId() };

  const query = useQuery({
    queryKey: certificateKeys.register(filters, offset),
    queryFn: ({ signal }) => certificatesApi.register(filters, offset, signal),
    placeholderData: keepPreviousData,
  });
  const revoke = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => certificatesApi.revoke(id, reason),
    onSuccess: () => {
      setRevoking(null);
      toast.success('Certificate revoked. The verification page now shows it as revoked.');
      void queryClient.invalidateQueries({ queryKey: certificateKeys.all });
    },
  });

  const data = query.data;
  const apply = (next: RegisterFilters) => {
    setOffset(0);
    setFilters(next);
  };

  return (
    <div className="space-y-4">
      <Card>
        <form
          className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4"
          onSubmit={(e) => {
            e.preventDefault();
            apply(draft);
          }}
        >
          <div>
            <label htmlFor={ids.q} className="mb-1 block text-sm font-medium text-fg">
              Person
            </label>
            <input id={ids.q} className={inputClass} placeholder="Name or employee code" value={draft.q} maxLength={100} onChange={(e) => setDraft({ ...draft, q: e.target.value })} />
          </div>
          <div>
            <label htmlFor={ids.course} className="mb-1 block text-sm font-medium text-fg">
              Course
            </label>
            <select id={ids.course} className={inputClass} value={draft.courseId} onChange={(e) => setDraft({ ...draft, courseId: e.target.value })}>
              <option value="">All courses</option>
              {(data?.courses ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={ids.status} className="mb-1 block text-sm font-medium text-fg">
              Status
            </label>
            <select id={ids.status} className={inputClass} value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as RegisterFilters['status'] })}>
              <option value="">Any status</option>
              {CERTIFICATE_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {CERTIFICATE_STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-end gap-2">
            <Button type="submit" variant="primary">
              Apply filters
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setDraft(EMPTY);
                apply(EMPTY);
              }}
            >
              Clear
            </Button>
          </div>
        </form>
      </Card>

      <Card>
        {query.isPending ? (
          <div role="status" aria-label="Loading certificates" className="space-y-2 p-4">
            <div className="skeleton h-10" />
            <div className="skeleton h-10" />
          </div>
        ) : query.isError ? (
          <StateMessage
            role="alert"
            icon={TriangleAlert}
            title="Could not load the certificates"
            body="Please try again in a moment."
            action={<Button onClick={() => void query.refetch()}>Try again</Button>}
          />
        ) : data!.items.length === 0 ? (
          <StateMessage icon={Award} title="No certificates match" body="Certificates appear here when people pass courses that give one." />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse">
                <caption className="sr-only">Certificates, newest first</caption>
                <thead className="border-b border-border-subtle">
                  <tr>
                    <th className={headCell}>Person</th>
                    <th className={headCell}>Course</th>
                    <th className={headCell}>Issued</th>
                    <th className={headCell}>Validity</th>
                    <th className={headCell}>Status</th>
                    <th className={headCell}>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {data!.items.map((c) => (
                    <tr key={c.id}>
                      <td className="px-3 py-2 text-sm font-medium text-fg">{c.recipient.fullName}</td>
                      <td className="px-3 py-2 text-sm text-fg">
                        {c.course.title}
                        <span className="block text-xs text-fg-muted">Version {c.versionNumber}</span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">{certificateDate(c.issuedAt)}</td>
                      <td className="px-3 py-2 text-sm text-fg-secondary">
                        {validityText(c)}
                        {c.revokeReason && <span className="block text-xs text-fg-muted">Reason: {c.revokeReason}</span>}
                      </td>
                      <td className="px-3 py-2">
                        <CertificateStatusPill status={c.status} />
                        <span className="mt-1 block">
                          <CompletedByHandPill certificate={c} />
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <CertificateActions certificate={c} compact />
                          {canRevoke && c.status !== 'REVOKED' && (
                            <Button size="sm" variant="ghost" onClick={() => setRevoking(c)} aria-label={`Revoke: ${c.course.title}, ${c.recipient.fullName}`}>
                              Revoke
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-border-subtle p-3 text-sm text-fg-secondary">
              <span>
                {offset + 1}–{offset + data!.items.length} of {data!.total} certificate{data!.total === 1 ? '' : 's'}
              </span>
              <span className="flex gap-2">
                <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - REGISTER_PAGE_SIZE))}>
                  Previous
                </Button>
                <Button size="sm" variant="ghost" disabled={offset + REGISTER_PAGE_SIZE >= data!.total} onClick={() => setOffset(offset + REGISTER_PAGE_SIZE)}>
                  Next
                </Button>
              </span>
            </div>
          </>
        )}
      </Card>

      <DangerConfirmModal
        open={!!revoking}
        title="Revoke this certificate?"
        impact={
          revoking && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-fg-muted">Person</dt>
              <dd>{revoking.recipient.fullName}</dd>
              <dt className="text-fg-muted">Course</dt>
              <dd>
                {revoking.course.title} (version {revoking.versionNumber})
              </dd>
              <dt className="text-fg-muted">Issued</dt>
              <dd>{certificateDate(revoking.issuedAt)}</dd>
              <dt className="text-fg-muted">Number</dt>
              <dd className="break-all font-mono text-xs">{revoking.credentialUuid}</dd>
            </dl>
          )
        }
        warning="From now on the verification page shows this certificate as revoked, with today's date. This cannot be undone."
        confirmLabel="Revoke certificate"
        typedPhrase="REVOKE"
        reason={{ label: 'Reason', minLength: 5, maxLength: 255, hint: 'Saved in the audit log. Not shown on the public verification page.' }}
        pending={revoke.isPending}
        error={revoke.error ? (revoke.error instanceof ApiError ? revoke.error.message : 'Could not revoke the certificate. Please try again.') : null}
        onConfirm={({ reason }) => revoking && revoke.mutate({ id: revoking.id, reason })}
        onCancel={() => {
          revoke.reset();
          setRevoking(null);
        }}
      />
    </div>
  );
}
