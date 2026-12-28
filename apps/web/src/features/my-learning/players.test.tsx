import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import type { ViewerProgress } from '@/features/content-studio/viewer/AssetViewer';
import { MyLearningRoutes } from './MyLearningRoutes';

// pdf.js does not run in jsdom: a stub viewer exposes the progress callbacks instead.
vi.mock('@/features/content-studio/viewer/AssetViewer', () => ({
  AssetViewer: ({ asset, progress }: { asset: { name: string }; progress?: ViewerProgress }) => (
    <div>
      <p>Viewing {asset.name}</p>
      <button type="button" onClick={() => progress?.onReachedEnd?.()}>
        Reach the end
      </button>
    </div>
  ),
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const E = '01900000-0000-7000-8000-0000000000e1';
const T = '01900000-0000-7000-8000-0000000000a1';
const Q1 = '01900000-0000-7000-8000-000000000001';
const Q2 = '01900000-0000-7000-8000-000000000002';
const FILE = '01900000-0000-7000-8000-0000000000f1';

const enrollment = (over: object = {}, test: object = {}) => ({
  id: E,
  course: { id: 'c1', title: 'Security Awareness', moduleType: 'ASSET_QUIZ', description: null },
  versionNumber: 1,
  estimatedHours: 1.5,
  status: 'IN_PROGRESS',
  progressPct: 45,
  contentItems: [
    { assetId: FILE, name: 'Policy.md', kind: 'MARKDOWN', role: 'PRIMARY', requiredPct: 90, percent: 50, pageCount: null, durationSeconds: null },
  ],
  test: {
    questionCount: 2,
    passingScore: 80,
    timeLimitMinutes: 10,
    hintsAllowed: false,
    attemptsUsed: 0,
    allowedAttempts: 3,
    lockedReason: 'Finish the main content first: Policy.md (50% of 90%).',
    openAttemptId: null,
    ...test,
  },
  attempts: [],
  ...over,
});

const attempt = (over: object = {}) => ({
  id: T,
  attemptNumber: 1,
  status: 'IN_PROGRESS',
  startedAt: '2026-12-17T09:00:00.000Z',
  submittedAt: null,
  autoSubmitted: false,
  score: null,
  passed: null,
  deadlineAt: new Date(Date.now() + 9 * 60_000).toISOString(),
  serverNow: new Date().toISOString(),
  questions: [
    { key: Q1, type: 'MCQ_SINGLE', prompt: 'Who may know your password?', points: 1, options: [{ id: 'a', text: 'Nobody' }, { id: 'b', text: 'Your manager' }] },
    { key: Q2, type: 'MCQ_MULTI', prompt: 'Which are signs of phishing?', points: 1, options: [{ id: 'a', text: 'Urgency' }, { id: 'b', text: 'Odd sender' }, { id: 'c', text: 'Your name' }] },
  ],
  answers: {},
  result: null,
  review: null,
  attemptsUsed: 1,
  allowedAttempts: 3,
  ...over,
});

type Handler = (url: string, init?: RequestInit) => Response;

function renderAt(path: string, handler: Handler) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/my-learning/*" element={<MyLearningRoutes />} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

const calls = (fetchMock: ReturnType<typeof renderAt>, method: string, suffix: string) =>
  fetchMock.mock.calls.filter(([u, i]) => (i?.method ?? 'GET') === method && String(u).endsWith(suffix)).map(([, i]) => (i?.body ? JSON.parse(String(i.body)) : undefined));

describe('course player', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists My Learning courses with a link to continue', async () => {
    renderAt('/my-learning', () =>
      json([
        {
          id: 'as1',
          bundleTitle: 'Security Basics',
          reason: 'MANDATORY',
          dueDate: null,
          status: 'ACTIVE',
          progressPct: 45,
          courses: [{ courseId: 'c1', enrollmentId: E, title: 'Security Awareness', moduleType: 'ASSET_QUIZ', status: 'IN_PROGRESS', progressPct: 45 }],
        },
      ]),
    );
    expect(await screen.findByRole('link', { name: /Continue: Security Awareness/ })).toHaveAttribute('href', `/my-learning/${E}`);
    expect(screen.getByRole('link', { name: 'Security Awareness' })).toHaveAttribute('href', `/my-learning/${E}`);
  });

  it('opens the next file, reports viewing, and tells the employee when the test opens', async () => {
    const user = userEvent.setup();
    let unlocked = false;
    const fetchMock = renderAt(`/my-learning/${E}`, (url, init) => {
      if (url.endsWith('/progress')) {
        const body = JSON.parse(String(init!.body));
        unlocked = body.reachedEnd === true;
        return json({
          item: { ...enrollment().contentItems[0], percent: unlocked ? 100 : 50 },
          status: 'IN_PROGRESS',
          progressPct: unlocked ? 90 : 45,
          testUnlocked: unlocked,
        });
      }
      return json(unlocked ? enrollment({ progressPct: 90 }, { lockedReason: null }) : enrollment());
    });
    expect(await screen.findByText('Viewing Policy.md')).toBeInTheDocument();
    expect(screen.getByText('Finish the main content first: Policy.md (50% of 90%).')).toBeInTheDocument();
    expect(screen.getByText('0 of 3 attempts used')).toBeInTheDocument();
    expect(calls(fetchMock, 'POST', '/progress')[0]).toEqual({ kind: 'DOCUMENT', assetId: FILE, reachedEnd: false });

    await user.click(screen.getByRole('button', { name: 'Reach the end' }));
    expect(await screen.findByText('The test is open now.')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Start the test/ })).toBeInTheDocument();
  });

  it('starts the test and goes to the first question', async () => {
    const user = userEvent.setup();
    const fetchMock = renderAt(`/my-learning/${E}`, (url, init) => {
      if (url.endsWith('/attempts') && init?.method === 'POST') return json(attempt(), 201);
      if (url.endsWith(`/my/attempts/${T}`)) return json(attempt());
      if (url.endsWith('/progress')) return json({ item: enrollment().contentItems[0], status: 'IN_PROGRESS', progressPct: 90, testUnlocked: false });
      return json(enrollment({}, { lockedReason: null }));
    });
    await user.click(await screen.findByRole('button', { name: /Start the test/ }));
    expect(await screen.findByText('Who may know your password?')).toBeInTheDocument();
    expect(calls(fetchMock, 'POST', `/my/enrollments/${E}/attempts`)).toHaveLength(1);
    expect(screen.getByRole('timer', { name: 'Time left' })).toHaveTextContent(/^\s*9:0\d|8:5\d/);
  });
});

describe('test player', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('saves each answer, lists unanswered questions before submitting, and shows the result', async () => {
    const user = userEvent.setup();
    const fetchMock = renderAt(`/my-learning/${E}/attempts/${T}`, (url, init) => {
      if (init?.method === 'PUT') return json({ savedAt: new Date().toISOString() });
      if (url.endsWith('/submit'))
        return json(
          attempt({
            status: 'PASSED',
            passed: true,
            score: 100,
            submittedAt: new Date().toISOString(),
            answers: { [Q1]: ['a'] },
            result: { pointsEarned: 1, pointsPossible: 1 },
            review: [
              { key: Q1, correctOptionIds: ['a'], explanation: 'Passwords are personal.', earned: 1 },
              { key: Q2, correctOptionIds: ['a', 'b'], explanation: null, earned: 0 },
            ],
          }),
        );
      return json(attempt());
    });
    await user.click(await screen.findByLabelText('Nobody'));
    expect(calls(fetchMock, 'PUT', `/answers/${Q1}`)).toEqual([{ optionIds: ['a'] }]);
    expect(screen.getByRole('button', { name: 'Question 1, answered' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Next/ }));
    expect(screen.getByText('Select every correct answer.')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Review and submit' })[0]!);
    expect(screen.getByText('1 question is not answered. Unanswered questions score zero.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    expect(await screen.findByText('You passed')).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText(/1 of 1 points · 1 of 3 attempts used/)).toBeInTheDocument();
    expect(screen.getByText('Passwords are personal.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download summary' })).toBeInTheDocument();
    const nobody = screen.getByText('Nobody').closest('li')!;
    expect(within(nobody).getByLabelText('Correct answer')).toBeInTheDocument();
    expect(within(nobody).getByText('Your answer')).toBeInTheDocument();
  });

  it('shows a hint only when the question has one', async () => {
    const user = userEvent.setup();
    renderAt(`/my-learning/${E}/attempts/${T}`, () =>
      json(attempt({ deadlineAt: null, questions: [{ ...attempt().questions[0], hint: 'Think about who owns it.' }] })),
    );
    await user.click(await screen.findByRole('button', { name: /Show hint/ }));
    expect(screen.getByText('Think about who owns it.')).toBeInTheDocument();
    expect(screen.queryByRole('timer')).not.toBeInTheDocument();
  });

  it('submits on its own when the time is up', async () => {
    const fetchMock = renderAt(`/my-learning/${E}/attempts/${T}`, (url) => {
      if (url.endsWith('/submit')) return json(attempt({ status: 'FAILED', passed: false, score: 0, autoSubmitted: true, result: { pointsEarned: 0, pointsPossible: 2 } }));
      return json(attempt({ deadlineAt: new Date(Date.now() - 1000).toISOString() }));
    });
    expect(await screen.findByText('Not passed this time')).toBeInTheDocument();
    expect(screen.getByText('The time ran out, so your saved answers were submitted.')).toBeInTheDocument();
    expect(screen.getByText('The correct answers are not shown for this attempt.')).toBeInTheDocument();
    expect(calls(fetchMock, 'POST', '/submit')).toHaveLength(1);
  });

  it('puts the answer back and says so when saving fails', async () => {
    const user = userEvent.setup();
    renderAt(`/my-learning/${E}/attempts/${T}`, (url, init) => {
      if (init?.method === 'PUT') return json({ error: { code: 'INVALID_OPTION', message: 'Choose one option.' } }, 422);
      return json(attempt());
    });
    await user.click(await screen.findByLabelText('Nobody'));
    expect(await screen.findByText('Choose one option.')).toBeInTheDocument();
    expect(screen.getByLabelText('Nobody')).not.toBeChecked();
  });
});
