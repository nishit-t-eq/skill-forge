import { summarizeWeek, weekDays, type MatrixRow } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AssignBundleDrawer } from './AssignBundleDrawer';

const days = weekDays('2026-12-14');
const BUNDLE = '01900000-0000-7000-8000-0000000000b1';
const U1 = '01900000-0000-7000-8000-0000000000a1';
const U2 = '01900000-0000-7000-8000-0000000000a2';

const row = (id: string, fullName: string): MatrixRow => ({
  user: { id, fullName, email: `${id}@skillforge.test`, techStack: 'Engineering', resourceModel: 'BENCH' },
  manager: null,
  days: days.map((date) => ({ date, blocks: [], capacityHours: 8, holiday: null, freeHours: 8, overbookedHours: 0 })),
  summary: summarizeWeek(days.map(() => ({ capacityHours: 8, blocks: [] }))),
  hasOverdue: false,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const preview = (results: object[]) => ({ bundleTitle: 'ENG-ONBOARD-01', requiredHours: 6, optionalHours: 1.5, results });
const result = (userId: string, fullName: string, over: object = {}) => ({
  userId,
  fullName,
  requiredHours: 6,
  scheduledHours: 6,
  shortfallHours: 0,
  finishDate: '2026-12-15',
  searchedUntil: '2027-06-13',
  bookedDays: 2,
  lateForDue: false,
  ...over,
});

function renderDrawer(previewBody: object) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
    String(url).endsWith('/assignments/preview')
      ? json(previewBody)
      : json([{ id: BUNDLE, title: 'ENG-ONBOARD-01', description: null, targetStack: null, courses: [], requiredHours: 6, optionalHours: 1.5, coursesMissingHours: 0, activeAssignments: 0 }]),
  );
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AssignBundleDrawer open onClose={() => undefined} rows={[row(U1, 'RAVI KUMAR SHAH'), row(U2, 'NINA PATEL')]} days={days} today="2026-12-14" preselectedIds={[U1, U2]} />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('AssignBundleDrawer finish dates', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows each employee’s finish date from the server, with the due date as optional', async () => {
    const fetchMock = renderDrawer(preview([result(U1, 'RAVI KUMAR SHAH'), result(U2, 'NINA PATEL', { finishDate: '2026-12-22', lateForDue: true })]));
    await screen.findByRole('option', { name: /ENG-ONBOARD-01/ });
    await userEvent.selectOptions(screen.getByLabelText('Bundle'), BUNDLE);
    const list = await screen.findByRole('list', { name: 'Finish date per employee' });
    expect(within(list).getByText('Finishes Tue, Dec 15 (2 days)')).toBeInTheDocument();
    expect(within(list).getByText(/Finishes Tue, Dec 22 \(2 days\), after the due date/)).toBeInTheDocument();
    expect(screen.getByText(/6h of required courses/)).toHaveTextContent('plus 1.5h optional, not scheduled');
    expect(screen.getByRole('button', { name: 'Assign to 2 employees' })).toBeEnabled();
    const body = JSON.parse(String(fetchMock.mock.calls.find(([u]) => String(u).endsWith('/preview'))![1]!.body));
    expect(body).toMatchObject({ bundleId: BUNDLE, dueDate: null, startDate: '2026-12-14' });
  });

  it('blocks assigning when someone’s bench time cannot cover the hours', async () => {
    renderDrawer(preview([result(U1, 'RAVI KUMAR SHAH'), result(U2, 'NINA PATEL', { scheduledHours: 2, shortfallHours: 4, finishDate: '2027-06-10' })]));
    await screen.findByRole('option', { name: /ENG-ONBOARD-01/ });
    await userEvent.selectOptions(screen.getByLabelText('Bundle'), BUNDLE);
    expect(await screen.findByText('Only 2h of 6h fit by Sun, Jun 13')).toBeInTheDocument();
    expect(screen.getByText(/NINA PATEL does not have enough bench time/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Assign to 2 employees' })).toBeDisabled();
  });
});
