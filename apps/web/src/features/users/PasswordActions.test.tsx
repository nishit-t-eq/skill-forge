import type { RoleCode, UserListItem } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { PeoplePage } from './PeoplePage';
import { asPeoplePage } from './testPeople';

const base = { jobTitle: null, techStack: null, resourceModel: 'BENCH', status: 'ACTIVE', managerName: null, department: null, workHours: [8, 8, 8, 8, 8] };
const people: UserListItem[] = [
  { ...base, id: 'me', email: 'lnd@skillforge.test', fullName: 'HELENA BROOKS', passwordStatus: 'SET' },
  { ...base, id: 'u1', email: 'tomas@skillforge.test', fullName: 'TOMAS LINDQVIST', passwordStatus: 'LOCKED' },
  { ...base, id: 'u2', email: 'nina@skillforge.test', fullName: 'NINA PETROVA', passwordStatus: 'NONE' },
];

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

function setup(list: (UserListItem & { roles?: RoleCode[] })[] = people) {
  const posts: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push(url);
        if (url.endsWith('/temporary-password')) return json({ temporaryPassword: 'Abcd-efgh-jkmn-pqrs', expiresAt: '2026-12-20T10:00:00Z' });
        return json({ ok: true });
      }
      if (url.includes('/people')) return json(asPeoplePage(list));
      return json(list);
    }),
  );
  render(<Harness />);
  return posts;
}

describe('People page password actions', () => {
  beforeEach(() => useAuthStore.getState().setSession('t', makeUser('LND_ADMIN', { id: 'me' })));
  afterEach(() => vi.unstubAllGlobals());

  it('shows each person’s password sign-in state, without actions on one’s own row', async () => {
    setup();
    const tomas = (await screen.findByRole('rowheader', { name: /TOMAS LINDQVIST/ })).closest('tr')!;
    expect(within(tomas).getByText('Locked')).toBeInTheDocument();
    expect(within(screen.getByRole('rowheader', { name: /NINA PETROVA/ }).closest('tr')!).getByText('Google only')).toBeInTheDocument();
    const me = screen.getByRole('rowheader', { name: /HELENA BROOKS/ }).closest('tr')!;
    expect(within(me).getByText('Password set')).toBeInTheDocument();
    expect(within(me).queryByRole('button', { name: /temporary password/i })).not.toBeInTheDocument();
  });

  it('offers no password actions for a person an L&D Admin cannot change, and says why', async () => {
    setup([...people, { ...base, id: 'u3', email: 'ada@skillforge.test', fullName: 'ADA AUDITOR', passwordStatus: 'LOCKED', roles: ['EMPLOYEE', 'AUDITOR'] }]);
    const row = (await screen.findByRole('rowheader', { name: /ADA AUDITOR/ })).closest('tr')!;
    expect(within(row).queryByRole('button', { name: /temporary password/i })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /unlock/i })).not.toBeInTheDocument();
    expect(within(row).getByText('Only a Super Admin can change a person who is Auditor.')).toBeInTheDocument();
  });

  it('unlocks a locked account', async () => {
    const posts = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Unlock sign-in for TOMAS LINDQVIST' }));
    expect(await screen.findByText('TOMAS LINDQVIST can sign in again.')).toBeInTheDocument();
    expect(posts).toEqual(['/api/v1/users/u1/unlock']);
  });

  it('sets a temporary password after a confirmation and shows it once', async () => {
    const posts = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Set a temporary password for NINA PETROVA' }));
    expect(screen.getByText(/You will see it once/)).toBeInTheDocument();
    expect(posts).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Create temporary password' }));
    expect(await screen.findByRole('heading', { name: 'Temporary password created' })).toBeInTheDocument();
    expect(screen.getByText('Abcd-efgh-jkmn-pqrs')).toBeInTheDocument();
    expect(posts).toEqual(['/api/v1/users/u2/temporary-password']);
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('Abcd-efgh-jkmn-pqrs')).not.toBeInTheDocument();
  });

  it('shows no password actions when the list has no password details', async () => {
    setup(people.map(({ passwordStatus: _drop, ...u }) => u));
    await screen.findByRole('rowheader', { name: /TOMAS LINDQVIST/ });
    expect(screen.queryByRole('button', { name: /temporary password/i })).not.toBeInTheDocument();
  });
});
