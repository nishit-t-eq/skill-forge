import type { PeoplePage as PeoplePageData, PersonDetail, PersonListItem } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { PeoplePage } from './PeoplePage';

const ENG = '00000000-0000-4000-8000-0000000000d1';
const MARCUS = '00000000-0000-4000-8000-000000000004';
const base = { jobTitle: null, department: { id: ENG, name: 'Engineering' }, manager: null, status: 'ACTIVE' as const, passwordStatus: 'NONE' as const, lastLoginAt: null, workHours: [8, 8, 8, 8, 8] };
const people: PersonListItem[] = [
  { ...base, id: MARCUS, email: 'manager.eng@skillforge.test', fullName: 'MARCUS REID', roles: ['MANAGER', 'EMPLOYEE'] },
  { ...base, id: 'u-ravi', email: 'ravi@skillforge.test', fullName: 'RAVI KUMAR SHAH', roles: ['EMPLOYEE'], manager: { id: MARCUS, fullName: 'MARCUS REID' } },
  { ...base, id: 'u-admin', email: 'admin@skillforge.test', fullName: 'VERA KOVAC', roles: ['SUPER_ADMIN'] },
];
const detail = (p: PersonListItem, over: Partial<PersonDetail> = {}): PersonDetail => ({
  ...p,
  employeeCode: null,
  techStack: null,
  googleLinked: false,
  offboardedAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  directReports: [],
  openAssignments: 0,
  canEdit: true,
  notEditableReason: null,
  grantableRoles: ['MANAGER', 'EMPLOYEE'],
  rolesNote: 'You can give or take away the Manager role. Only a Super Admin can change Super Admin, L&D Admin and Auditor roles.',
  ...over,
});
const details: Record<string, PersonDetail> = {
  'u-ravi': detail(people[1]!, { openAssignments: 2, directReports: [{ id: 'u-nina', fullName: 'NINA PETROVA' }] }),
  'u-admin': detail(people[2]!, { canEdit: false, notEditableReason: 'Only a Super Admin can change a person who is Super Admin.', grantableRoles: [], rolesNote: 'Only a Super Admin can change a person who is Super Admin.' }),
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <PeoplePage />
      <Toaster />
    </QueryClientProvider>
  );
}

interface Sent {
  url: string;
  method: string;
  body: unknown;
}

function setup(over: { total?: number; offboarded?: PersonDetail } = {}) {
  const sent: Sent[] = [];
  const gets: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (method === 'GET') gets.push(url);
      else sent.push({ url, method, body });
      if (url.includes('/departments')) return json([{ id: ENG, name: 'Engineering', parentId: null }]);
      if (url.includes('/users')) return json(people.map((p) => ({ id: p.id, email: p.email, fullName: p.fullName, status: 'ACTIVE' })));
      if (method === 'POST' && url.endsWith('/people')) {
        return json({ person: detail({ ...base, id: 'u-new', email: body.email, fullName: body.fullName, roles: ['MANAGER', 'EMPLOYEE'], passwordStatus: 'TEMPORARY' }), temporaryPassword: 'Tmp-pass-1234-wxyz', expiresAt: '2026-12-19T10:00:00Z' }, 201);
      }
      if (method === 'PATCH') return json({ ...details['u-ravi']!, ...body });
      if (method === 'PUT') return json({ ...details['u-ravi']!, roles: ['MANAGER', 'EMPLOYEE'] });
      if (url.endsWith('/offboard')) {
        return json({ person: { ...details['u-ravi']!, status: 'OFFBOARDED', openAssignments: 0 }, cancelledAssignments: 2, movedReports: 1, newManager: { id: MARCUS, fullName: 'MARCUS REID' } });
      }
      if (url.endsWith('/reactivate')) {
        return json({ person: { ...over.offboarded!, status: 'ACTIVE', offboardedAt: null }, temporaryPassword: 'Back-again-5678-abcd', expiresAt: '2026-12-19T10:00:00Z' });
      }
      const one = /\/people\/([\w-]+)$/.exec(url.split('?')[0]!);
      if (one) return json(one[1] === over.offboarded?.id ? over.offboarded : details[one[1]!]);
      return json({ items: people, total: over.total ?? people.length, page: Number(new URL(url, 'http://x').searchParams.get('page') ?? 1), pageSize: 25 } satisfies PeoplePageData);
    }),
  );
  render(<Harness />);
  return { sent, gets };
}

describe('People page (ADR-030)', () => {
  beforeEach(() => useAuthStore.getState().setSession('t', makeUser('LND_ADMIN', { id: 'me' })));
  afterEach(() => vi.unstubAllGlobals());

  it('lists people with their roles and filters and pages on the server', async () => {
    const { gets } = setup({ total: 60 });
    const ravi = (await screen.findByRole('rowheader', { name: /RAVI KUMAR SHAH/ })).closest('tr')!;
    expect(within(ravi).getByText('Employee')).toBeInTheDocument();
    expect(within(screen.getByRole('rowheader', { name: /MARCUS REID/ }).closest('tr')!).getByText('Manager')).toBeInTheDocument();
    expect(screen.getByText('Showing 1–25 of 60')).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('Status'), 'Deactivated');
    await userEvent.selectOptions(screen.getByLabelText('Role'), 'Manager');
    await userEvent.selectOptions(screen.getByLabelText('Department'), 'Engineering');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    const last = new URL(gets.filter((u) => u.includes('/people?')).at(-1)!, 'http://x').searchParams;
    expect(Object.fromEntries(last)).toMatchObject({ status: 'OFFBOARDED', role: 'MANAGER', departmentId: ENG, page: '2', pageSize: '25' });
  });

  it('adds a person; an L&D Admin can tick only Manager; the temporary password is shown once', async () => {
    const { sent } = setup();
    await userEvent.click(await screen.findByRole('button', { name: /Add person/ }));
    const dialog = screen.getByRole('dialog', { name: 'Add a person' });
    expect(within(dialog).getByRole('checkbox', { name: /Super Admin/ })).toBeDisabled();
    expect(within(dialog).getByRole('checkbox', { name: /L&D Admin/ })).toBeDisabled();
    expect(within(dialog).getByRole('checkbox', { name: /Auditor/ })).toBeDisabled();
    expect(within(dialog).getByRole('checkbox', { name: /^Employee/ })).toBeChecked();
    expect(within(dialog).getByText(/Only a Super Admin can give Super Admin, L&D Admin and Auditor roles/)).toBeInTheDocument();

    await userEvent.type(within(dialog).getByLabelText('Full name'), 'ZARA AHMED');
    await userEvent.type(within(dialog).getByLabelText('Work email'), 'zara.ahmed@skillforge.test');
    await userEvent.selectOptions(within(dialog).getByLabelText('Department'), 'Engineering');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /^Manager/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add person' }));

    expect(await screen.findByRole('dialog', { name: 'Person added' })).toBeInTheDocument();
    expect(screen.getByText('Tmp-pass-1234-wxyz')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(sent).toEqual([
      { url: '/api/v1/people', method: 'POST', body: { fullName: 'ZARA AHMED', email: 'zara.ahmed@skillforge.test', jobTitle: null, departmentId: ENG, managerId: null, roles: ['MANAGER'] } },
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('Tmp-pass-1234-wxyz')).not.toBeInTheDocument();
  });

  it('refuses an empty form without calling the server', async () => {
    const { sent } = setup();
    await userEvent.click(await screen.findByRole('button', { name: /Add person/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add person' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/Enter a name/);
    expect(sent).toEqual([]);
  });

  it('offers the training transcript of a person', async () => {
    const { gets } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'RAVI KUMAR SHAH' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Download transcript' }));
    await vi.waitFor(() => expect(gets).toContain('/api/v1/people/u-ravi/transcript/pdf'));
  });

  it('opens a person, saves only changed details, and changes roles', async () => {
    const { sent } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'RAVI KUMAR SHAH' }));
    const panel = await screen.findByRole('dialog', { name: 'RAVI KUMAR SHAH' });
    const title = await within(panel).findByLabelText(/Job title/);
    await userEvent.type(title, 'Senior Engineer');
    await userEvent.click(within(panel).getByRole('button', { name: 'Save details' }));
    expect(sent[0]).toEqual({ url: '/api/v1/people/u-ravi', method: 'PATCH', body: { jobTitle: 'Senior Engineer' } });

    expect(within(panel).getByText(/You can give or take away the Manager role/)).toBeInTheDocument();
    expect(within(panel).getByText('A changed role takes effect at once, also in sessions the person already has open.')).toBeInTheDocument();
    expect(within(panel).queryByText(/within 15 minutes/)).not.toBeInTheDocument();
    expect(within(panel).getByRole('checkbox', { name: /Super Admin/ })).toBeDisabled();
    await userEvent.click(within(panel).getByRole('checkbox', { name: /^Manager/ }));
    await userEvent.click(within(panel).getByRole('button', { name: 'Save roles' }));
    expect(sent[1]).toEqual({ url: '/api/v1/people/u-ravi/roles', method: 'PUT', body: { roles: ['EMPLOYEE', 'MANAGER'] } });
  });

  it('shows why a protected person cannot be changed', async () => {
    setup();
    await userEvent.click(await screen.findByRole('button', { name: 'VERA KOVAC' }));
    const panel = await screen.findByRole('dialog', { name: 'VERA KOVAC' });
    expect((await within(panel).findAllByText('Only a Super Admin can change a person who is Super Admin.')).length).toBeGreaterThan(0);
    expect(within(panel).getByLabelText('Full name')).toBeDisabled();
    expect(within(panel).queryByRole('button', { name: 'Save details' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /Deactivate/ })).not.toBeInTheDocument();
  });

  it('deactivates a leaver after a confirmation that explains what happens', async () => {
    const { sent } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'RAVI KUMAR SHAH' }));
    const panel = await screen.findByRole('dialog', { name: 'RAVI KUMAR SHAH' });
    await userEvent.click(await within(panel).findByRole('button', { name: 'Deactivate RAVI KUMAR SHAH' }));
    const confirm = screen.getByRole('alertdialog', { name: 'Deactivate RAVI KUMAR SHAH?' });
    expect(within(confirm).getByText(/signed out everywhere at once/)).toBeInTheDocument();
    expect(within(confirm).getByText(/2 open assignments are cancelled with the reason “Person left”/)).toBeInTheDocument();
    expect(within(confirm).getByText(/1 direct report will report to MARCUS REID/)).toBeInTheDocument();
    expect(within(confirm).getByText(/Certificates, results and the audit history are kept/)).toBeInTheDocument();
    expect(sent).toEqual([]);
    await userEvent.click(within(confirm).getByRole('button', { name: 'Deactivate' }));
    expect(sent).toEqual([{ url: '/api/v1/people/u-ravi/offboard', method: 'POST', body: null }]);
    expect(await screen.findByText('RAVI KUMAR SHAH is deactivated.')).toBeInTheDocument();
  });

  it('reactivates a deactivated person and shows the new temporary password', async () => {
    const gone = detail({ ...people[1]!, id: 'u-gone', fullName: 'GONE PERSON', status: 'OFFBOARDED' }, { offboardedAt: '2026-12-10T00:00:00Z' });
    people.push({ ...gone });
    try {
      const { sent } = setup({ offboarded: gone });
      await userEvent.click(await screen.findByRole('button', { name: 'GONE PERSON' }));
      const panel = await screen.findByRole('dialog', { name: 'GONE PERSON' });
      expect(await within(panel).findByText(/They get a new temporary password/)).toBeInTheDocument();
      await userEvent.click(within(panel).getByRole('button', { name: 'Reactivate GONE PERSON' }));
      expect(sent).toEqual([{ url: '/api/v1/people/u-gone/reactivate', method: 'POST', body: null }]);
      expect(await within(panel).findByText('Back-again-5678-abcd')).toBeInTheDocument();
    } finally {
      people.pop();
    }
  });

  it('does not let people change their own roles or deactivate themselves', async () => {
    useAuthStore.getState().setSession('t', makeUser('LND_ADMIN', { id: 'u-ravi' }));
    details['u-ravi'] = { ...details['u-ravi']!, grantableRoles: [], rolesNote: 'You cannot change your own roles. Ask another Super Admin.' };
    try {
      setup();
      await userEvent.click(await screen.findByRole('button', { name: 'RAVI KUMAR SHAH' }));
      const panel = await screen.findByRole('dialog', { name: 'RAVI KUMAR SHAH' });
      expect(await within(panel).findByText('You cannot change your own roles. Ask another Super Admin.')).toBeInTheDocument();
      expect(within(panel).queryByRole('button', { name: 'Save roles' })).not.toBeInTheDocument();
      expect(within(panel).queryByRole('button', { name: /Deactivate/ })).not.toBeInTheDocument();
    } finally {
      details['u-ravi'] = detail(people[1]!, { openAssignments: 2, directReports: [{ id: 'u-nina', fullName: 'NINA PETROVA' }] });
    }
  });
});
