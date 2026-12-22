import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { MyLearningRoutes } from './MyLearningRoutes';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const E = '01900000-0000-7000-8000-0000000000e1';
const ATTEMPT = '01900000-0000-7000-8000-0000000000a1';
const SESSION = '01900000-0000-4000-8000-0000000000b1';

const scormInfo = (over: object = {}) => ({
  version: '2004',
  title: 'Git Fundamentals',
  passingScore: 70,
  attemptsUsed: 0,
  allowedAttempts: 3,
  openAttemptId: null,
  action: 'start',
  lockedReason: null,
  underReview: false,
  last: null,
  ...over,
});

const enrollment = (scorm: object) => ({
  id: E,
  course: { id: 'c1', title: 'Git Fundamentals', moduleType: 'SCORM_2004', description: null },
  versionNumber: 1,
  estimatedHours: 3,
  status: 'IN_PROGRESS',
  progressPct: 0,
  contentItems: [],
  test: null,
  attempts: [],
  flashcards: null,
  steps: null,
  scorm,
});

const launch = (mode = 'normal') => ({
  mode,
  attemptId: mode === 'browse' ? null : ATTEMPT,
  sessionId: SESSION,
  launchUrl: '/api/v1/scorm/play/token123/index.html',
  expiresAt: '2026-12-16T14:00:00.000Z',
});

type Handler = (url: string, init?: RequestInit) => Response;

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/my-learning/${E}`]}>
        <Routes>
          <Route path="/my-learning/*" element={<MyLearningRoutes />} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>
  );
}

function renderPlayer(handler: Handler) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  const view = render(<Harness />);
  return { fetchMock, view };
}

const commits = (fetchMock: ReturnType<typeof renderPlayer>['fetchMock']) =>
  fetchMock.mock.calls
    .filter(([u, i]) => i?.method === 'POST' && String(u).endsWith(`/my/scorm-attempts/${ATTEMPT}/commit`))
    .map(([, i]) => ({ body: JSON.parse(String(i!.body)), keepalive: (i as RequestInit).keepalive === true }));

/** What the package frame's API object posts to the player page. */
function post(frame: HTMLIFrameElement, data: object, opts: { origin?: string; source?: Window | null } = {}) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { sf: 'scorm', sessionId: SESSION, values: {}, ...data },
        origin: opts.origin ?? 'null',
        source: opts.source === undefined ? frame.contentWindow : opts.source,
      }),
    );
  });
}

const commitResult = (over: object = {}) => ({
  saved: true,
  completion: 'incomplete',
  success: 'unknown',
  scorePct: null,
  status: 'IN_PROGRESS',
  progressPct: 40,
  completed: false,
  attemptClosed: false,
  held: false,
  dropped: 0,
  ...over,
});

describe('SCORM player', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('starts the package in a sandboxed frame and saves what it reports', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderPlayer((url) => {
      if (url.endsWith('/scorm/launch')) return json(launch());
      if (url.endsWith('/commit')) return json(commitResult({ completed: true, attemptClosed: true, status: 'PASSED', scorePct: 80 }));
      return json(enrollment(scormInfo()));
    });
    expect(await screen.findByText('0 of 3 attempts used')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Start/ }));

    const frame = (await screen.findByTitle('Git Fundamentals')) as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(frame.getAttribute('src')).toBe('/api/v1/scorm/play/token123/index.html');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');

    // Ignored: wrong origin, another window, another session, the start message.
    post(frame, { kind: 'commit', values: { 'cmi.location': 'x' } }, { origin: 'https://evil.example' });
    post(frame, { kind: 'commit', values: { 'cmi.location': 'x' } }, { source: window });
    post(frame, { kind: 'commit', sessionId: 'other' });
    post(frame, { kind: 'initialize' });
    expect(commits(fetchMock)).toHaveLength(0);

    post(frame, { kind: 'commit', values: { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed' } });
    await waitFor(() => expect(commits(fetchMock)).toHaveLength(1));
    expect(commits(fetchMock)[0]!.body).toEqual({
      sessionId: SESSION,
      kind: 'commit',
      values: { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed' },
    });
    expect(await screen.findByText('Course complete. Well done!')).toBeInTheDocument();
  });

  it('tells the learner a pass under the company minimum time is being checked (ADR-029)', async () => {
    const user = userEvent.setup();
    let held = false;
    const { fetchMock } = renderPlayer((url) => {
      if (url.endsWith('/scorm/launch')) return json(launch());
      if (url.endsWith('/commit')) {
        held = true;
        return json(commitResult({ completion: 'completed', success: 'passed', attemptClosed: true, held: true, progressPct: 99 }));
      }
      return json(
        enrollment(
          held
            ? scormInfo({
                action: null,
                attemptsUsed: 1,
                underReview: true,
                lockedReason: 'Your result is being checked. You finished faster than usual, so your manager will confirm it.',
                last: { completion: 'completed', success: 'passed', scorePct: 100, totalSeconds: 120 },
              })
            : scormInfo(),
        ),
      );
    });
    await user.click(await screen.findByRole('button', { name: /Start/ }));
    const frame = (await screen.findByTitle('Git Fundamentals')) as HTMLIFrameElement;
    post(frame, { kind: 'commit', values: { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed' } });
    // The package's own finish message arrives while the held reply is on its way: it must not replace it.
    post(frame, { kind: 'terminate', values: { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed' } });
    expect(await screen.findByText(/Your result is being checked. You will see it on this page/)).toBeInTheDocument();
    expect(commits(fetchMock)).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: /Close/ }));
    expect(await screen.findByText('Being checked, 100%')).toBeInTheDocument();
    expect(screen.getByText(/Your result is being checked. You finished faster than usual/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start|Resume|Review/ })).not.toBeInTheDocument();
  });

  it('makes a last save, with keepalive, when the player is closed before the package finishes', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderPlayer((url) => {
      if (url.endsWith('/scorm/launch')) return json(launch());
      if (url.endsWith('/commit')) return json(commitResult());
      return json(enrollment(scormInfo({ action: 'resume', openAttemptId: ATTEMPT, attemptsUsed: 1 })));
    });
    await user.click(await screen.findByRole('button', { name: /Resume/ }));
    const frame = (await screen.findByTitle('Git Fundamentals')) as HTMLIFrameElement;
    post(frame, { kind: 'commit', values: { 'cmi.location': '3' } });
    await waitFor(() => expect(commits(fetchMock)).toHaveLength(1));
    expect(await screen.findByText('Progress saved')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Close/ }));
    await waitFor(() => expect(commits(fetchMock)).toHaveLength(2));
    expect(commits(fetchMock)[1]).toEqual({ body: { sessionId: SESSION, kind: 'unload', values: { 'cmi.location': '3' } }, keepalive: true });
  });

  it('saves nothing in review mode', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderPlayer((url) => {
      if (url.endsWith('/scorm/launch')) return json(launch('review'));
      return json({
        ...enrollment(scormInfo({ action: 'review', attemptsUsed: 1, lockedReason: 'You passed this course.', last: { completion: 'completed', success: 'passed', scorePct: 80, totalSeconds: 125 } })),
        status: 'PASSED',
      });
    });
    expect(await screen.findByText('Passed, 80%')).toBeInTheDocument();
    expect(screen.getByText('2:05')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Review/ }));
    const frame = (await screen.findByTitle('Git Fundamentals')) as HTMLIFrameElement;
    expect(screen.getByText('Review: nothing is saved')).toBeInTheDocument();
    post(frame, { kind: 'commit', values: { 'cmi.location': '1' } });
    await user.click(screen.getByRole('button', { name: /Close/ }));
    expect(commits(fetchMock)).toHaveLength(0);
  });

  it('shows why the course cannot be opened', async () => {
    renderPlayer(() =>
      json(enrollment(scormInfo({ action: null, attemptsUsed: 3, lockedReason: 'No attempts left. Your manager or an admin can allow more attempts.' }))),
    );
    expect(await screen.findByText(/No attempts left/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start|Resume|Review/ })).not.toBeInTheDocument();
  });
});
