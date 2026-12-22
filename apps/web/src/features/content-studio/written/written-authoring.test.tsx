import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { CourseEditorPage } from '../courses/CourseEditorPage';
import { QuestionBankPage } from '../questions/QuestionBankPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const STARTER = '01900000-0000-7000-8000-0000000000cc';

type Handler = (url: string, init?: RequestInit) => Response;

function renderWith(ui: React.ReactNode, handler: Handler, path = '/') {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/content/courses/:courseId" element={ui} />
          <Route path="/" element={ui} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

const bodyOf = (fetchMock: ReturnType<typeof renderWith>, method: string, suffix: string) => {
  const call = fetchMock.mock.calls.find(([u, i]) => i?.method === method && String(u).endsWith(suffix));
  return call ? JSON.parse(String(call[1]!.body)) : undefined;
};

const homeworkCourse = (homework: object) => ({
  id: 'c1',
  title: 'Data Handling Reflection',
  category: null,
  description: null,
  skillTags: [],
  draft: {
    moduleType: 'HOMEWORK_HELPER',
    config: { contentItems: [], test: null, flashcards: null, guided: null, homework },
    estimatedHours: 1,
    passingScore: 70,
    maxAttempts: 3,
    timeLimitMinutes: null,
    isProctored: false,
    updatedAt: '2026-12-18T10:00:00.000Z',
    updatedBy: { id: 'u1', fullName: 'HELENA BROOKS' },
  },
  assets: [],
  currentVersion: null,
  hasUnpublishedChanges: true,
  activeAssignments: 0,
});

describe('authoring written work', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('adds a written answer question with a rubric; the points are the rubric total', async () => {
    const user = userEvent.setup();
    const fetchMock = renderWith(<QuestionBankPage />, (_url, init) => (init?.method === 'POST' ? json({}, 201) : json([])));
    await user.click(await screen.findByRole('button', { name: /New question/ }));
    await user.selectOptions(within(screen.getByRole('dialog')).getByLabelText('Type'), 'WRITTEN');
    expect(screen.queryByRole('group', { name: /Options/ })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Question'), 'How do you open a discovery call?');
    await user.type(screen.getByLabelText(/Model answer/), 'Agree the purpose and time, then ask open questions.');
    await user.selectOptions(screen.getByLabelText('Answer box'), 'SHORT');
    await user.clear(screen.getByLabelText('Minimum words'));
    await user.type(screen.getByLabelText('Minimum words'), '40');
    await user.type(screen.getByLabelText('Item 1'), 'Sets the agenda');
    await user.type(screen.getByLabelText(/Keywords/), 'agenda, purpose');
    await user.click(screen.getByRole('button', { name: /Add rubric item/ }));
    await user.type(screen.getByLabelText('Item 2'), 'Asks open questions');
    await user.clear(screen.getAllByLabelText('Points')[1]!);
    await user.type(screen.getAllByLabelText('Points')[1]!, '3');
    expect(screen.getByText(/8 points in total/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save question' }));
    await waitFor(() => expect(bodyOf(fetchMock, 'POST', '/questions')).toBeDefined());
    expect(bodyOf(fetchMock, 'POST', '/questions')).toMatchObject({
      type: 'WRITTEN',
      options: [],
      points: 8,
      written: {
        modelAnswer: 'Agree the purpose and time, then ask open questions.',
        answerSize: 'SHORT',
        minWords: 40,
        items: [
          { key: 'i1', label: 'Sets the agenda', maxPoints: 5, keywords: ['agenda', 'purpose'] },
          { key: 'i2', label: 'Asks open questions', maxPoints: 3, keywords: [] },
        ],
      },
    });
  });

  it('refuses a rubric item without a name', async () => {
    const user = userEvent.setup();
    const fetchMock = renderWith(<QuestionBankPage />, () => json([]));
    await user.click(await screen.findByRole('button', { name: /New question/ }));
    await user.selectOptions(within(screen.getByRole('dialog')).getByLabelText('Type'), 'WRITTEN');
    await user.type(screen.getByLabelText('Question'), 'Explain the policy.');
    await user.click(screen.getByRole('button', { name: 'Save question' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Give every rubric item a name.');
    expect(bodyOf(fetchMock, 'POST', '/questions')).toBeUndefined();
  });

  it('edits a Homework: instructions, a starter file and the rubric; no time limit or proctoring', async () => {
    const user = userEvent.setup();
    const detail = homeworkCourse({ instructions: '', starterAssetIds: [], written: { modelAnswer: null, answerSize: 'LONG', minWords: 0, items: [] } });
    const fetchMock = renderWith(
      <CourseEditorPage />,
      (url) => (url.includes('/assets') ? json([{ id: STARTER, name: 'template.docx', kind: 'DOCX' }]) : json(detail)),
      '/content/courses/c1',
    );
    await screen.findByRole('heading', { name: 'Data Handling Reflection' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Details', 'Homework', 'Settings', 'Versions']);
    await user.click(screen.getByRole('tab', { name: 'Homework' }));
    await user.type(screen.getByLabelText('Instructions'), 'Describe how you handled one customer record this week.');
    await user.selectOptions(await screen.findByLabelText('Add a file from the library'), STARTER);
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('list', { name: 'Starter files' })).toHaveTextContent('template.docx');
    await user.click(screen.getByRole('button', { name: /Add rubric item/ }));
    await user.type(screen.getByLabelText('Item 1'), 'Names the system used');

    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.queryByLabelText('Time limit (minutes)')).not.toBeInTheDocument();
    expect(screen.queryByText('Proctored')).not.toBeInTheDocument();
    expect(screen.getByText('The share of the rubric points an attempt needs to pass, once graded.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(bodyOf(fetchMock, 'PUT', '/draft')).toBeDefined());
    expect(bodyOf(fetchMock, 'PUT', '/draft').config.homework).toEqual({
      instructions: 'Describe how you handled one customer record this week.',
      starterAssetIds: [STARTER],
      written: { modelAnswer: null, answerSize: 'LONG', minWords: 0, items: [{ key: 'i1', label: 'Names the system used', maxPoints: 5, keywords: [] }] },
    });
  });
});
