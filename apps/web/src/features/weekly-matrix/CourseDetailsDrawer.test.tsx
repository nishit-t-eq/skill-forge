import type { AttemptHistory, LearningRecord, MatrixBlock } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { CourseDetailsDrawer, statusText } from './CourseDetailsDrawer';
import { DayCellBlock } from './DayCellBlock';
import { OpenCourseContext } from './openCourse';

const ENROLLMENT = '11111111-1111-4111-8111-111111111111';

const history: AttemptHistory = {
  enrollmentId: ENROLLMENT,
  employee: { id: 'u1', fullName: 'Ravi Kumar' },
  course: { id: 'c1', title: 'Security Awareness' },
  status: 'FAILED',
  attemptsUsed: 2,
  allowedAttempts: 2,
  entries: [
    {
      kind: 'ATTEMPT',
      at: '2026-12-14T10:00:00.000Z',
      attempt: { id: 'a1', attemptNumber: 1, status: 'FAILED', startedAt: '2026-12-14T09:30:00.000Z', submittedAt: '2026-12-14T10:00:00.000Z', autoSubmitted: false, score: 40, passed: false, givenBack: false, resultNote: null },
    },
    {
      kind: 'LIMIT_CHANGE',
      at: '2026-12-14T11:00:00.000Z',
      limitChange: { oldLimit: 3, newLimit: 2, attemptsUsed: 1, reason: 'Policy for this course', changedBy: 'Helena Brooks' },
    },
    {
      kind: 'ATTEMPT',
      at: '2026-12-15T10:00:00.000Z',
      attempt: { id: 'a2', attemptNumber: 2, status: 'FAILED', startedAt: '2026-12-15T09:30:00.000Z', submittedAt: '2026-12-15T10:00:00.000Z', autoSubmitted: true, score: 55, passed: false, givenBack: false, resultNote: null },
    },
  ],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function Harness({ block }: { block: MatrixBlock }) {
  const [open, setOpen] = useState<string | null>(null);
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <OpenCourseContext.Provider value={setOpen}>
          <DayCellBlock blocks={[block]} />
        </OpenCourseContext.Provider>
        <CourseDetailsDrawer enrollmentId={open} onClose={() => setOpen(null)} />
        <Toaster />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

const learningBlock: MatrixBlock = { kind: 'LEARNING', title: 'Security Awareness', hours: 2, enrollmentId: ENROLLMENT };

describe('CourseDetailsDrawer', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('turns "IN_PROGRESS" into "In progress"', () => {
    expect(statusText('IN_PROGRESS')).toBe('In progress');
  });

  it('opens from a learning block and shows attempts and limit changes', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => json(history)));
    render(<Harness block={learningBlock} />);

    fireEvent.click(screen.getByRole('button', { name: 'Course details: Security Awareness' }));
    expect(await screen.findByText('2 of 2 attempts used')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Attempt 1')).toBeInTheDocument();
    expect(screen.getByText('40% · Not passed')).toBeInTheDocument();
    expect(screen.getByText('55% · Not passed · submitted when time ran out')).toBeInTheDocument();
    expect(screen.getByText('Limit changed from 3 to 2')).toBeInTheDocument();
    expect(screen.getByText(/By Helena Brooks, with 1 attempt used/)).toBeInTheDocument();
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain(`/enrollments/${ENROLLMENT}/attempts`);
  });

  it('checks the form, then saves a new limit with a reason', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    const raised: AttemptHistory = { ...history, status: 'IN_PROGRESS', allowedAttempts: 3 };
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => (init?.method === 'PUT' ? json(raised) : json(history)));
    vi.stubGlobal('fetch', fetchMock);
    render(<Harness block={learningBlock} />);
    fireEvent.click(screen.getByRole('button', { name: 'Course details: Security Awareness' }));

    const count = await screen.findByLabelText('Allowed attempts');
    fireEvent.change(count, { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }));
    expect(await screen.findByText('Give a reason of at least 5 characters.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Retake after the workshop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }));
    expect(await screen.findByText('The limit cannot be below the 2 attempts already used.')).toBeInTheDocument();

    fireEvent.change(count, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }));
    // The shared confirmation dialog shows the impact before anything is saved.
    const dialog = await screen.findByRole('alertdialog', { name: 'Change the attempt limit?' });
    expect(within(dialog).getByText('Attempts used: 2')).toBeInTheDocument();
    expect(within(dialog).getByText(/Allowed attempts: 2 → 3/)).toBeInTheDocument();
    expect(dialog).toHaveAccessibleDescription(/can start new attempts at once/);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change limit' }));
    expect(await screen.findByText('2 of 3 attempts used')).toBeInTheDocument();
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(String(put?.[0])).toContain(`/enrollments/${ENROLLMENT}/attempt-limit`);
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ allowedAttempts: 3, reason: 'Retake after the workshop' });
    expect((await screen.findAllByText('Attempt limit saved.')).length).toBeGreaterThan(0);
  });

  it('shows the server message when the change is refused', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_input, init) =>
        init?.method === 'PUT' ? json({ error: { code: 'LIMIT_UNCHANGED', message: 'The attempt limit is already 2.' } }, 409) : json(history),
      ),
    );
    render(<Harness block={learningBlock} />);
    fireEvent.click(screen.getByRole('button', { name: 'Course details: Security Awareness' }));
    await screen.findByLabelText('Reason');
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Keep it the same' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Change limit' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The attempt limit is already 2.'));
  });

  it('hides the limit form without the permission, and project blocks are not buttons', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER', { permissions: ['assignment:read'] }));
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => json(history)));
    const { unmount } = render(<Harness block={learningBlock} />);
    fireEvent.click(screen.getByRole('button', { name: 'Course details: Security Awareness' }));
    await screen.findByText('2 of 2 attempts used');
    expect(screen.queryByRole('form', { name: 'Change attempt limit' })).not.toBeInTheDocument();
    unmount();

    render(<Harness block={{ kind: 'PROJECT', title: 'Client portal', hours: 4 }} />);
    expect(screen.getByText('Client portal').closest('li')?.querySelector('button')).toBeNull();
  });

  it('shows flashcard progress, or each guided step with its tries and reflection, instead of attempts', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    const guided: LearningRecord = {
      enrollmentId: ENROLLMENT,
      moduleType: 'GUIDED_LEARNING',
      flashcards: null,
      guided: {
        steps: [
          { key: 'step-read', type: 'READING', title: 'Basics', status: 'DONE', completedAt: '2026-12-15T09:00:00.000Z', tries: [], reflection: null },
          {
            key: 'step-check',
            type: 'CHECKPOINT',
            title: 'Check',
            status: 'DONE',
            completedAt: '2026-12-15T10:00:00.000Z',
            tries: [
              { score: 33.33, passed: false, at: '2026-12-15T09:30:00.000Z' },
              { score: 100, passed: true, at: '2026-12-15T10:00:00.000Z' },
            ],
            reflection: null,
          },
          { key: 'step-think', type: 'REFLECTION', title: 'Reflect', status: 'OPEN', completedAt: null, tries: [], reflection: null },
        ],
      },
      certificate: null,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) =>
        String(input).endsWith('/learning-record') ? json(guided) : json({ ...history, course: { id: 'c2', title: 'Product Pitch Mastery' }, status: 'IN_PROGRESS', entries: [] }),
      ),
    );
    render(<Harness block={{ ...learningBlock, title: 'Product Pitch Mastery' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Course details: Product Pitch Mastery' }));
    expect(await screen.findByText('1. Basics')).toBeInTheDocument();
    expect(screen.getByText(/Checkpoint questions · Done/)).toBeInTheDocument();
    expect(screen.getByText(/Try 1: 33.33% · Not passed/)).toBeInTheDocument();
    expect(screen.getByText(/Try 2: 100% · Passed/)).toBeInTheDocument();
    expect(screen.getByText(/Reflection · Current step/)).toBeInTheDocument();
    expect(screen.queryByText(/attempts used/)).not.toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Change attempt limit' })).not.toBeInTheDocument();
  });

  it('shows deck progress for a Flashcards course', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    const deck: LearningRecord = {
      enrollmentId: ENROLLMENT,
      moduleType: 'FLASHCARDS',
      flashcards: { total: 20, learned: 12, needed: 16, sessions: 3, totalAnswers: 41, lastActivityAt: '2026-12-16T09:00:00.000Z' },
      guided: null,
      certificate: null,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => (String(input).endsWith('/learning-record') ? json(deck) : json({ ...history, status: 'IN_PROGRESS', entries: [] }))),
    );
    render(<Harness block={learningBlock} />);
    fireEvent.click(screen.getByRole('button', { name: 'Course details: Security Awareness' }));
    expect(await screen.findByText('12 of 20 (16 needed)')).toBeInTheDocument();
    expect(screen.getByText('41')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  it('shows the certificate of a passed course with Download and the verification page', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    const record: LearningRecord = {
      enrollmentId: ENROLLMENT,
      moduleType: 'ASSET_QUIZ',
      flashcards: null,
      guided: null,
      certificate: {
        id: 'cert-1',
        credentialUuid: '6f1c1f5e-1c55-4a3e-9d55-0d1f3b1f2a11',
        recipient: { id: 'u1', fullName: 'Ravi Kumar' },
        course: { id: 'c1', title: 'Security Awareness' },
        versionNumber: 2,
        issuedAt: '2026-12-16T10:00:00.000Z',
        expiresAt: '2027-12-16T10:00:00.000Z',
        status: 'VALID',
        revokedAt: null,
        revokeReason: null,
        verifyPath: '/verify/6f1c1f5e-1c55-4a3e-9d55-0d1f3b1f2a11',
        completedByHand: false,
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => (String(input).endsWith('/learning-record') ? json(record) : json({ ...history, status: 'PASSED', entries: [] }))),
    );
    render(<Harness block={learningBlock} />);
    fireEvent.click(screen.getByRole('button', { name: 'Course details: Security Awareness' }));
    const section = await screen.findByRole('region', { name: 'Certificate' });
    expect(section).toHaveTextContent('Valid');
    expect(section).toHaveTextContent('Issued on Dec 16, 2026 · Valid until Dec 16, 2027');
    expect(screen.getByRole('button', { name: /Download PDF/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Verification page/ })).toHaveAttribute('href', '/verify/6f1c1f5e-1c55-4a3e-9d55-0d1f3b1f2a11');
  });
});
