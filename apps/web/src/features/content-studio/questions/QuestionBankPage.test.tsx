import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from '@/components/ui/Toast';
import { QuestionBankPage } from './QuestionBankPage';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const question = (id: string, prompt: string, extra: object = {}) => ({
  id,
  type: 'MCQ_SINGLE',
  prompt,
  options: [
    { id: 'a', text: 'Lock the screen', isCorrect: true },
    { id: 'b', text: 'Leave it open', isCorrect: false },
  ],
  explanation: null,
  hint: null,
  points: 1,
  difficulty: 'EASY',
  tags: ['security'],
  usedBy: [],
  createdBy: { id: 'u1', fullName: 'HELENA BROOKS' },
  createdAt: '2026-12-17T10:00:00.000Z',
  updatedAt: '2026-12-17T10:00:00.000Z',
  ...extra,
});

function renderPage(fetchImpl: (url: string, init?: RequestInit) => Response) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => fetchImpl(url, init));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <QuestionBankPage />
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('QuestionBankPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists questions with their details and the courses that use them', async () => {
    renderPage(() =>
      json([question('q1', 'What do you do when you leave your desk?', { usedBy: [{ courseId: 'c1', title: 'Security Awareness' }] })]),
    );
    const row = (await screen.findByText('What do you do when you leave your desk?')).closest('tr')!;
    expect(within(row).getByText('Single choice')).toBeInTheDocument();
    expect(within(row).getByText('Easy')).toBeInTheDocument();
    expect(within(row).getByText('security')).toBeInTheDocument();
    expect(within(row).getByText('Security Awareness')).toBeInTheDocument();
  });

  it('sends the filters to the server', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPage(() => json([]));
    await screen.findByText('No questions yet');
    await user.selectOptions(screen.getByLabelText('Type'), 'TRUE_FALSE');
    await user.selectOptions(screen.getByLabelText('Difficulty'), 'HARD');
    await screen.findByText('No matching questions');
    const last = String(fetchMock.mock.calls.at(-1)![0]);
    expect(last).toContain('type=TRUE_FALSE');
    expect(last).toContain('difficulty=HARD');
  });

  it('creates a question, with a live preview, and refuses a form without the question text', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPage((url, init) => (init?.method === 'POST' ? json(question('q2', 'x'), 201) : json([])));
    await screen.findByText('No questions yet');
    await user.click(screen.getByRole('button', { name: /New question/ }));
    const dialog = screen.getByRole('dialog');

    await user.type(within(dialog).getByLabelText('Option 1 text'), 'Report it');
    await user.type(within(dialog).getByLabelText('Option 2 text'), 'Ignore it');
    await user.click(within(dialog).getByRole('button', { name: 'Save question' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter the question text.');

    await user.type(within(dialog).getByLabelText('Question'), 'You receive a suspicious email. What now?');
    const preview = within(dialog).getByRole('region', { name: 'Preview' });
    expect(within(preview).getByText('You receive a suspicious email. What now?')).toBeInTheDocument();
    expect(within(preview).getByText('Report it')).toBeInTheDocument();

    await user.clear(within(dialog).getByLabelText('Tags (separate with commas)'));
    await user.type(within(dialog).getByLabelText('Tags (separate with commas)'), 'phishing, security, phishing');
    await user.click(within(dialog).getByRole('button', { name: 'Save question' }));
    await screen.findByText('Question added.');

    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toMatchObject({
      type: 'MCQ_SINGLE',
      prompt: 'You receive a suspicious email. What now?',
      options: [
        { id: 'a', text: 'Report it', isCorrect: true },
        { id: 'b', text: 'Ignore it', isCorrect: false },
      ],
      explanation: null,
      hint: null,
      points: 1,
      tags: ['phishing', 'security'],
    });
  });

  it('switches to true or false with fixed options, and multiple choice allows several correct marks', async () => {
    const user = userEvent.setup();
    renderPage(() => json([]));
    await screen.findByText('No questions yet');
    await user.click(screen.getByRole('button', { name: /New question/ }));
    const dialog = screen.getByRole('dialog');

    await user.selectOptions(within(dialog).getByLabelText('Type'), 'TRUE_FALSE');
    expect(within(dialog).getByLabelText('Option 1 text')).toHaveValue('True');
    expect(within(dialog).getByLabelText('Option 2 text')).toHaveValue('False');
    expect(within(dialog).queryByRole('button', { name: /Add option/ })).not.toBeInTheDocument();

    await user.selectOptions(within(dialog).getByLabelText('Type'), 'MCQ_MULTI');
    await user.click(within(dialog).getByRole('button', { name: /Add option/ }));
    await user.click(within(dialog).getByLabelText('Option 2 is correct'));
    expect(within(dialog).getByLabelText('Option 1 is correct')).toBeChecked();
    expect(within(dialog).getByLabelText('Option 2 is correct')).toBeChecked();
    expect(within(dialog).getByLabelText('Option 3 is correct')).not.toBeChecked();
  });

  it('edits a question with a PUT and warns before deleting one in use', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPage((url, init) => {
      if (init?.method === 'PUT') return json(question('q1', 'Edited'));
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return json([question('q1', 'Lock your screen?', { usedBy: [{ courseId: 'c1', title: 'Security Awareness' }] })]);
    });
    await screen.findByText('Lock your screen?');

    await user.click(screen.getByRole('button', { name: 'Edit question: Lock your screen?' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('Question')).toHaveValue('Lock your screen?');
    await user.click(within(dialog).getByRole('button', { name: 'Save question' }));
    await screen.findByText('Question saved.');
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/questions/q1') && init?.method === 'PUT')).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Delete question: Lock your screen?' }));
    const confirm = screen.getByRole('dialog');
    expect(within(confirm).getByText(/Used by Security Awareness/)).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: 'Delete question' }));
    await screen.findByText('Question deleted.');
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/questions/q1') && init?.method === 'DELETE')).toBe(true);
  });
});
