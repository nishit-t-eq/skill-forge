import type { GradingView, ReviewDetail } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { ReviewRoutes } from './ReviewRoutes';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const A = '01900000-0000-7000-8000-0000000000b2';
const FILE = '01900000-0000-7000-8000-0000000000f1';

const grading = (over: Partial<GradingView> = {}): GradingView => ({
  kind: 'DESCRIPTIVE_EXAM',
  questions: [
    {
      questionKey: 'q1',
      prompt: 'How do you open a discovery call?',
      modelAnswer: 'Agree the purpose and time, then ask open questions.',
      minWords: 5,
      answer: 'I agree the agenda and ask what matters to them.',
      wordCount: 10,
      items: [
        { itemKey: 'i1', label: 'Sets the agenda', maxPoints: 5, keywords: ['agenda'], draftPoints: 5, finalPoints: null },
        { itemKey: 'i2', label: 'Asks open questions', maxPoints: 3, keywords: ['open'], draftPoints: 1.5, finalPoints: null },
      ],
    },
  ],
  files: [],
  pointsPossible: 8,
  feedback: null,
  resultNote: null,
  integrityDecisionNeeded: false,
  canGrade: true,
  canReturn: false,
  ...over,
});

const detail = (g: GradingView, over: Partial<ReviewDetail> = {}): ReviewDetail => ({
  attemptId: A,
  moduleType: g.kind,
  toGrade: true,
  person: { id: 'p1', fullName: 'SOFIA ANDERSEN' },
  course: { id: 'c1', title: 'Consultative Selling Exam' },
  versionNumber: 1,
  attemptNumber: 1,
  submittedAt: '2026-12-17T11:15:00.000Z',
  status: 'GRADING',
  integrityScore: g.integrityDecisionNeeded ? 60 : null,
  integrityVerdict: g.integrityDecisionNeeded ? 'REVIEW' : null,
  reviewReason: null,
  score: null,
  passingScore: 70,
  workingDaysWaiting: 1,
  overdue: false,
  noManager: false,
  decision: null,
  canDecide: true,
  canOverride: false,
  attemptsUsed: 1,
  allowedAttempts: 3,
  givenBack: false,
  startedAt: '2026-12-17T11:00:00.000Z',
  clientDevice: 'DESKTOP',
  policy: null,
  integrity: null,
  events: [],
  chain: { intact: true, brokenAt: null },
  answers: [],
  history: [],
  grading: g,
  passMarkReached: false,
  allowedActions: ['NOTE'],
  blockedReason: null,
  certificate: null,
  ...over,
});

function renderAt(handler: (url: string, init?: RequestInit) => Response) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/reviews/${A}`]}>
        <Routes>
          <Route path="/reviews/*" element={<ReviewRoutes />} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

const posted = (fetchMock: ReturnType<typeof renderAt>, suffix: string) => {
  const call = fetchMock.mock.calls.find(([u, i]) => i?.method === 'POST' && String(u).endsWith(suffix));
  return call ? JSON.parse(String(call[1]!.body)) : undefined;
};

describe('grading written work on the review screen', () => {
  afterEach(() => {
    // Unmount first: signing out re-renders a mounted page outside act() (TD-54).
    cleanup();
    vi.unstubAllGlobals();
    useAuthStore.getState().clear();
    sessionStorage.clear();
  });

  it('shows the answer with the model answer and drafts, and saves the final points with feedback', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    const fetchMock = renderAt((url, init) =>
      init?.method === 'POST' ? json(detail(grading({ canGrade: false, feedback: 'Clear opening, good questions.' }), { status: 'PASSED', score: 81.25 })) : json(detail(grading())),
    );
    expect(await screen.findByRole('heading', { name: 'Written answers' })).toBeInTheDocument();
    expect(screen.getByText('I agree the agenda and ask what matters to them.')).toBeInTheDocument();
    expect(screen.getByText('Agree the purpose and time, then ask open questions.')).toBeInTheDocument();
    expect(screen.getByText('Keywords: agenda')).toBeInTheDocument();
    const second = screen.getByLabelText('Final points for Asks open questions, out of 3');
    expect(second).toHaveValue(1.5);
    await user.clear(second);
    await user.type(second, '1.5');
    expect(screen.getByText(/Total: 6.5 of 8 points \(81.25%\)/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save grade' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Write feedback of at least 10 characters.');
    await user.type(screen.getByLabelText(/Feedback for SOFIA ANDERSEN/), 'Clear opening, good questions.');
    await user.click(screen.getByRole('button', { name: 'Save grade' }));
    await waitFor(() => expect(posted(fetchMock, '/grade')).toBeDefined());
    expect(posted(fetchMock, '/grade')).toEqual({
      items: [
        { questionKey: 'q1', itemKey: 'i1', points: 5 },
        { questionKey: 'q1', itemKey: 'i2', points: 1.5 },
      ],
      feedback: 'Clear opening, good questions.',
    });
    expect(await screen.findByText('Clear opening, good questions.')).toBeInTheDocument();
  });

  it('keeps unsaved points and feedback over a reload, and forgets them once saved (TD-WR4)', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    const handler = (_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? json(detail(grading({ canGrade: false, feedback: 'Good questions, name the agenda.' }), { status: 'PASSED' })) : json(detail(grading()));
    renderAt(handler);
    const second = await screen.findByLabelText('Final points for Asks open questions, out of 3');
    await user.clear(second);
    await user.type(second, '2.5');
    await user.type(screen.getByLabelText(/Feedback for SOFIA ANDERSEN/), 'Good questions, name the agenda.');
    expect(sessionStorage.getItem(`sf-grading-draft:${A}`)).toContain('2.5');

    // A reload: the page opens again from scratch.
    cleanup();
    let fetchMock = renderAt(handler);
    expect(await screen.findByLabelText('Final points for Asks open questions, out of 3')).toHaveValue(2.5);
    expect(screen.getByLabelText(/Feedback for SOFIA ANDERSEN/)).toHaveValue('Good questions, name the agenda.');
    expect(screen.getByText('Your unsaved points and feedback were restored. They are not saved yet.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Discard them' }));
    expect(screen.getByLabelText('Final points for Asks open questions, out of 3')).toHaveValue(1.5);
    expect(screen.getByLabelText(/Feedback for SOFIA ANDERSEN/)).toHaveValue('');
    expect(sessionStorage.getItem(`sf-grading-draft:${A}`)).toBeNull();

    await user.type(screen.getByLabelText(/Feedback for SOFIA ANDERSEN/), 'Good questions, name the agenda.');
    cleanup();
    fetchMock = renderAt(handler);
    expect(await screen.findByLabelText(/Feedback for SOFIA ANDERSEN/)).toHaveValue('Good questions, name the agenda.');
    await user.click(screen.getByRole('button', { name: 'Save grade' }));
    await waitFor(() => expect(posted(fetchMock, '/grade')).toMatchObject({ feedback: 'Good questions, name the agenda.' }));
    expect(await screen.findByText('Good questions, name the agenda.')).toBeInTheDocument();
    expect(sessionStorage.getItem(`sf-grading-draft:${A}`)).toBeNull();
  });

  it('asks how to settle an integrity flag in the same decision', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    const fetchMock = renderAt((_url, init) => (init?.method === 'POST' ? json(detail(grading({ canGrade: false }), { status: 'VOIDED' })) : json(detail(grading({ integrityDecisionNeeded: true })))));
    await screen.findByRole('heading', { name: 'Written answers' });
    await user.type(screen.getByLabelText(/Feedback for/), 'Answers copied from elsewhere.');
    await user.click(screen.getByRole('button', { name: 'Save grade' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose how to settle the integrity flag.');
    await user.click(screen.getByRole('radio', { name: /Void the attempt/ }));
    await user.click(screen.getByRole('checkbox', { name: /Give this attempt back/ }));
    await user.click(screen.getByRole('button', { name: 'Save grade' }));
    await waitFor(() => expect(posted(fetchMock, '/grade')).toMatchObject({ integrity: 'VOID', giveBack: true }));
  });

  it('returns Homework for changes, and offers the hand-in files as downloads', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    const hw = grading({
      kind: 'HOMEWORK_HELPER',
      canReturn: true,
      files: [{ id: FILE, name: 'notes.pdf', kind: 'PDF', sizeBytes: 2048, uploadedAt: '2026-12-17T11:10:00.000Z' }],
      questions: [{ ...grading().questions[0]!, questionKey: 'homework', prompt: 'Describe how you handled one customer record.' }],
    });
    const fetchMock = renderAt((_url, init) => (init?.method === 'POST' ? json(detail({ ...hw, canGrade: false, canReturn: false, resultNote: 'Returned' }, { status: 'FAILED' })) : json(detail(hw))));
    expect(await screen.findByRole('heading', { name: 'Homework' })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Handed-in files' })).toHaveTextContent('notes.pdf');
    expect(screen.getByRole('button', { name: 'Download notes.pdf' })).toBeInTheDocument();
    await user.type(screen.getByLabelText(/Feedback for/), 'Name the system you used, then hand in again.');
    await user.click(screen.getByRole('button', { name: 'Return for changes' }));
    await waitFor(() => expect(posted(fetchMock, '/return')).toEqual({ feedback: 'Name the system you used, then hand in again.' }));
    expect(await screen.findByText('Returned for changes', { selector: 'span' })).toBeInTheDocument();
  });

  it('adds the To grade filter to the queue', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('/reviews/summary') ? json({ waiting: 1, overdue: 0 }) : json({ filter: 'grade', items: [], total: 0, page: 1, pageSize: 25, pageCount: 1 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/reviews']}>
          <Routes>
            <Route path="/reviews/*" element={<ReviewRoutes />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await user.click(await screen.findByRole('button', { name: 'To grade' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('filter=grade'))).toBe(true));
    expect(await screen.findByText('No written work is waiting to be graded.')).toBeInTheDocument();
  });
});
