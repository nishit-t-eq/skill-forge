import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { MyLearningRoutes } from './MyLearningRoutes';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const E = '01900000-0000-7000-8000-0000000000e1';
const T = '01900000-0000-7000-8000-0000000000a1';
const Q1 = '01900000-0000-7000-8000-000000000001';
const FILE = '01900000-0000-7000-8000-0000000000f1';

/** Hand-in files go up with XMLHttpRequest (for progress): a stand-in the test drives. */
class FakeXhr {
  static sent: FakeXhr[] = [];
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  status = 0;
  responseText = '';
  withCredentials = false;
  url = '';
  body: FormData | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  send(body: FormData) {
    this.body = body;
    FakeXhr.sent.push(this);
  }
  abort() {
    this.onabort?.();
  }
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total });
  }
  respond(status: number, body: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

const attempt = (over: object = {}) => ({
  id: T,
  attemptNumber: 1,
  status: 'IN_PROGRESS',
  startedAt: '2026-12-17T09:00:00.000Z',
  submittedAt: null,
  autoSubmitted: false,
  score: null,
  passed: null,
  givenBack: false,
  resultNote: null,
  proctored: false,
  deadlineAt: null,
  serverNow: new Date().toISOString(),
  questions: [{ key: Q1, type: 'WRITTEN', prompt: 'How do you open a discovery call?', points: 8, options: [], answerSize: 'SHORT', minWords: 5 }],
  answers: {},
  result: null,
  review: null,
  attemptsUsed: 1,
  allowedAttempts: 3,
  files: [],
  grading: null,
  ...over,
});

const homeworkAttempt = (over: object = {}) =>
  attempt({ questions: [{ key: 'homework', type: 'WRITTEN', prompt: 'Homework', points: 10, options: [], answerSize: 'LONG', minWords: 0 }], ...over });

const enrollment = {
  id: E,
  course: { id: 'c1', title: 'Data Handling Reflection', moduleType: 'HOMEWORK_HELPER', description: null },
  versionNumber: 1,
  estimatedHours: 1,
  status: 'IN_PROGRESS',
  progressPct: 0,
  contentItems: [],
  test: { questionCount: 1, passingScore: 70, timeLimitMinutes: null, hintsAllowed: false, proctored: false, attemptsUsed: 0, allowedAttempts: 3, lockedReason: null, openAttemptId: null },
  attempts: [],
  homework: {
    instructions: 'Describe how you handled one customer record this week.',
    starterFiles: [{ assetId: '01900000-0000-7000-8000-0000000000cc', name: 'template.docx', kind: 'DOCX' }],
    rubric: [{ label: 'Names the system used', maxPoints: 5 }],
    minWords: 0,
  },
};

function renderAt(path: string, handler: (url: string, init?: RequestInit) => Response) {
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
  fetchMock.mock.calls.filter(([u, i]) => (i?.method ?? 'GET') === method && String(u).endsWith(suffix));

describe('written work for the learner', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('saves a written answer as it is typed and hands it in for grading', async () => {
    const user = userEvent.setup();
    const fetchMock = renderAt(`/my-learning/${E}/attempts/${T}`, (url, init) => {
      if (init?.method === 'PUT') return json({ savedAt: new Date().toISOString() });
      if (url.endsWith('/submit')) return json(attempt({ status: 'GRADING', submittedAt: new Date().toISOString(), answers: { [Q1]: 'x' } }));
      return json(attempt());
    });
    const box = await screen.findByLabelText('Your answer to question 1');
    await user.type(box, 'Agree the purpose first');
    expect(screen.getByText(/4 words · at least 5 expected/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument(), { timeout: 3000 });
    const saves = calls(fetchMock, 'PUT', `/answers/${Q1}`);
    expect(JSON.parse(String(saves.at(-1)![1]!.body))).toEqual({ text: 'Agree the purpose first' });

    await user.click(screen.getAllByRole('button', { name: 'Review and submit' })[0]!);
    expect(screen.getByText('Every question has an answer.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    expect(await screen.findByRole('heading', { name: 'Handed in' })).toBeInTheDocument();
    expect(screen.getByText(/waiting to be graded/)).toBeInTheDocument();
  });

  it('shows the points per rubric item and the feedback once graded', async () => {
    renderAt(`/my-learning/${E}/attempts/${T}`, () =>
      json(
        attempt({
          status: 'PASSED',
          passed: true,
          score: 75,
          submittedAt: '2026-12-17T09:20:00.000Z',
          result: { pointsEarned: 6, pointsPossible: 8 },
          grading: {
            items: [
              { questionKey: Q1, itemKey: 'i1', label: 'Sets the agenda', maxPoints: 5, points: 4 },
              { questionKey: Q1, itemKey: 'i2', label: 'Asks open questions', maxPoints: 3, points: 2 },
            ],
            pointsEarned: 6,
            pointsPossible: 8,
            feedback: 'Good opening. Ask one more open question.',
            resultNote: null,
          },
        }),
      ),
    );
    expect(await screen.findByRole('heading', { name: 'You passed' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: 'Sets the agenda 4 of 5' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: 'Total 6 of 8' })).toBeInTheDocument();
    expect(screen.getByText('Good opening. Ask one more open question.')).toBeInTheDocument();
  });

  it('hands in Homework with text and a file, and shows a returned hand-in', async () => {
    const user = userEvent.setup();
    const files = [{ id: FILE, name: 'notes.pdf', kind: 'PDF', sizeBytes: 2048, uploadedAt: new Date().toISOString() }];
    FakeXhr.sent = [];
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const fetchMock = renderAt(`/my-learning/${E}/attempts/${T}`, (url, init) => {
      if (url.includes('/enrollments/')) return json(enrollment);
      if (init?.method === 'PUT') return json({ savedAt: new Date().toISOString() });
      if (url.endsWith('/submit')) return json(homeworkAttempt({ status: 'GRADING', files }));
      return json(homeworkAttempt());
    });
    expect(await screen.findByText('Describe how you handled one customer record this week.')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Starter files' })).toHaveTextContent('template.docx');
    expect(screen.getByText('Names the system used')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hand in' })).toBeDisabled();

    await user.type(screen.getByLabelText('Your answer'), 'I used the CRM only.');
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    // A first try is cancelled part way (TD-WR5): no file, no error.
    await user.upload(input, new File(['%PDF-1.4'], 'draft.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(FakeXhr.sent).toHaveLength(1));
    act(() => FakeXhr.sent[0]!.progress(256, 1024));
    expect(screen.getByRole('progressbar', { name: 'Uploading draft.pdf' })).toHaveAttribute('aria-valuenow', '25');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('progressbar')).not.toBeInTheDocument());
    expect(screen.queryByRole('list', { name: 'Your files' })).not.toBeInTheDocument();

    await user.upload(input, new File(['%PDF-1.4'], 'notes.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(FakeXhr.sent).toHaveLength(2));
    const xhr = FakeXhr.sent[1]!;
    expect(xhr.url).toMatch(new RegExp(`/my/attempts/${T}/files$`));
    expect((xhr.body!.get('file') as File).name).toBe('notes.pdf');
    act(() => xhr.progress(512, 1024));
    const bar = screen.getByRole('progressbar', { name: 'Uploading notes.pdf' });
    expect(bar).toHaveAttribute('aria-valuenow', '50');
    expect(bar).toHaveAttribute('aria-valuetext', '50%');
    expect(screen.getByRole('button', { name: /Adding/ })).toBeDisabled();
    act(() => xhr.respond(201, files[0]));
    expect(await screen.findByRole('list', { name: 'Your files' })).toHaveTextContent('notes.pdf');
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Hand in' }));
    expect(await screen.findByRole('heading', { name: 'Handed in' })).toBeInTheDocument();
    const save = calls(fetchMock, 'PUT', '/answers/homework');
    expect(JSON.parse(String(save.at(-1)![1]!.body))).toEqual({ text: 'I used the CRM only.' });
  });

  it('marks a returned Homework attempt in the course attempt list', async () => {
    renderAt(`/my-learning/${E}`, () =>
      json({
        ...enrollment,
        test: { ...enrollment.test, attemptsUsed: 1 },
        attempts: [
          { id: T, attemptNumber: 1, status: 'FAILED', startedAt: '2026-12-17T09:00:00.000Z', submittedAt: '2026-12-17T09:30:00.000Z', autoSubmitted: false, score: 40, passed: false, givenBack: false, resultNote: 'Returned' },
        ],
      }),
    );
    const list = await screen.findByRole('list', { name: 'Your attempts' });
    expect(within(list).getByText('Returned for changes')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Homework' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again/ })).toBeInTheDocument();
  });
});
