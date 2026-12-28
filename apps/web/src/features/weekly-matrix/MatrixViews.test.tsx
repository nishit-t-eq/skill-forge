import {
  summarizeWeek,
  weekCells,
  weekDays,
  type AssignmentListItem,
  type AttemptHistory,
  type MatrixBlock,
  type MatrixDay,
  type MonthlyMatrixResponse,
  type PersonOverview,
  type RoleCode,
  type SessionUser,
  type WeeklyMatrixResponse,
} from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { WeeklyMatrixPage } from './WeeklyMatrixPage';

const ENROLLMENT = '11111111-1111-4111-8111-111111111111';
const WEEKS = ['2026-11-30', '2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28'];
const user = { id: 'u1', fullName: 'OMAR FARUK', email: 'omar@skillforge.test', techStack: 'Engineering', resourceModel: 'FLOATING' };
const manager = { id: 'm1', fullName: 'MARCUS REID' };
const work = (title: string, hours: number): MatrixBlock => ({ kind: 'PROJECT', title, hours });
const course: MatrixBlock = { kind: 'LEARNING', title: 'Security Awareness', hours: 2, enrollmentId: ENROLLMENT };
const day = (date: string, blocks: MatrixBlock[] = []): MatrixDay => {
  const used = blocks.reduce((n, b) => n + b.hours, 0);
  return { date, blocks, capacityHours: 8, holiday: null, freeHours: Math.max(0, 8 - used), overbookedHours: Math.max(0, used - 8) };
};
const weekOf = (start: string, first: MatrixBlock[]) => weekDays(start).map((d, i) => day(d, i === 0 ? first : []));
const busy = [work('Atlas', 4), work('Birch', 2), work('Cedar', 1), course];
const trackerData = { asOf: '2026-12-10T08:00:00.000Z', stale: true };
const filters = { stacks: ['Engineering'], managers: [manager] };

const week: WeeklyMatrixResponse = {
  weekStart: '2026-12-14',
  days: weekDays('2026-12-14'),
  holidays: [],
  trackerSyncOn: true,
  filters,
  rows: [{ user, manager, days: weekOf('2026-12-14', busy), summary: summarizeWeek(weekOf('2026-12-14', busy)), hasOverdue: false }],
};
const monthDays = WEEKS.flatMap((w) => weekOf(w, w === '2026-12-14' ? busy : []));
const cells = weekCells(WEEKS, monthDays, false, '2026-12-16').map((c) => (c.weekStart === '2026-11-30' ? { ...c, workMissing: 'NOT_SYNCED' as const } : c));
const month: MonthlyMatrixResponse = {
  month: '2026-12',
  weeks: WEEKS,
  holidays: [{ id: 'h1', date: '2026-12-25', name: 'Christmas Day' }],
  rows: [{ user, manager, weeks: cells, hasOverdue: false }],
  filters,
  trackerSyncOn: true,
};
const overview: PersonOverview = {
  user,
  manager,
  from: '2026-12-14',
  to: '2027-01-01',
  weeks: cells.slice(2),
  holidays: [],
  projects: [{ title: 'Atlas', hours: 4, from: '2026-12-14', to: '2026-12-14', days: 1 }],
  training: [{ enrollmentId: ENROLLMENT, course: 'Security Awareness', bundle: 'Onboarding', status: 'IN_PROGRESS', progressPct: 40, dueDate: '2026-12-18', overdue: false, plannedHours: 2 }],
  leave: [{ date: '2026-12-23', portion: 'HALF' }],
  markers: [{ kind: 'HELD', title: 'Delta', hours: 8, note: 'Held until 2027-01-08', from: '2026-12-21', to: '2026-12-21', days: 1 }],
  totals: summarizeWeek(monthDays.slice(10)),
  trackerSyncOn: true,
};
const history: AttemptHistory = {
  enrollmentId: ENROLLMENT,
  employee: { id: 'u1', fullName: 'OMAR FARUK' },
  course: { id: 'c1', title: 'Security Awareness' },
  status: 'IN_PROGRESS',
  attemptsUsed: 0,
  allowedAttempts: 3,
  entries: [],
};
const assignment: AssignmentListItem = {
  id: '01900000-0000-7000-8000-0000000000a1',
  person: { id: 'u1', fullName: 'OMAR FARUK', email: 'omar@skillforge.test', employeeCode: 'E1', status: 'ACTIVE' },
  manager,
  department: 'Engineering',
  bundle: { id: 'b1', title: 'Onboarding' },
  reason: 'BENCH',
  priority: 'NORMAL',
  status: 'ACTIVE',
  startDate: '2026-12-14',
  dueDate: '2026-12-18',
  plannedFinish: '2026-12-18',
  hoursPerDay: 2,
  overdue: false,
  assignedBy: manager,
  createdAt: '2026-12-10T10:00:00.000Z',
  progress: { courses: 2, passed: 1, pct: 50 },
  cancelled: null,
  replacedBy: null,
  replaces: null,
  completedManually: null,
  can: { cancel: true, change: true, reassign: true, complete: false },
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const answers: Record<string, unknown> = {};

function Address() {
  const { pathname, search } = useLocation();
  return <output data-testid="address">{pathname + search}</output>;
}

function open(url: string, role: RoleCode = 'MANAGER', over: Partial<SessionUser> = {}) {
  useAuthStore.getState().setSession('tok', makeUser(role, over));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[url]}>
        <WeeklyMatrixPage />
        <Address />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const address = () => screen.getByTestId('address').textContent;
const calls = () => vi.mocked(fetch).mock.calls.map(([u]) => String(u));
const weekTable = () => screen.findByRole('table', { name: 'Weekly schedule per employee' });
const monthTable = () => screen.findByRole('table', { name: 'Work and learning per employee and week' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-16T10:00:00Z') });
  Object.assign(answers, { week, month, overview, history, assignment: [assignment], reviews: [] });
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      const url = String(input).replace('/api/v1', '');
      const list = (items: unknown) => json({ items, total: 1, page: 1, pageSize: 1, pageCount: 1 });
      if (url.startsWith('/matrix/weekly')) return json(answers.week);
      if (url.startsWith('/matrix/monthly')) return json(answers.month);
      if (url.startsWith('/matrix/filter-options')) return json({ bundles: [{ id: 'b1', title: 'Onboarding' }], courses: [{ id: 'c1', title: 'Security Awareness' }, { id: 'c2', title: 'Git Basics' }] });
      if (url.startsWith('/matrix/people/')) return json(answers.overview);
      if (url.includes('/attempts')) return json(answers.history);
      if (url.startsWith('/reviews')) return list(answers.reviews);
      if (url.startsWith('/assignments/filter-options')) return json({ people: [{ id: 'u1', fullName: 'OMAR FARUK', email: 'o@skillforge.test' }], managers: [], departments: [], bundles: [], courses: [] });
      if (url.startsWith('/assignments')) return list(answers.assignment);
      return json([]);
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Month view', () => {
  it('shows each person’s weeks with work, training and bench, and opens a week', async () => {
    open('/matrix?view=month&stack=Engineering');
    const table = await monthTable();
    expect(screen.getByText('December 2026')).toBeInTheDocument();
    expect(calls()[0]).toBe('/api/v1/matrix/monthly?month=2026-12&stack=Engineering&status=ALL');
    expect(within(table).getByText('Holiday Dec 25 · Christmas Day')).toBeInTheDocument();
    const row = within(table).getByRole('row', { name: /OMAR FARUK/ });
    const cell = within(row).getAllByRole('cell')[2]!;
    expect(cell).toHaveTextContent('Work 7h');
    expect(cell).toHaveTextContent('Training 2h');
    expect(cell).toHaveTextContent('Over by 1h');
    expect(cell).toHaveTextContent('Atlas · 4h');
    expect(cell).not.toHaveTextContent('Cedar');
    fireEvent.click(within(cell).getByRole('button', { name: /^and 1 more/ }));
    expect(cell).toHaveTextContent('Cedar · 1h');

    fireEvent.click(within(cell).getByRole('button', { name: /open the week Dec 14 – Dec 18 for OMAR FARUK/ }));
    await weekTable();
    expect(address()).toBe('/matrix?stack=Engineering');
  });

  it('marks a week without loaded work instead of calling it bench time', async () => {
    open('/matrix?view=month');
    const row = within(await monthTable()).getByRole('row', { name: /OMAR FARUK/ });
    const [first, second] = within(row).getAllByRole('cell');
    expect(first).toHaveTextContent('Work not loaded for this week');
    expect(first).toHaveTextContent('Bench up to 40h');
    expect(second).toHaveTextContent('Bench 40h');
    expect(second).not.toHaveTextContent('not loaded');
  });

  it('moves by month with the arrow keys, and keeps the week when switching views', async () => {
    open('/matrix?week=2026-12-21');
    await weekTable();
    fireEvent.click(screen.getByRole('button', { name: 'Month' }));
    await monthTable();
    expect(address()).toBe('/matrix?week=2026-12-21&view=month');
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(address()).toContain('month=2027-01');
    expect(screen.getByText('January 2027')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 't' });
    expect(address()).not.toContain('month=2027');
    expect(screen.queryByRole('button', { name: 'Export' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Week' }));
    expect(address()).toBe('/matrix?week=2026-12-21');
  });
});

describe('filters', () => {
  it('finds a course by typing and keeps it in the address', async () => {
    open('/matrix');
    await weekTable();
    const box = screen.getByRole('combobox', { name: 'Course or bundle' });
    await userEvent.click(box);
    expect(await screen.findByRole('option', { name: 'Onboarding' })).toBeInTheDocument();
    expect(calls()).toContain('/api/v1/matrix/filter-options?weekStart=2026-12-14');
    await userEvent.type(box, 'secur');
    expect(screen.queryByRole('option', { name: 'Git Basics' })).not.toBeInTheDocument();
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(address()).toBe('/matrix?course=c1');
    expect(box).toHaveValue('Security Awareness');
    await waitFor(() => expect(calls().some((u) => u.includes('/matrix/weekly') && u.includes('courseId=c1'))).toBe(true));
    await userEvent.click(screen.getByRole('button', { name: 'Clear course or bundle' }));
    expect(address()).toBe('/matrix');
  });

  it('offers Flagged only to people who decide in the review queue', async () => {
    open('/matrix?status=FLAGGED', 'AUDITOR');
    await weekTable();
    expect(screen.queryByRole('option', { name: 'Flagged' })).not.toBeInTheDocument();
    expect(calls().join()).not.toContain('FLAGGED');
  });

  it('asks for Flagged as a manager', async () => {
    open('/matrix?status=FLAGGED');
    await weekTable();
    expect(screen.getByRole('option', { name: 'Flagged' })).toBeInTheDocument();
    expect(calls().join()).toContain('status=FLAGGED');
  });

  it('Show hides blocks but never changes the hours', async () => {
    open('/matrix');
    const table = await weekTable();
    const figures = () => table.querySelector('tbody th')!.textContent;
    const before = figures();
    fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), { target: { value: 'learning' } });
    expect(address()).toBe('/matrix?show=learning');
    expect(within(table).queryByText('Atlas')).not.toBeInTheDocument();
    expect(within(table).getByText('7h work not shown')).toBeInTheDocument();
    expect(figures()).toBe(before);
    expect(calls().filter((u) => u.includes('/matrix/weekly'))).toHaveLength(1);
  });
});

describe('work data notes', () => {
  it('say when the tracker is not connected, or its data is old', async () => {
    answers.week = { ...week, trackerSyncOn: false };
    open('/matrix');
    expect(await screen.findByText(/the resource tracker is not connected/)).toBeInTheDocument();
  });

  it('say when the data is old, and do not call a week without data bench time', async () => {
    answers.week = { ...week, trackerData, rows: [{ ...week.rows[0]!, workMissing: 'NOT_IN_TRACKER' }] };
    open('/matrix');
    const table = await weekTable();
    expect(screen.getByText(/last read from the resource tracker/)).toBeInTheDocument();
    expect(within(table).getByText('Not in the resource tracker')).toBeInTheDocument();
    expect(within(table).queryByText('Bench', { selector: 'span.italic' })).not.toBeInTheDocument();
    expect(within(table).getAllByText('Not loaded')).toHaveLength(4);
  });
});

describe('people without a resource model', () => {
  it('are labelled, and are not offered for assigning', async () => {
    answers.week = { ...week, rows: [{ ...week.rows[0]!, user: { ...user, resourceModel: 'UNASSIGNED' } }] };
    open('/matrix');
    const table = await weekTable();
    expect(within(table).getByText('Unassigned')).toBeInTheDocument();
    expect(within(table).queryByRole('button', { name: 'Assign a bundle to OMAR FARUK' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Assign Bundle' }));
    const dialog = await screen.findByRole('dialog', { name: 'Assign Bundle' });
    expect(within(dialog).queryByRole('checkbox', { name: /OMAR FARUK/ })).not.toBeInTheDocument();
  });

  it('get a plain message when they have nothing from this week on', async () => {
    open('/matrix');
    const table = await weekTable();
    vi.mocked(fetch).mockImplementationOnce(async () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Person not found' } }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
    fireEvent.click(within(table).getByRole('button', { name: 'Overview of OMAR FARUK' }));
    expect(await screen.findByText('Nothing to show from this week on')).toBeInTheDocument();
  });
});

describe('overview of a person', () => {
  it('opens from the name with work and learning together', async () => {
    open('/matrix?view=month');
    fireEvent.click(within(await monthTable()).getByRole('button', { name: 'Overview of OMAR FARUK' }));
    const dialog = await screen.findByRole('dialog', { name: 'OMAR FARUK' });
    expect(within(within(dialog).getByRole('region', { name: 'Projects' })).getByText('Atlas')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Work is read only here. Change it in the resource tracker.');
    expect(dialog).toHaveTextContent('Half-day leave');
    expect(dialog).toHaveTextContent('Held until 2027-01-08');
    const training = within(dialog).getByRole('region', { name: 'Training' });
    expect(training).toHaveTextContent('Due Dec 18, 2026');
    expect(training).toHaveTextContent('40%');
    // A course opens its details; closing them returns to the overview.
    fireEvent.click(within(training).getByRole('button', { name: 'Security Awareness' }));
    expect(await screen.findByRole('dialog', { name: 'Security Awareness' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(await screen.findByRole('dialog', { name: 'OMAR FARUK' })).toBeInTheDocument();
  });
});

describe('actions on a training block', () => {
  const details = async () => {
    fireEvent.click(within(await weekTable()).getByRole('button', { name: 'Course details: Security Awareness' }));
    const dialog = await screen.findByRole('dialog', { name: 'Security Awareness' });
    await within(dialog).findByRole('region', { name: 'Assignment' });
    return dialog;
  };

  it('offers a manager what the server allows, and opens the assignment page’s own dialogs', async () => {
    answers.reviews = [{ attemptId: 'at1' }];
    open('/matrix');
    const dialog = await details();
    expect(await within(dialog).findByRole('link', { name: 'Open review' })).toHaveAttribute('href', '/reviews/at1');
    expect(within(dialog).queryByRole('link', { name: 'Open training' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Mark complete' })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Schedule hours' }));
    expect(await screen.findByRole('dialog', { name: /^Schedule hours/ })).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    // Cancelling goes back to the course details.
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(within(await details2()).getByRole('button', { name: 'Reassign' }));
    expect(await screen.findByRole('dialog', { name: /^Reassign/ })).toBeInTheDocument();
  });
  const details2 = async () => {
    const dialog = await screen.findByRole('dialog', { name: 'Security Awareness' });
    await within(dialog).findByRole('button', { name: 'Reassign' });
    return dialog;
  };

  it('marks complete with a note, for those who may', async () => {
    answers.assignment = [{ ...assignment, can: { cancel: true, change: true, reassign: true, complete: true } }];
    open('/matrix', 'LND_ADMIN');
    fireEvent.click(within(await details()).getByRole('button', { name: 'Mark complete' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Mark this assignment complete?' });
    const button = within(confirm).getByRole('button', { name: 'Mark complete' });
    expect(button).toBeDisabled();
    answers.assignment = [assignment];
    vi.mocked(fetch).mockImplementationOnce(async () => json({ assignment, completedCourses: 1, certificatesIssued: 0 }));
    fireEvent.change(within(confirm).getByLabelText('Note'), { target: { value: 'Done in a workshop' } });
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    const post = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(String(post[0])).toBe(`/api/v1/assignments/${assignment.id}/complete`);
    expect(JSON.parse(String(post[1]!.body))).toEqual({ note: 'Done in a workshop' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows no actions to a read-only viewer, and launches one’s own training', async () => {
    answers.assignment = [{ ...assignment, can: { cancel: false, change: false, reassign: false, complete: false } }];
    open('/matrix', 'AUDITOR', { id: 'u1' });
    const dialog = await details();
    expect(within(dialog).getByRole('link', { name: 'Open training' })).toHaveAttribute('href', `/my-learning/${ENROLLMENT}`);
    for (const name of ['Schedule hours', 'Reassign', 'Mark complete']) expect(within(dialog).queryByRole('button', { name })).not.toBeInTheDocument();
  });
});
