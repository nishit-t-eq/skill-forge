import { describeWeek, ROLE_NAMES, type OffboardResult, type PersonDetail, type PersonWithPassword, type RoleCode } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TriangleAlert, UserCheck, UserX } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { PdfButton } from '@/components/PdfButton';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';
import { formatInstantDate } from '@/lib/formatters';
import { useCan } from '@/lib/permissions';
import { PasswordStatusCell } from './PasswordActions';
import { PersonFields, RoleCheckboxes, toPersonBody, type PersonFieldValues } from './personForm';
import { TemporaryPasswordNotice } from './TemporaryPasswordNotice';

const errorMessage = (e: unknown) => (e instanceof ApiError && e.message ? e.message : 'Something went wrong. Please try again.');
const sectionTitle = 'text-base font-semibold text-fg';

const fieldsOf = (p: PersonDetail): PersonFieldValues => ({
  fullName: p.fullName,
  email: p.email,
  jobTitle: p.jobTitle ?? '',
  departmentId: p.department?.id ?? '',
  managerId: p.manager?.id ?? '',
});

/** Only the fields that differ, so the server records exactly what changed. */
function changedFields(before: PersonFieldValues, after: PersonFieldValues): Record<string, string | null> {
  const a = toPersonBody(before);
  const b = toPersonBody(after);
  const out: Record<string, string | null> = {};
  for (const key of Object.keys(b) as (keyof typeof b)[]) if (a[key] !== b[key]) out[key] = b[key];
  return out;
}

export function StatusPill({ status }: { status: PersonDetail['status'] }) {
  if (status === 'ACTIVE') return <Pill tone="dedicated">Active</Pill>;
  return <Pill tone="review">{status === 'OFFBOARDED' ? 'Deactivated' : 'Suspended'}</Pill>;
}

/** One person: details, roles, and deactivate or reactivate (ADR-030). */
export function PersonPanel({ personId, onClose }: { personId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const me = useAuthStore((s) => s.user);
  const person = useQuery({
    queryKey: ['people', 'detail', personId],
    queryFn: ({ signal }) => api.get<PersonDetail>(`/people/${personId}`, undefined, signal),
  });
  const p = person.data;
  // Kept here: the body below starts afresh when the status changes, and the password must stay on screen.
  const [issued, setIssued] = useState<PersonWithPassword | null>(null);

  return (
    <Drawer open onClose={onClose} title={p ? p.fullName : 'Person'} description={p ? p.email : undefined}>
      {person.isPending ? (
        <div role="status" aria-label="Loading person" className="space-y-2">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="skeleton h-10" />
          ))}
        </div>
      ) : person.isError ? (
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load this person" body={errorMessage(person.error)} />
      ) : (
        <div className="space-y-6">
          {issued && <TemporaryPasswordNotice password={issued.temporaryPassword} expiresAt={issued.expiresAt} fullName={issued.person.fullName} />}
          <PersonBody
            key={`${p!.id}-${p!.status}`}
            person={p!}
            isSelf={p!.id === me?.id}
            onChanged={() => void queryClient.invalidateQueries({ queryKey: ['people'] })}
            onIssued={setIssued}
          />
        </div>
      )}
    </Drawer>
  );
}

function PersonBody({
  person,
  isSelf,
  onChanged,
  onIssued,
}: {
  person: PersonDetail;
  isSelf: boolean;
  onChanged: () => void;
  onIssued: (issued: PersonWithPassword) => void;
}) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState(() => fieldsOf(person));
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [roles, setRoles] = useState<RoleCode[]>(person.roles);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [offboardError, setOffboardError] = useState<string | null>(null);
  const active = person.status === 'ACTIVE';
  const canExport = useCan('report:export');

  const refresh = (detail: PersonDetail) => {
    queryClient.setQueryData(['people', 'detail', detail.id], detail);
    onChanged();
    void queryClient.invalidateQueries({ queryKey: ['users'] });
  };

  const save = useMutation({
    mutationFn: (body: Record<string, string | null>) => api.patch<PersonDetail>(`/people/${person.id}`, body),
    onSuccess: (res) => {
      refresh(res);
      setValues(fieldsOf(res));
      toast.success(`Saved ${res.fullName}.`);
    },
    onError: (e) => setDetailsError(errorMessage(e)),
  });
  const saveRoles = useMutation({
    mutationFn: (next: RoleCode[]) => api.put<PersonDetail>(`/people/${person.id}/roles`, { roles: next }),
    onSuccess: (res) => {
      refresh(res);
      toast.success(`${res.fullName}: ${res.roles.map((r) => ROLE_NAMES[r]).join(', ')}.`);
    },
    onError: (e) => setRolesError(errorMessage(e)),
  });
  const offboard = useMutation({
    mutationFn: () => api.post<OffboardResult>(`/people/${person.id}/offboard`),
    onSuccess: (res) => {
      setConfirming(false);
      refresh(res.person);
      toast.success(`${res.person.fullName} is deactivated.`);
    },
    onError: (e) => setOffboardError(errorMessage(e)),
  });
  const reactivate = useMutation({
    mutationFn: () => api.post<PersonWithPassword>(`/people/${person.id}/reactivate`),
    onSuccess: (res) => {
      onIssued(res);
      refresh(res.person);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const changes = changedFields(fieldsOf(person), values);
  const submitDetails = (e: FormEvent) => {
    e.preventDefault();
    setDetailsError(null);
    if (Object.keys(changes).length === 0) return;
    if (changes.fullName === '' || changes.email === '') {
      setDetailsError('Name and email cannot be empty.');
      return;
    }
    save.mutate(changes);
  };
  const rolesChanged = [...roles].sort().join() !== [...person.roles].sort().join();

  return (
    <div className="space-y-6">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
        <dt className="text-fg-secondary">Status</dt>
        <dd>
          <StatusPill status={person.status} />
        </dd>
        <dt className="text-fg-secondary">Password sign-in</dt>
        <dd>
          <PasswordStatusCell status={person.passwordStatus} />
        </dd>
        <dt className="text-fg-secondary">Google account</dt>
        <dd className="text-fg">{person.googleLinked ? 'Linked' : 'Not linked yet'}</dd>
        <dt className="text-fg-secondary">Last sign-in</dt>
        <dd className="text-fg">{person.lastLoginAt ? new Date(person.lastLoginAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never'}</dd>
        <dt className="text-fg-secondary">Working hours</dt>
        <dd className="text-fg">{describeWeek(person.workHours)}</dd>
        <dt className="text-fg-secondary">Direct reports</dt>
        <dd className="text-fg">{person.directReports.length === 0 ? 'None' : person.directReports.map((r) => r.fullName).join(', ')}</dd>
        {person.offboardedAt && (
          <>
            <dt className="text-fg-secondary">Deactivated</dt>
            <dd className="text-fg">{formatInstantDate(person.offboardedAt)}</dd>
          </>
        )}
      </dl>
      {canExport && (
        <PdfButton path={`/people/${person.id}/transcript/pdf`} fallbackName="training-transcript.pdf">
          Download transcript
        </PdfButton>
      )}

      <section aria-labelledby={`details-${person.id}`} className="space-y-3">
        <h3 id={`details-${person.id}`} className={sectionTitle}>
          Details
        </h3>
        {!person.canEdit && person.notEditableReason && <p className="text-sm text-fg-secondary">{person.notEditableReason}</p>}
        <form onSubmit={submitDetails} noValidate className="space-y-3">
          <PersonFields values={values} onChange={setValues} disabled={!person.canEdit} excludeManagerId={person.id} />
          {detailsError && (
            <p role="alert" className="rounded-md bg-pill-review-bg px-3 py-2 text-sm text-pill-review-fg">
              {detailsError}
            </p>
          )}
          {person.canEdit && (
            <div className="flex justify-end">
              <Button type="submit" variant="primary" disabled={save.isPending || Object.keys(changes).length === 0}>
                {save.isPending ? 'Saving…' : 'Save details'}
              </Button>
            </div>
          )}
        </form>
      </section>

      <section aria-labelledby={`roles-${person.id}`} className="space-y-3">
        <h3 id={`roles-${person.id}`} className="sr-only">
          Roles
        </h3>
        <RoleCheckboxes value={roles} onChange={setRoles} grantable={person.grantableRoles} note={person.rolesNote} />
        {rolesError && (
          <p role="alert" className="rounded-md bg-pill-review-bg px-3 py-2 text-sm text-pill-review-fg">
            {rolesError}
          </p>
        )}
        {person.grantableRoles.length > 0 && (
          <div className="flex justify-end">
            <Button
              variant="primary"
              disabled={saveRoles.isPending || !rolesChanged}
              onClick={() => {
                setRolesError(null);
                saveRoles.mutate(roles);
              }}
            >
              {saveRoles.isPending ? 'Saving…' : 'Save roles'}
            </Button>
          </div>
        )}
        <p className="text-xs text-fg-muted">A changed role takes effect at once, also in sessions the person already has open.</p>
      </section>

      {person.canEdit && !isSelf && (
        <section aria-labelledby={`leaving-${person.id}`} className="space-y-3 border-t border-border-subtle pt-4">
          <h3 id={`leaving-${person.id}`} className={sectionTitle}>
            {active ? 'Leaving the company' : 'Coming back'}
          </h3>
          {active ? (
            <>
              <p className="text-sm text-fg-secondary">For leavers. Their certificates, results and history are kept, and they can be reactivated later.</p>
              <Button
                onClick={() => {
                  setOffboardError(null);
                  setConfirming(true);
                }}
              >
                <UserX size={16} aria-hidden="true" /> Deactivate {person.fullName}
              </Button>
            </>
          ) : (
            <>
              <p className="text-sm text-fg-secondary">They get a new temporary password. Assignments cancelled when they left stay cancelled; assign again if needed.</p>
              <Button onClick={() => reactivate.mutate()} disabled={reactivate.isPending}>
                <UserCheck size={16} aria-hidden="true" /> {reactivate.isPending ? 'Reactivating…' : `Reactivate ${person.fullName}`}
              </Button>
            </>
          )}
        </section>
      )}

      <DangerConfirmModal
        open={confirming}
        title={`Deactivate ${person.fullName}?`}
        impact={
          <ul className="list-disc space-y-1 pl-5">
            <li>They are signed out everywhere at once and can no longer sign in.</li>
            <li>
              {person.openAssignments === 0
                ? 'They have no open assignments.'
                : `${person.openAssignments} open assignment${person.openAssignments === 1 ? ' is' : 's are'} cancelled with the reason “Person left”; planned training is taken off the calendar.`}
            </li>
            <li>
              {person.directReports.length === 0
                ? 'Nobody reports to them.'
                : `${person.directReports.length} direct report${person.directReports.length === 1 ? '' : 's'} will report to ${person.manager ? person.manager.fullName : 'no one (they have no manager)'}.`}
            </li>
            <li>Certificates, results and the audit history are kept.</li>
          </ul>
        }
        warning="You can reactivate them later, but cancelled assignments stay cancelled."
        confirmLabel="Deactivate"
        pending={offboard.isPending}
        error={offboardError}
        onConfirm={() => offboard.mutate()}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
