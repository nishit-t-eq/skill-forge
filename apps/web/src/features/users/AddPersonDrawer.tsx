import { createPersonSchema, grantableRoles, type PersonWithPassword, type RoleCode } from '@skillforge/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { api, ApiError } from '@/lib/apiClient';
import { usePermissions } from '@/lib/permissions';
import { PersonFields, RoleCheckboxes, toPersonBody, type PersonFieldValues } from './personForm';
import { TemporaryPasswordNotice } from './TemporaryPasswordNotice';

const EMPTY: PersonFieldValues = { fullName: '', email: '', jobTitle: '', departmentId: '', managerId: '' };

/** Adds one person with a temporary password, shown once (ADR-030). */
export function AddPersonDrawer({ onClose, onOpenPerson }: { onClose: () => void; onOpenPerson: (id: string) => void }) {
  const queryClient = useQueryClient();
  const permissions = usePermissions();
  const grantable = grantableRoles(permissions);
  const [values, setValues] = useState(EMPTY);
  const [roles, setRoles] = useState<RoleCode[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<PersonWithPassword | null>(null);

  const create = useMutation({
    mutationFn: (body: unknown) => api.post<PersonWithPassword>('/people', body),
    onSuccess: (res) => {
      setAdded(res);
      void queryClient.invalidateQueries({ queryKey: ['people'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e) => setError(e instanceof ApiError && e.message ? e.message : 'Something went wrong. Please try again.'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsed = createPersonSchema.safeParse({ ...toPersonBody(values), roles });
    if (!parsed.success) {
      setError(parsed.error.issues.map((i) => i.message).join(' '));
      return;
    }
    create.mutate(parsed.data);
  };

  const formId = 'add-person-form';
  return (
    <Drawer
      open
      onClose={onClose}
      title={added ? 'Person added' : 'Add a person'}
      description={added ? `${added.person.fullName} (${added.person.email})` : 'They get a temporary password and choose their own at first sign-in.'}
      footer={
        added ? (
          <div className="flex justify-end gap-2">
            <Button onClick={() => onOpenPerson(added.person.id)}>Open their details</Button>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" type="submit" form={formId} disabled={create.isPending}>
              {create.isPending ? 'Adding…' : 'Add person'}
            </Button>
          </div>
        )
      }
    >
      {added ? (
        <TemporaryPasswordNotice password={added.temporaryPassword} expiresAt={added.expiresAt} fullName={added.person.fullName} />
      ) : (
        <form id={formId} onSubmit={submit} noValidate className="space-y-5">
          <PersonFields values={values} onChange={setValues} />
          <RoleCheckboxes
            value={roles}
            onChange={setRoles}
            grantable={grantable}
            note={grantable.includes('SUPER_ADMIN') ? null : 'You can give the Manager role. Only a Super Admin can give Super Admin, L&D Admin and Auditor roles.'}
          />
          {error && (
            <p role="alert" className="rounded-md bg-pill-review-bg px-3 py-2 text-sm text-pill-review-fg">
              {error}
            </p>
          )}
        </form>
      )}
    </Drawer>
  );
}
