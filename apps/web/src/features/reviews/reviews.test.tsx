import { DEFAULT_INTEGRITY_RULES, type ReviewDetail, type ReviewQueueItem } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { IntegrityPolicyPage } from './IntegrityPolicyPage';
import { ReviewRoutes } from './ReviewRoutes';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const A = '01900000-0000-7000-8000-0000000000b1';

const item = (over: Partial<ReviewQueueItem> = {}): ReviewQueueItem => ({
  attemptId: A,
  person: { id: 'p1', fullName: 'TOMAS LINDQVIST' },
  course: { id: 'c1', title: 'Data Protection Exam' },
  versionNumber: 1,
  attemptNumber: 1,
  submittedAt: '2026-12-17T11:15:00.000Z',
  status: 'NEEDS_REVIEW',
  integrityScore: 50,
  integrityVerdict: 'REVIEW',
  reviewReason: null,
  score: 100,
  passingScore: 80,
  workingDaysWaiting: 4,
  overdue: true,
  noManager: true,
  decision: null,
  canDecide: true,
  canOverride: false,
  moduleType: 'ASSET_QUIZ',
  toGrade: false,
  ...over,
});

const detail = (over: Partial<ReviewDetail> = {}): ReviewDetail => ({
  ...item(),
  attemptsUsed: 1,
  allowedAttempts: 3,
  givenBack: false,
  startedAt: '2026-12-17T11:00:00.000Z',
  clientDevice: 'DESKTOP',
  policy: { id: 'pol', version: 1 },
  integrity: {
    score: 50,
    verdict: 'REVIEW',
    fatal: false,
    breakdown: [
      { rule: 'FOCUS_LOST', label: 'Left the exam window', count: 3, pointsLost: 10 },
      { rule: 'PASTE_DETECTED', label: 'Tried to paste', count: 1, pointsLost: 25 },
    ],
  },
  events: [
    { seq: 1, type: 'attempt.started', label: 'attempt.started', at: '2026-12-17T11:00:00.000Z', clientAt: null, payload: {} },
    { seq: 2, type: 'PASTE_DETECTED', label: 'Tried to paste', at: '2026-12-17T11:07:10.000Z', clientAt: '2026-12-17T11:07:10.000Z', payload: { chars: 240 } },
  ],
  chain: { intact: true, brokenAt: null },
  answers: [{ key: 'q1', prompt: 'Where may customer data be stored?', type: 'MCQ_SINGLE', points: 1, earned: 1, options: [{ id: 'a', text: 'Approved systems', isCorrect: true, chosen: true }] }],
  history: [],
  grading: null,
  passMarkReached: true,
  allowedActions: ['APPROVE_PASS', 'CONFIRM_FAIL', 'VOID', 'NOTE'],
  blockedReason: null,
  certificate: null,
  ...over,
});

function renderAt(path: string, handler: (url: string, init?: RequestInit) => Response, element = <ReviewRoutes />, routePath = '/reviews/*') {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={routePath} element={element} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('review queue and review screen', () => {
  afterEach(() => {
    // Unmount first: signing out re-renders a mounted page outside act() (TD-54).
    cleanup();
    vi.unstubAllGlobals();
    useAuthStore.getState().clear();
  });

  it('lists waiting items with counts and markers, and switches filters', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession('t', makeUser('LND_ADMIN'));
    const fetchMock = renderAt('/reviews', (url) =>
      url.includes('/reviews/summary') ? json({ waiting: 2, overdue: 1 }) : json({ filter: 'waiting', items: [item()], total: 1, page: 1, pageSize: 25, pageCount: 1 }),
    );
    const row = (await screen.findByRole('link', { name: 'TOMAS LINDQVIST' })).closest('tr')!;
    expect(row).toHaveTextContent('Waiting 3+ days');
    expect(row).toHaveTextContent('No manager');
    expect(row).toHaveTextContent('50 · Needs review');
    expect(row).toHaveTextContent('100% / 80%');
    expect(within(row).getByRole('link')).toHaveAttribute('href', `/reviews/${A}`);
    expect(await screen.findByRole('button', { name: 'Waiting for me 2' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Waiting 3+ days 1' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('filter=overdue'))).toBe(true));
  });

  it('pages the queue with the page count from the server (TD-50)', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession('t', makeUser('LND_ADMIN'));
    const fetchMock = renderAt('/reviews', (url) => {
      if (url.includes('/reviews/summary')) return json({ waiting: 30, overdue: 0 });
      const page = Number(new URL(url, 'http://localhost').searchParams.get('page'));
      return json({ filter: 'waiting', items: [item({ attemptId: `a${page}`, person: { id: 'p', fullName: `PERSON ${page}` } })], total: 30, page, pageSize: 25, pageCount: 2 });
    });
    expect(await screen.findByRole('link', { name: 'PERSON 1' })).toBeInTheDocument();
    const pages = screen.getByRole('navigation', { name: 'Pages' });
    expect(pages).toHaveTextContent('Page 1 of 2 · 30 items');
    expect(within(pages).getByRole('button', { name: 'Previous' })).toBeDisabled();
    await user.click(within(pages).getByRole('button', { name: 'Next' }));
    expect(await screen.findByRole('link', { name: 'PERSON 2' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('page=2'))).toBe(true);
    expect(pages).toHaveTextContent('Page 2 of 2 · 30 items');
    expect(within(pages).getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('gives an Auditor the decided items only, read only', async () => {
    useAuthStore.getState().setSession('t', makeUser('AUDITOR'));
    const fetchMock = renderAt('/reviews', () => json({ filter: 'decided', items: [], total: 0, page: 1, pageSize: 25, pageCount: 1 }));
    expect(await screen.findByText('No attempts match this filter.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Waiting for me/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decided' })).toHaveAttribute('aria-pressed', 'true');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/reviews/summary'))).toBe(false);
  });

  it('shows the evidence and decides with a note; Void offers the give-back box', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    const fetchMock = renderAt(`/reviews/${A}`, (url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return json(
          detail({
            status: 'VOIDED',
            allowedActions: [],
            decision: { id: 'd1', action: 'VOID', decidedAs: 'MANAGER', decidedBy: { id: 'm', fullName: 'MARCUS REID' }, note: body.note, giveBack: true, statusBefore: 'NEEDS_REVIEW', statusAfter: 'VOIDED', previousDecisionId: null, at: '2026-12-18T09:00:00.000Z' },
            history: [{ id: 'd1', action: 'VOID', decidedAs: 'MANAGER', decidedBy: { id: 'm', fullName: 'MARCUS REID' }, note: body.note, giveBack: true, statusBefore: 'NEEDS_REVIEW', statusAfter: 'VOIDED', previousDecisionId: null, at: '2026-12-18T09:00:00.000Z' }],
          }),
        );
      }
      return json(detail());
    });
    expect(await screen.findByRole('heading', { name: 'TOMAS LINDQVIST: Data Protection Exam' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /Tried to paste 1 25/ })).toBeInTheDocument();
    expect(screen.getByText('The recorded history is complete and unchanged.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Download summary' }));
    await waitFor(() => expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain(`/api/v1/reviews/${A}/pdf`));
    expect(screen.getByText(/cannot see a second device/)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Recorded events' })).getByText('240 characters')).toBeInTheDocument();
    expect(screen.getByText('1 of 3')).toBeInTheDocument();

    const save = screen.getByRole('button', { name: 'Save decision' });
    expect(save).toBeDisabled();
    expect(screen.queryByLabelText(/Give this attempt back/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: /Void and allow retake/ }));
    await user.click(screen.getByLabelText(/Give this attempt back/));
    await user.type(screen.getByLabelText('Note (required)'), 'Too short');
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText('Note (required)'), ': Wi-Fi dropped, retake fairly.');
    await user.click(save);
    expect(await screen.findByText('Decision saved.')).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(String(post[0])).toMatch(new RegExp(`/reviews/${A}/decision$`));
    expect(JSON.parse(String(post[1]!.body))).toEqual({ action: 'VOID', note: 'Too short: Wi-Fi dropped, retake fairly.', giveBack: true });
    const history = await screen.findByRole('list', { name: 'Decisions and notes' });
    expect(history).toHaveTextContent('Voided, attempt given back');
    expect(history).toHaveTextContent('MARCUS REID as manager');
  });

  it('shows why a SCORM pass is held instead of an integrity score (ADR-029)', async () => {
    useAuthStore.getState().setSession('t', makeUser('LND_ADMIN'));
    const reason = 'Finished in 3 min, under the company minimum of 10 min';
    const scorm = { moduleType: 'SCORM_2004', integrityScore: null, integrityVerdict: null, reviewReason: reason, score: null };
    renderAt('/reviews', (url) =>
      url.includes('/reviews/summary') ? json({ waiting: 1, overdue: 0 }) : json({ filter: 'waiting', items: [item(scorm)], total: 1, page: 1, pageSize: 25, pageCount: 1 }),
    );
    const row = (await screen.findByRole('link', { name: 'TOMAS LINDQVIST' })).closest('tr')!;
    expect(row).toHaveTextContent(reason);
    expect(row).not.toHaveTextContent('Not scored');
    cleanup();

    renderAt(`/reviews/${A}`, () => json(detail({ ...scorm, policy: null, integrity: null, answers: [], allowedActions: ['APPROVE_PASS', 'CONFIRM_FAIL', 'VOID', 'NOTE'] })));
    expect(await screen.findByText('Why it is here')).toBeInTheDocument();
    expect(screen.getByText(/The course reported a pass, but it was finished faster than the company minimum time/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Approve pass/ })).toBeInTheDocument();
  });

  it('explains when the viewer cannot decide', async () => {
    useAuthStore.getState().setSession('t', makeUser('LND_ADMIN'));
    renderAt(`/reviews/${A}`, () => json(detail({ allowedActions: [], blockedReason: 'Waiting for the manager until Monday.' })));
    expect(await screen.findByText('Waiting for the manager until Monday.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save decision' })).not.toBeInTheDocument();
  });
});

describe('Settings → Exam integrity', () => {
  afterEach(() => vi.unstubAllGlobals());

  const view = (version = 1, rules = DEFAULT_INTEGRITY_RULES) => ({
    id: `v${version}`,
    version,
    createdAt: '2026-12-21T09:00:00.000Z',
    createdBy: version === 1 ? null : { id: 'l', fullName: 'HELENA BROOKS' },
    rules,
    isDefault: version === 1,
    defaults: DEFAULT_INTEGRITY_RULES,
    history: Array.from({ length: version }, (_, i) => ({ id: `v${version - i}`, version: version - i, createdAt: '2026-12-21T09:00:00.000Z', createdBy: null })),
  });

  const scormView = (minPassMinutes = 10) => ({ minPassMinutes, defaultMinPassMinutes: 10 });

  it('changes the SCORM minimum time, checking the 0 to 240 range (ADR-029)', async () => {
    const user = userEvent.setup();
    const fetchMock = renderAt(
      '/settings/exam-integrity',
      (url, init) =>
        url.includes('/settings/scorm') ? json(init?.method === 'PUT' ? scormView(JSON.parse(String(init.body)).minPassMinutes) : scormView()) : json(view()),
      <IntegrityPolicyPage />,
      '/settings/exam-integrity',
    );
    const field = await screen.findByLabelText('Minimum time for a pass (minutes)');
    expect(field).toHaveValue(10);
    const save = screen.getByRole('button', { name: 'Save minimum time' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/0 turns the check off. The default is 10./)).toBeInTheDocument();

    await user.clear(field);
    await user.type(field, '300');
    expect(await screen.findByText('At most 240 minutes')).toBeInTheDocument();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    await user.clear(field);
    expect(await screen.findByText('Enter a number of minutes.')).toBeInTheDocument();
    await user.type(field, '2.5');
    expect(await screen.findByText('Whole minutes only')).toBeInTheDocument();

    await user.clear(field);
    await user.type(field, '0');
    expect(save).toBeEnabled();
    await user.click(save);
    expect(await screen.findByText('Saved. SCORM passes are no longer checked for time.')).toBeInTheDocument();
    const put = fetchMock.mock.calls.find(([u, i]) => String(u).includes('/settings/scorm') && i?.method === 'PUT')!;
    expect(JSON.parse(String(put[1]!.body))).toEqual({ minPassMinutes: 0 });
    expect(save).toBeDisabled();
  });

  it('checks the limits, saves a new version and offers a reset', async () => {
    const user = userEvent.setup();
    const fetchMock = renderAt(
      '/settings/exam-integrity',
      (url, init) =>
        url.includes('/settings/scorm') ? json(scormView()) : init?.method === 'PUT' ? json(view(2, JSON.parse(String(init.body)).rules)) : json(view()),
      <IntegrityPolicyPage />,
      '/settings/exam-integrity',
    );
    expect(await screen.findByRole('heading', { name: 'Rules in use: version 1' })).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save as a new version' });
    expect(save).toBeDisabled();
    expect(screen.getByRole('button', { name: /Reset to defaults/ })).toBeDisabled();

    const review = screen.getByLabelText('Review from this score');
    await user.clear(review);
    await user.type(review, '85');
    expect(await screen.findByText('The clean minimum must be above the review minimum.')).toBeInTheDocument();
    expect(save).toBeDisabled();
    await user.clear(review);
    await user.type(review, '50');

    const copy = within(screen.getByRole('group', { name: 'Tried to copy or cut' })).getByLabelText('Points each time');
    await user.clear(copy);
    await user.type(copy, '8');
    await user.click(save);
    expect(await screen.findByRole('heading', { name: 'Rules in use: version 2' })).toBeInTheDocument();
    const put = fetchMock.mock.calls.find(([, i]) => i?.method === 'PUT')!;
    const sent = JSON.parse(String(put[1]!.body)).rules;
    expect(sent.verdicts).toEqual({ CLEAN_MIN_SCORE: 80, REVIEW_MIN_SCORE: 50, INVALID_BELOW: 50 });
    expect(sent.rules.COPY_DETECTED.weight).toBe(8);
    expect(screen.getByRole('list', { name: 'Versions' })).toHaveTextContent('Version 2In use');
    expect(screen.getByRole('button', { name: /Reset to defaults/ })).toBeEnabled();
  });
});
