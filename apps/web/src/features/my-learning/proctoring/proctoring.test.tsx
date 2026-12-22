import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { MyLearningRoutes } from '../MyLearningRoutes';
import { EventQueue } from './eventQueue';
import { answerSessionQuestions, isMobileDevice, rememberSessionId, sessionIdFor } from './examSession';
import { blockedShortcut } from './useProctoring';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const apiError = (status: number, code: string, message = 'No') => json({ error: { code, message } }, status);

const E = '01900000-0000-7000-8000-0000000000e2';
const T = '01900000-0000-7000-8000-0000000000a2';
const Q1 = '01900000-0000-7000-8000-000000000011';

const enrollment = (test: object = {}, over: object = {}) => ({
  id: E,
  course: { id: 'c2', title: 'Data Protection Exam', moduleType: 'ASSET_QUIZ', description: null },
  versionNumber: 1,
  estimatedHours: 1,
  status: 'IN_PROGRESS',
  progressPct: 0,
  contentItems: [],
  test: { questionCount: 5, passingScore: 80, timeLimitMinutes: 20, hintsAllowed: false, proctored: true, attemptsUsed: 0, allowedAttempts: 3, lockedReason: null, openAttemptId: null, ...test },
  attempts: [],
  flashcards: null,
  steps: null,
  ...over,
});

const attempt = (over: object = {}) => ({
  id: T,
  attemptNumber: 1,
  status: 'IN_PROGRESS',
  proctored: true,
  startedAt: '2026-12-17T09:00:00.000Z',
  submittedAt: null,
  autoSubmitted: false,
  score: null,
  passed: null,
  givenBack: false,
  deadlineAt: null,
  serverNow: new Date().toISOString(),
  questions: [{ key: Q1, type: 'MCQ_SINGLE', prompt: 'Where may customer data be stored?', points: 1, options: [{ id: 'a', text: 'Approved systems' }, { id: 'b', text: 'A personal drive' }] }],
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
        <nav aria-label="Menu">
          <Link to="/home">Home</Link>
        </nav>
        <Routes>
          <Route path="/my-learning/*" element={<MyLearningRoutes />} />
          <Route path="/home" element={<h1>Home page</h1>} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

const callsTo = (fetchMock: ReturnType<typeof renderAt>, method: string, suffix: string) => fetchMock.mock.calls.filter(([u, i]) => (i?.method ?? 'GET') === method && String(u).endsWith(suffix));
const bodies = (fetchMock: ReturnType<typeof renderAt>, method: string, suffix: string) => callsTo(fetchMock, method, suffix).map(([, i]) => JSON.parse(String(i!.body)));

describe('proctoring rules in the page', () => {
  it('blocks the listed shortcuts and lets copy, cut and paste reach their own handlers', () => {
    const k = (key: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey', boolean>> = {}) =>
      blockedShortcut({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
    expect(k('F12')).toBe('F12');
    expect(k('p', { ctrlKey: true })).toBe('Ctrl+P');
    expect(k('s', { metaKey: true })).toBe('Cmd+S');
    expect(k('a', { ctrlKey: true })).toBe('Ctrl+A');
    expect(k('u', { ctrlKey: true })).toBe('Ctrl+U');
    expect(k('I', { ctrlKey: true, shiftKey: true })).toBe('Ctrl+Shift+I');
    expect(k('j', { ctrlKey: true, shiftKey: true })).toBe('Ctrl+Shift+J');
    expect(k('C', { ctrlKey: true, shiftKey: true })).toBe('Ctrl+Shift+C');
    expect(k('i', { metaKey: true, altKey: true })).toBe('Cmd+Alt+I');
    expect(k('c', { ctrlKey: true })).toBeNull();
    expect(k('v', { ctrlKey: true })).toBeNull();
    expect(k('a')).toBeNull();
    expect(k('Tab')).toBeNull();
  });

  it('tells phones and tablets from desktops', () => {
    const win = (coarse: boolean, short = 900) =>
      ({ matchMedia: (q: string) => ({ matches: q.includes('coarse') ? coarse : !coarse }), screen: { width: short * 1.6, height: short } }) as unknown as Window;
    const desktop = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36';
    expect(isMobileDevice({ userAgent: desktop }, win(false))).toBe(false);
    expect(isMobileDevice({ userAgent: desktop, userAgentData: { mobile: true } }, win(false))).toBe(true);
    expect(isMobileDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, win(false))).toBe(true);
    expect(isMobileDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 }, win(false))).toBe(true);
    expect(isMobileDevice({ userAgent: desktop }, win(true))).toBe(true);
    expect(isMobileDevice({ userAgent: desktop }, win(false, 400))).toBe(true);
  });

  it('sends events in batches of 50, keeps a batch that failed and drops one the server refuses', async () => {
    const sent: number[] = [];
    let fail: 'network' | 'invalid' | null = 'network';
    const q = new EventQueue(async (events) => {
      if (fail === 'network') throw new TypeError('offline');
      if (fail === 'invalid') {
        fail = null;
        throw new ApiError(422, 'VALIDATION_FAILED', 'Bad event');
      }
      sent.push(events.length);
    });
    for (let i = 0; i < 120; i++) q.push({ type: 'COPY_DETECTED', at: new Date().toISOString(), kind: 'COPY' });
    await q.flush();
    expect(q.size).toBe(120);
    fail = 'invalid';
    await q.flush();
    expect(sent).toEqual([50, 20]);
    expect(q.size).toBe(0);
  });

  it('keeps the session id after a reload, and gives a second live tab a new one', async () => {
    const attemptId = crypto.randomUUID();
    const first = await sessionIdFor(attemptId);
    expect(localStorage.getItem(`sf-exam-session:${attemptId}`)).toBe(first);

    // Another attempt whose id is only stored (as after a reload): nobody answers, so it is reused.
    const other = crypto.randomUUID();
    localStorage.setItem(`sf-exam-session:${other}`, 'b6a0e1a4-1d1b-4f7e-9d7e-1e2b3c4d5e6f');
    expect(await sessionIdFor(other)).toBe('b6a0e1a4-1d1b-4f7e-9d7e-1e2b3c4d5e6f');

    // A third whose stored id a live tab answers for: this tab gets its own id.
    const third = crypto.randomUUID();
    localStorage.setItem(`sf-exam-session:${third}`, 'c6a0e1a4-1d1b-4f7e-9d7e-1e2b3c4d5e6f');
    const stop = answerSessionQuestions(third, 'c6a0e1a4-1d1b-4f7e-9d7e-1e2b3c4d5e6f');
    const mine = await sessionIdFor(third);
    stop();
    expect(mine).not.toBe('c6a0e1a4-1d1b-4f7e-9d7e-1e2b3c4d5e6f');
    expect(localStorage.getItem(`sf-exam-session:${third}`)).toBe('c6a0e1a4-1d1b-4f7e-9d7e-1e2b3c4d5e6f');
  });
});

describe('proctored exam screens', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('course page sends a proctored exam to the check screen', async () => {
    const user = userEvent.setup();
    renderAt(`/my-learning/${E}`, () => json(enrollment()));
    expect(await screen.findByRole('heading', { name: 'Proctored exam' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start the exam' }));
    expect(await screen.findByRole('heading', { name: 'Before you start: Data Protection Exam' })).toBeInTheDocument();
  });

  it('check screen: rules, facts, checks, agreement, then start with a session id', async () => {
    const user = userEvent.setup();
    const fetchMock = renderAt(`/my-learning/${E}/check`, (url) => {
      if (url.endsWith('/attempts')) return json(attempt(), 201);
      if (url.endsWith(`/my/attempts/${T}`)) return json(attempt());
      if (url.endsWith('/heartbeat')) return json({ lockSeconds: 45, serverNow: new Date().toISOString() });
      return json(enrollment());
    });
    expect(await screen.findByText('The exam can be open in one tab only. A second tab or window is blocked and recorded.')).toBeInTheDocument();
    expect(screen.getByText('80%')).toBeInTheDocument();
    expect(screen.getByText('20 minutes')).toBeInTheDocument();
    expect(screen.getByText('3 of 3')).toBeInTheDocument();
    expect(screen.getByText('Desktop or laptop computer')).toBeInTheDocument();
    const start = screen.getByRole('button', { name: 'Start the exam' });
    expect(start).toBeDisabled();
    await user.click(screen.getByLabelText('I understand and agree to the assessment rules'));
    await user.click(start);
    expect(await screen.findByRole('form', { name: 'Proctored exam' })).toBeInTheDocument();
    const [body] = bodies(fetchMock, 'POST', '/attempts');
    expect(body.mobile).toBe(false);
    expect(body.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    // The runner keeps the same id for the heartbeat.
    await waitFor(() => expect(bodies(fetchMock, 'POST', '/heartbeat')[0]).toEqual({ sessionId: body.sessionId, visible: true }));
    expect(localStorage.getItem(`sf-exam-session:${T}`)).toBe(body.sessionId);
  });

  it('check screen shows why the exam cannot start', async () => {
    renderAt(`/my-learning/${E}/check`, () => json(enrollment({ lockedReason: 'Your last attempt is under review. You can try again once your manager has decided.' })));
    expect(await screen.findByText('Your last attempt is under review. You can try again once your manager has decided.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start the exam' })).not.toBeInTheDocument();
  });

  it('runner: blocks and records copy, paste and shortcuts, sends the session header, flushes events before submit', async () => {
    const user = userEvent.setup();
    rememberSessionId(T, '11111111-2222-4333-8444-555555555555');
    const fetchMock = renderAt(`/my-learning/${E}/attempts/${T}`, (url) => {
      if (url.endsWith('/heartbeat')) return json({ lockSeconds: 45, serverNow: new Date().toISOString() });
      if (url.endsWith('/events')) return new Response(null, { status: 204 });
      if (url.includes('/answers/')) return json({ savedAt: new Date().toISOString() });
      if (url.endsWith('/submit')) return json(attempt({ status: 'NEEDS_REVIEW', submittedAt: new Date().toISOString() }));
      return json(attempt());
    });
    expect(await screen.findByRole('form', { name: 'Proctored exam' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Back to the course/ })).not.toBeInTheDocument();

    const copy = new Event('copy', { bubbles: true, cancelable: true });
    act(() => void document.body.dispatchEvent(copy));
    expect(copy.defaultPrevented).toBe(true);
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'x'.repeat(42) } });
    act(() => void screen.getByLabelText('Approved systems').dispatchEvent(paste));
    expect(paste.defaultPrevented).toBe(true);
    fireEvent.keyDown(document.body, { key: 'p', ctrlKey: true });
    fireEvent.contextMenu(document.body);
    expect(await screen.findByText('The right-click menu is turned off during this exam. This has been recorded.')).toBeInTheDocument();

    await user.click(screen.getByLabelText('Approved systems'));
    await waitFor(() => expect(callsTo(fetchMock, 'PUT', `/answers/${Q1}`)).toHaveLength(1));
    const [, init] = callsTo(fetchMock, 'PUT', `/answers/${Q1}`)[0]!;
    expect((init!.headers as Record<string, string>)['X-Exam-Session']).toBe('11111111-2222-4333-8444-555555555555');
    await user.click(screen.getByLabelText('A personal drive'));

    await user.click(screen.getAllByRole('button', { name: 'Review and submit' })[0]!);
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    expect(await screen.findByRole('heading', { name: 'Under review' })).toBeInTheDocument();
    expect(screen.getByText('Your manager will review this attempt. You will see your result once they have decided.')).toBeInTheDocument();

    const events = bodies(fetchMock, 'POST', '/events').flatMap((b) => b.events);
    expect(events.map((e: { type: string }) => e.type)).toEqual(['COPY_DETECTED', 'PASTE_DETECTED', 'BLOCKED_ACTION', 'BLOCKED_ACTION', 'ANSWER_CHANGED']);
    expect(events[1]).toMatchObject({ chars: 42, questionKey: Q1 });
    expect(events[2]).toMatchObject({ action: 'SHORTCUT', key: 'Ctrl+P' });
    // Events went first, then the submit with the session header.
    const order = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.endsWith('/events') || u.endsWith('/submit'));
    expect(order[order.length - 1]).toMatch(/\/submit$/);
    const [, submitInit] = callsTo(fetchMock, 'POST', '/submit')[0]!;
    expect((submitInit!.headers as Record<string, string>)['X-Exam-Session']).toBe('11111111-2222-4333-8444-555555555555');
    expect(localStorage.getItem(`sf-exam-session:${T}`)).toBeNull();
  });

  it('runner: a menu link asks in the app dialog before leaving the exam (TD-52)', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    rememberSessionId(T, '11111111-2222-4333-8444-555555555555');
    renderAt(`/my-learning/${E}/attempts/${T}`, (url) => {
      if (url.endsWith('/heartbeat')) return json({ lockSeconds: 45, serverNow: new Date().toISOString() });
      if (url.endsWith('/events')) return new Response(null, { status: 204 });
      return json(attempt());
    });
    expect(await screen.findByRole('form', { name: 'Proctored exam' })).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Home' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave the exam?' });
    expect(dialog).toHaveTextContent('Leaving the exam page is recorded.');
    expect(screen.getByRole('form', { name: 'Proctored exam' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Proctored exam' })).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Home' }));
    await user.click(await screen.findByRole('button', { name: 'Leave the exam' }));
    expect(await screen.findByRole('heading', { name: 'Home page' })).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('runner: a second tab is blocked when the server says the exam is open elsewhere', async () => {
    renderAt(`/my-learning/${E}/attempts/${T}`, (url) => {
      if (url.endsWith('/heartbeat')) return apiError(409, 'DUPLICATE_SESSION', 'This exam is open in another tab or window.');
      if (url.endsWith('/events')) return new Response(null, { status: 204 });
      return json(attempt());
    });
    expect(await screen.findByRole('heading', { name: 'This exam is open in another tab' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('This has been recorded.');
    expect(screen.queryByRole('form', { name: 'Proctored exam' })).not.toBeInTheDocument();
  });

  it('shows a voided attempt that was given back, and statuses in the attempt list without scores', async () => {
    renderAt(`/my-learning/${E}`, () =>
      json(
        enrollment(
          { attemptsUsed: 0 },
          {
            attempts: [
              { id: 'a1', attemptNumber: 1, status: 'VOIDED', startedAt: '2026-12-15T09:00:00.000Z', submittedAt: '2026-12-15T09:20:00.000Z', autoSubmitted: false, score: null, passed: null, givenBack: true },
              { id: 'a2', attemptNumber: 2, status: 'NEEDS_REVIEW', startedAt: '2026-12-16T09:00:00.000Z', submittedAt: '2026-12-16T09:20:00.000Z', autoSubmitted: false, score: null, passed: null, givenBack: false },
            ],
          },
        ),
      ),
    );
    const list = await screen.findByRole('list', { name: 'Your attempts' });
    expect(list).toHaveTextContent('Voided, given back');
    expect(list).toHaveTextContent('Under review');
    expect(list).not.toHaveTextContent('%');
  });
});
