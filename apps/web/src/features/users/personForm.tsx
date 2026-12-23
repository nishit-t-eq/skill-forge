import { ROLE_CODES, ROLE_NAMES, type RoleCode, type UserListItem } from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { api } from '@/lib/apiClient';

export const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg disabled:opacity-60';
export const labelClass = 'block text-sm font-medium text-fg';

export interface Department {
  id: string;
  name: string;
}

/** Departments and active people, for the department and manager choices. */
export function usePersonOptions() {
  const departments = useQuery({
    queryKey: ['departments'],
    queryFn: ({ signal }) => api.get<Department[]>('/departments', undefined, signal),
    staleTime: 60_000,
  });
  const people = useQuery({
    queryKey: ['users', 'manager-options'],
    queryFn: ({ signal }) => api.get<UserListItem[]>('/users', { limit: '500' }, signal),
    staleTime: 60_000,
  });
  return {
    departments: departments.data ?? [],
    managers: (people.data ?? []).filter((p) => p.status === 'ACTIVE'),
  };
}

export interface PersonFieldValues {
  fullName: string;
  email: string;
  jobTitle: string;
  departmentId: string;
  managerId: string;
}

/** Name, email, job title, department and manager: shared by Add person and the person panel. */
export function PersonFields({
  values,
  onChange,
  disabled = false,
  excludeManagerId,
}: {
  values: PersonFieldValues;
  onChange: (next: PersonFieldValues) => void;
  disabled?: boolean;
  /** The person themselves, who cannot be their own manager. */
  excludeManagerId?: string;
}) {
  const id = useId();
  const { departments, managers } = usePersonOptions();
  const set = (field: keyof PersonFieldValues) => (e: { target: { value: string } }) => onChange({ ...values, [field]: e.target.value });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1">
        <label htmlFor={`${id}-name`} className={labelClass}>
          Full name
        </label>
        <input id={`${id}-name`} className={inputClass} value={values.fullName} onChange={set('fullName')} disabled={disabled} required maxLength={150} autoComplete="off" />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-email`} className={labelClass}>
          Work email
        </label>
        <input id={`${id}-email`} type="email" className={inputClass} value={values.email} onChange={set('email')} disabled={disabled} required maxLength={190} autoComplete="off" />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-title`} className={labelClass}>
          Job title <span className="font-normal text-fg-muted">(optional)</span>
        </label>
        <input id={`${id}-title`} className={inputClass} value={values.jobTitle} onChange={set('jobTitle')} disabled={disabled} maxLength={120} autoComplete="off" />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-dept`} className={labelClass}>
          Department
        </label>
        <select id={`${id}-dept`} className={inputClass} value={values.departmentId} onChange={set('departmentId')} disabled={disabled}>
          <option value="">No department</option>
          {departments.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1 sm:col-span-2">
        <label htmlFor={`${id}-mgr`} className={labelClass}>
          Manager
        </label>
        <select id={`${id}-mgr`} className={inputClass} value={values.managerId} onChange={set('managerId')} disabled={disabled}>
          <option value="">No manager</option>
          {managers
            .filter((m) => m.id !== excludeManagerId)
            .map((m) => (
              <option key={m.id} value={m.id}>
                {m.fullName} ({m.email})
              </option>
            ))}
        </select>
      </div>
    </div>
  );
}

const ROLE_HINTS: Record<RoleCode, string> = {
  SUPER_ADMIN: 'Everything, including roles, data purges and integrations',
  LND_ADMIN: 'Courses, bundles, people and reports for the whole company',
  MANAGER: 'Their direct reports: matrix, assignments, reviews, reports',
  EMPLOYEE: 'Their own learning. Everyone has this role',
  AUDITOR: 'Read-only: audit log, reports and certificates',
};

/** Role tick boxes; roles the viewer cannot give or take away are shown but disabled. */
export function RoleCheckboxes({
  value,
  onChange,
  grantable,
  note,
}: {
  value: readonly RoleCode[];
  onChange: (next: RoleCode[]) => void;
  grantable: readonly RoleCode[];
  note: string | null;
}) {
  const id = useId();
  return (
    <fieldset className="space-y-2" aria-describedby={note ? `${id}-note` : undefined}>
      <legend className={labelClass}>Roles</legend>
      {note && (
        <p id={`${id}-note`} className="text-sm text-fg-secondary">
          {note}
        </p>
      )}
      <ul className="space-y-2">
        {ROLE_CODES.map((role) => {
          const baseline = role === 'EMPLOYEE';
          const checked = baseline || value.includes(role);
          const disabled = baseline || !grantable.includes(role);
          return (
            <li key={role}>
              <label htmlFor={`${id}-${role}`} className="flex items-start gap-2 text-sm text-fg">
                <input
                  id={`${id}-${role}`}
                  type="checkbox"
                  className="mt-0.5 h-4 w-4"
                  checked={checked}
                  disabled={disabled}
                  aria-describedby={`${id}-${role}-hint`}
                  onChange={(e) => onChange(e.target.checked ? [...value, role] : value.filter((r) => r !== role))}
                />
                <span>
                  <span className="font-medium">{ROLE_NAMES[role]}</span>
                  <span id={`${id}-${role}-hint`} className="block text-xs text-fg-secondary">
                    {ROLE_HINTS[role]}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

/** Body for create and update: empty text means "none". */
export function toPersonBody(v: PersonFieldValues) {
  return {
    fullName: v.fullName.trim(),
    email: v.email.trim(),
    jobTitle: v.jobTitle.trim() || null,
    departmentId: v.departmentId || null,
    managerId: v.managerId || null,
  };
}
