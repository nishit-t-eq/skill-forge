import type { UserListItem, WorkPatternsResponse } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UsersPage } from './UsersPage';

const people: UserListItem[] = [
  { id: 'u1', email: 'kiran@skillforge.test', fullName: 'KIRAN JOSHI', jobTitle: null, techStack: null, resourceModel: 'DEDICATED', status: 'ACTIVE', managerName: 'MARCUS REID', department: 'Engineering', workHours: [8, 8, 8, 8, 8] },
  { id: 'u2', email: 'sofia@skillforge.test', fullName: 'SOFIA ROSSI', jobTitle: null, techStack: null, resourceModel: 'BENCH', status: 'ACTIVE', managerName: 'DANIELA CRUZ', department: 'Sales', workHours: [4, 4, 4, 4, 4] },
];
const history: WorkPatternsResponse = { current: [4, 4, 4, 4, 4], patterns: [{ id: 'p1', effectiveFrom: '2026-12-01', hours: [4, 4, 4, 4, 4], createdAt: '2026-12-01T00:00:00Z' }] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function setup() {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (init?.method === 'PUT') return json({ id: 'p2', effectiveFrom: '2027-01-04', hours: [6, 6, 6, 6, 0], createdAt: '' });
      if (url.includes('/work-patterns')) return json(history);
      return json(people);
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <UsersPage />
    </QueryClientProvider>,
  );
  return calls;
}

describe('UsersPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows standard and part-time working hours', async () => {
    setup();
    const kiran = (await screen.findByText('KIRAN JOSHI')).closest('tr')!;
    expect(within(kiran).getByText('Standard · 8h a day')).toBeInTheDocument();
    const sofia = screen.getByText('SOFIA ROSSI').closest('tr')!;
    expect(within(sofia).getByText(/Mon 4 · Tue 4 · Wed 4 · Thu 4 · Fri 4 \(20h\/week\)/)).toBeInTheDocument();
  });

  it('saves new hours from a start date', async () => {
    const calls = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit working hours for SOFIA ROSSI' }));
    expect(await screen.findByText('From Dec 1, 2026')).toBeInTheDocument();
    for (const [day, value] of [['Monday', '6'], ['Tuesday', '6'], ['Wednesday', '6'], ['Thursday', '6'], ['Friday', '0']]) {
      const input = screen.getByLabelText(`${day} hours`);
      await userEvent.clear(input);
      await userEvent.type(input, value!);
    }
    const from = screen.getByLabelText('Starts on');
    await userEvent.clear(from);
    await userEvent.type(from, '2027-01-04');
    await userEvent.click(screen.getByRole('button', { name: 'Save hours' }));
    const put = calls.find((c) => c.init?.method === 'PUT')!;
    expect(put.url).toContain('/users/u2/work-pattern');
    expect(JSON.parse(String(put.init!.body))).toEqual({ hours: [6, 6, 6, 6, 0], effectiveFrom: '2027-01-04' });
  });

  it('refuses hours outside 0 to 12', async () => {
    const calls = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit working hours for KIRAN JOSHI' }));
    const mon = screen.getByLabelText('Monday hours');
    await userEvent.clear(mon);
    await userEvent.type(mon, '13');
    await userEvent.click(screen.getByRole('button', { name: 'Save hours' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter hours from 0 to 12');
    expect(calls.some((c) => c.init?.method === 'PUT')).toBe(false);
  });
});
