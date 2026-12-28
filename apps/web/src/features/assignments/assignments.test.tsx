import type { AssignmentFilterOptions, AssignmentListItem, AssignmentListResponse } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { AssignmentsPage } from './AssignmentsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const A1 = '01900000-0000-7000-8000-0000000000a1';

const item = (over: Partial<AssignmentListItem> = {}): AssignmentListItem => ({
  id: A1,
  person: { id: 'p-nina', fullName: 'NINA PETROVA', email: 'nina@example.test', employeeCode: 'E106', status: 'ACTIVE' },
  manager: { id: 'm1', fullName: 'MARCUS REID' },
  department: 'Engineering',
  bundle: { id: 'b1', title: 'ENG-ONBOARD-01 · Engineering Onboarding' },
  reason: 'SKILL_GAP',
  priority: 'NORMAL',
  status: 'ACTIVE',
  startDate: '2026-12-21',
  dueDate: '2027-01-29',
  plannedFinish: '2027-01-04',
  hoursPerDay: 1,
  overdue: false,
  assignedBy: { id: 'm1', fullName: 'MARCUS REID' },
  createdAt: '2026-12-16T10:00:00.000Z',
  progress: { courses: 3, passed: 1, pct: 40 },
  cancelled: null,
  replacedBy: null,
  replaces: null,
  completedManually: null,
  can: { cancel: true, change: true, reassign: true, complete: false },
  ...over,
});

const page = (items: AssignmentListItem[]): AssignmentListResponse => ({ items, total: items.length, page: 1, pageSize: 25, pageCount: 1 });
const options: AssignmentFilterOptions = {
  people: [
    { id: 'p-nina', fullName: 'NINA PETROVA', email: 'nina@example.test' },
    { id: 'p-omar', fullName: 'OMAR FARUK', email: 'omar@example.test' },
    // The signed-in manager (makeUser's id): in their own scope, but work cannot be reassigned to oneself.
    { id: '00000000-0000-4000-8000-000000000001', fullName: 'TEST USER', email: 'user@skillforge.test' },
  ],
  managers: [{ id: 'm1', fullName: 'MARCUS REID' }],
  departments: [{ id: 'd1', name: 'Engineering' }],
  bundles: [{ id: 'b1', title: 'ENG-ONBOARD-01 · Engineering Onboarding' }],
  courses: [{ id: 'c1', title: 'Git Fundamentals' }],
};

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function renderPage(role: Parameters<typeof makeUser>[0], handler: Handler) {
  useAuthStore.getState().setSession('t', makeUser(role));
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/assignments/filter-options')) return json(options);
    return handler(url, init);
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AssignmentsPage />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof renderPage>) =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init!.body)) }));

describe('AssignmentsPage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.getState().clear();
  });

  it('lists assignments with status, progress, due date and the allowed actions', async () => {
    renderPage('MANAGER', () => json(page([item(), item({ id: 'a2', status: 'CANCELLED', cancelled: { reason: 'Wrong person', by: null, at: '2026-12-16T10:00:00.000Z' }, can: { cancel: false, change: false, reassign: false, complete: false } })])));
    const row = (await screen.findAllByRole('row'))[1]!;
    expect(within(row).getByRole('rowheader')).toHaveTextContent('NINA PETROVA');
    expect(row).toHaveTextContent('1/3 passed');
    expect(row).toHaveTextContent('Jan 29, 2027');
    expect(within(row).getByRole('button', { name: /^Cancel for NINA PETROVA/ })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: /^Reassign/ })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /^Mark complete/ })).not.toBeInTheDocument();
    expect(screen.getByText('Reason: Wrong person')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Cancel for / })).toHaveLength(1);
  });

  it('offers the transcript to people who may download reports', async () => {
    const fetchMock = renderPage('AUDITOR', (url) => (url.includes('/transcript/pdf') ? json({ error: { code: 'NOT_FOUND', message: 'Person not found' } }, 404) : json(page([item()]))));
    await userEvent.click(await screen.findByRole('button', { name: 'Transcript of NINA PETROVA' }));
    await waitFor(() => expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain('/api/v1/people/p-nina/transcript/pdf'));
  });

  it('hides the transcript without that permission', async () => {
    renderPage('MANAGER', () => json(page([item()])));
    expect(await screen.findByRole('button', { name: /^Transcript of/ })).toBeInTheDocument();
    const user = makeUser('MANAGER');
    act(() => useAuthStore.getState().setSession('t', { ...user, permissions: user.permissions.filter((p) => p !== 'report:export') }));
    expect(screen.queryByRole('button', { name: /^Transcript of/ })).not.toBeInTheDocument();
  });

  it('sends the filters to the server', async () => {
    const fetchMock = renderPage('LND_ADMIN', () => json(page([item()])));
    await screen.findByText('NINA PETROVA', { selector: 'th' });
    // Active assignments by default.
    expect(String(fetchMock.mock.calls.find(([u]) => String(u).includes('/assignments?'))![0])).toContain('status=ACTIVE');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'OVERDUE');
    await userEvent.selectOptions(screen.getByLabelText('Bundle'), 'b1');
    await userEvent.type(screen.getByLabelText('Person'), 'nina{Enter}');
    await waitFor(() => {
      const last = String(fetchMock.mock.calls.filter(([u]) => String(u).includes('/assignments?')).at(-1)![0]);
      expect(last).toContain('status=OVERDUE');
      expect(last).toContain('bundleId=b1');
      expect(last).toContain('q=nina');
    });
  });

  it('cancels with a reason in the danger dialog', async () => {
    const fetchMock = renderPage('MANAGER', (url, init) =>
      init?.method === 'POST' ? json({ assignment: item({ status: 'CANCELLED' }) }) : json(page([item()])),
    );
    await userEvent.click(await screen.findByRole('button', { name: /^Cancel for / }));
    const dialog = screen.getByRole('alertdialog', { name: 'Cancel this assignment?' });
    const confirm = within(dialog).getByRole('button', { name: 'Cancel assignment' });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'Assigned by mistake');
    await userEvent.click(confirm);
    await waitFor(() => expect(posts(fetchMock)).toEqual([{ url: `/api/v1/assignments/${A1}/cancel`, body: { reason: 'Assigned by mistake' } }]));
    expect(await screen.findByText(/Cancelled: ENG-ONBOARD-01/)).toBeInTheDocument();
  });

  it('lets L&D mark complete with a note', async () => {
    const fetchMock = renderPage('LND_ADMIN', (url, init) =>
      init?.method === 'POST'
        ? json({ assignment: item({ status: 'COMPLETED' }), completedCourses: 2, certificatesIssued: 1 })
        : json(page([item({ can: { cancel: true, change: true, reassign: true, complete: true } })])),
    );
    await userEvent.click(await screen.findByRole('button', { name: /^Mark complete for / }));
    const dialog = screen.getByRole('alertdialog', { name: 'Mark this assignment complete?' });
    await userEvent.type(within(dialog).getByLabelText('Note'), 'Done at a partner');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mark complete' }));
    await waitFor(() => expect(posts(fetchMock)).toEqual([{ url: `/api/v1/assignments/${A1}/complete`, body: { note: 'Done at a partner' } }]));
    expect(await screen.findByText(/2 courses passed by hand, 1 certificate issued/)).toBeInTheDocument();
  });

  it('changes the hours and shows the server’s refusal', async () => {
    const fetchMock = renderPage('MANAGER', (url, init) =>
      init?.method === 'POST'
        ? json({ error: { code: 'NOT_ENOUGH_BENCH_TIME', message: 'Only 2h of the 6h still to do fit. Nothing was changed.' } }, 422)
        : json(page([item()])),
    );
    await userEvent.click(await screen.findByRole('button', { name: /^Change dates for / }));
    const drawer = screen.getByRole('dialog', { name: /Change dates · NINA PETROVA/ });
    // Training has started (40%), so the start date is locked.
    expect(within(drawer).getByLabelText('Start date')).toBeDisabled();
    const hours = within(drawer).getByLabelText('Hours per day');
    await userEvent.clear(hours);
    await userEvent.type(hours, '3');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save changes' }));
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('Nothing was changed');
    expect(posts(fetchMock)).toEqual([{ url: `/api/v1/assignments/${A1}/change`, body: { hoursPerDay: 3 } }]);
  });

  it('reassigns to another person with a reason', async () => {
    const fetchMock = renderPage('MANAGER', (url, init) =>
      init?.method === 'POST'
        ? json({ assignment: item({ status: 'CANCELLED' }), newAssignmentId: 'a9', plan: { finishDate: '2027-01-08', bookedDays: 6, scheduledHours: 6, lateForDue: false } })
        : json(page([item()])),
    );
    await userEvent.click(await screen.findByRole('button', { name: /^Reassign for / }));
    const drawer = screen.getByRole('dialog', { name: /Reassign · ENG-ONBOARD-01/ });
    // The current person is not offered.
    expect(within(drawer).queryByRole('option', { name: /NINA PETROVA/ })).not.toBeInTheDocument();
    // Nor is the person doing the reassigning (the server refuses it).
    expect(within(drawer).queryByRole('option', { name: /TEST USER/ })).not.toBeInTheDocument();
    expect(within(drawer).getByRole('option', { name: /OMAR FARUK/ })).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('button', { name: 'Reassign' }));
    expect(within(drawer).getByRole('alert')).toHaveTextContent('Choose the person');
    await userEvent.selectOptions(within(drawer).getByLabelText('New person'), 'p-omar');
    await userEvent.type(within(drawer).getByLabelText('Reason'), 'Nina moved to a project');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Reassign' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    const [call] = posts(fetchMock);
    expect(call!.url).toBe(`/api/v1/assignments/${A1}/reassign`);
    expect(call!.body).toMatchObject({ assigneeId: 'p-omar', reason: 'Nina moved to a project', dueDate: '2027-01-29', hoursPerDay: 1 });
    expect(await screen.findByText(/Reassigned ENG-ONBOARD-01 .* to OMAR FARUK/)).toBeInTheDocument();
  });

  it('shows Auditors a read-only list', async () => {
    renderPage('AUDITOR', () => json(page([item({ can: { cancel: false, change: false, reassign: false, complete: false } })])));
    await screen.findByText('NINA PETROVA', { selector: 'th' });
    expect(screen.queryByRole('button', { name: /Cancel for|Reassign for|Change dates for/ })).not.toBeInTheDocument();
    expect(screen.getByText(/You can read assignments/)).toBeInTheDocument();
  });
});
