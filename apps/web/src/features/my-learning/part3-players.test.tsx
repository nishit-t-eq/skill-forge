import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { MyLearningRoutes } from './MyLearningRoutes';

vi.mock('@/features/content-studio/viewer/AssetViewer', () => ({
  AssetViewer: ({ asset }: { asset: { name: string } }) => <p>Viewing {asset.name}</p>,
}));
vi.mock('@/features/content-studio/viewer/MarkdownView', () => ({
  MarkdownView: ({ text }: { text: string }) => <article>{text}</article>,
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const E = '01900000-0000-7000-8000-0000000000e1';
const Q1 = '01900000-0000-7000-8000-000000000001';
const Q2 = '01900000-0000-7000-8000-000000000002';

const base = (moduleType: string, over: object) => ({
  id: E,
  course: { id: 'c1', title: moduleType === 'FLASHCARDS' ? 'Sales Objection Terms' : 'Product Pitch Mastery', moduleType, description: null },
  versionNumber: 1,
  estimatedHours: 2,
  status: 'IN_PROGRESS',
  progressPct: 10,
  contentItems: [],
  test: null,
  attempts: [],
  flashcards: null,
  steps: null,
  ...over,
});

const summary = (learned: number) => ({ total: 3, learned, needed: 3, mastered: learned >= 3, cardsPerSession: 5, masteryPct: 80, lockedReason: null });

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
  render(<Harness />);
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof renderPlayer>, suffix: string) =>
  fetchMock.mock.calls.filter(([u, i]) => i?.method === 'POST' && String(u).endsWith(suffix)).map(([, i]) => (i?.body ? JSON.parse(String(i.body)) : undefined));

describe('flashcard player', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('runs a session with the keyboard, repeats a "Not yet" card once and reports progress', async () => {
    const user = userEvent.setup();
    let learned = 0;
    const cards = [
      { key: 'card-0001', front: 'Price objection', back: 'Ask what they compare it with', hint: 'Think value', imageAssetId: null },
      { key: 'card-0002', front: 'Stall', back: 'A vague delay', hint: null, imageAssetId: null },
    ];
    const fetchMock = renderPlayer((url, init) => {
      if (url.endsWith('/flashcards/session')) return json({ cards, summary: summary(learned) });
      if (url.endsWith('/flashcards/answers')) {
        const body = JSON.parse(String(init!.body));
        if (body.answer === 'KNEW') learned += 1;
        return json({
          card: { cardKey: body.cardKey, box: 2, streak: 1, learned: false },
          summary: summary(learned),
          status: 'IN_PROGRESS',
          progressPct: 20,
          completed: false,
        });
      }
      return json(base('FLASHCARDS', { flashcards: summary(learned) }));
    });

    expect(await screen.findByText('0 of 3 cards learned (3 needed)')).toBeInTheDocument();
    expect(screen.getByText('Start a flashcard session when you are ready.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Continue/ }));

    const card = await screen.findByLabelText(/Card 1 of 2/);
    expect(within(card).getByText('Price objection')).toBeInTheDocument();
    expect(within(card).queryByText('Ask what they compare it with')).not.toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: /Show hint/ }));
    expect(within(card).getByText('Hint: Think value')).toBeInTheDocument();

    // Space flips the card, 2 answers "Not yet".
    card.focus();
    await user.keyboard(' ');
    expect(within(card).getByText('Ask what they compare it with')).toBeInTheDocument();
    await user.keyboard('2');
    const second = await screen.findByLabelText(/Card 2 of 3/);
    expect(within(second).getByText('Stall')).toBeInTheDocument();
    await user.click(within(second).getByRole('button', { name: 'Show answer' }));
    await user.click(within(second).getByRole('button', { name: 'Knew it (1)' }));

    // The "Not yet" card comes back once at the end.
    const again = await screen.findByLabelText(/Card 3 of 3/);
    expect(within(again).getByText('Price objection')).toBeInTheDocument();
    await user.click(within(again).getByRole('button', { name: 'Show answer' }));
    await user.click(within(again).getByRole('button', { name: 'Knew it (1)' }));

    expect(await screen.findByText('Session done')).toBeInTheDocument();
    expect(screen.getByText('Knew it: 2 · Not yet: 1')).toBeInTheDocument();
    expect(posts(fetchMock, '/flashcards/answers')).toEqual([
      { cardKey: 'card-0001', answer: 'NOT_YET' },
      { cardKey: 'card-0002', answer: 'KNEW' },
      { cardKey: 'card-0001', answer: 'KNEW' },
    ]);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByText('2 of 3 cards learned (3 needed)')).toBeInTheDocument();
  });

  it('after the course is passed, offers practice instead of "Continue"', async () => {
    const user = userEvent.setup();
    const cards = [{ key: 'card-0001', front: 'Price objection', back: 'Ask what they compare it with', hint: null, imageAssetId: null }];
    renderPlayer((url) => {
      if (url.endsWith('/flashcards/session')) return json({ cards, summary: summary(3) });
      return json(base('FLASHCARDS', { status: 'PASSED', progressPct: 100, flashcards: summary(3) }));
    });
    expect(await screen.findByText(/Course passed\. All the cards needed are learned\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue|Start session/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Practice again/ }));
    expect(await screen.findByLabelText(/Card 1 of 1/)).toBeInTheDocument();
  });

  it('explains why the deck is locked', async () => {
    renderPlayer(() => json(base('FLASHCARDS', { flashcards: { ...summary(0), lockedReason: 'Finish the main content first: notes.pdf (0% of 100%).' } })));
    expect(await screen.findByText('Finish the main content first: notes.pdf (0% of 100%).')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue|Start session/ })).not.toBeInTheDocument();
  });
});

describe('guided learning player', () => {
  afterEach(() => vi.unstubAllGlobals());

  const steps = (done: string[]) => {
    const keys = ['step-read', 'step-check', 'step-think'];
    let open = false;
    return keys.map((key, i) => {
      const status = done.includes(key) ? 'DONE' : open ? 'LOCKED' : ((open = true), 'OPEN');
      return { key, type: ['READING', 'CHECKPOINT', 'REFLECTION'][i], title: ['Basics', 'Check', 'Reflect'][i], status, completedAt: null };
    });
  };

  it('shows locked steps, finishes a reading, retries a checkpoint and counts reflection characters', async () => {
    const user = userEvent.setup();
    const done: string[] = [];
    let tries = 0;
    const fetchMock = renderPlayer((url) => {
      if (url.endsWith('/steps/step-read/done')) {
        done.push('step-read');
        return json({ stepDone: true, status: 'IN_PROGRESS', progressPct: 33, completed: false });
      }
      if (url.endsWith('/steps/step-read'))
        return json({ key: 'step-read', type: 'READING', title: 'Basics', status: done.includes('step-read') ? 'DONE' : 'OPEN', completedAt: null, bodyMd: 'Open with the problem.', file: null });
      if (url.endsWith('/steps/step-check/checkpoint')) {
        tries += 1;
        const passed = tries > 1;
        if (passed) done.push('step-check');
        return json({ stepDone: passed, status: 'IN_PROGRESS', progressPct: passed ? 66 : 33, completed: false, try: { score: passed ? 100 : 50, passed, wrongKeys: passed ? [] : [Q2], at: '2026-12-18T10:00:00.000Z' } });
      }
      if (url.endsWith('/steps/step-check'))
        return json({
          key: 'step-check',
          type: 'CHECKPOINT',
          title: 'Check',
          status: done.includes('step-check') ? 'DONE' : 'OPEN',
          completedAt: null,
          passPct: 70,
          questions: [
            { key: Q1, type: 'MCQ_SINGLE', prompt: 'What opens a pitch?', points: 1, options: [{ id: 'a', text: 'The problem' }, { id: 'b', text: 'The price' }] },
            { key: Q2, type: 'TRUE_FALSE', prompt: 'End with a next step.', points: 1, options: [{ id: 't', text: 'True' }, { id: 'f', text: 'False' }] },
          ],
          tries,
          bestScore: tries ? 50 : null,
          lastTry: null,
        });
      if (url.endsWith('/steps/step-think/reflection')) return json({ stepDone: true, status: 'PASSED', progressPct: 100, completed: true });
      if (url.endsWith('/steps/step-think'))
        return json({ key: 'step-think', type: 'REFLECTION', title: 'Reflect', status: 'OPEN', completedAt: null, prompt: 'What will you change?', minChars: 20, maxChars: 5000, answer: null });
      return json(base('GUIDED_LEARNING', { steps: steps(done) }));
    });

    expect(await screen.findByText('Open with the problem.')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Course steps' });
    expect(within(list).getByRole('button', { name: /2\. Check/ })).toBeDisabled();
    expect(within(list).getByText('Finish step 1 first')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Done reading' }));
    expect(await screen.findByText(/What opens a pitch\?/)).toBeInTheDocument();
    await user.click(screen.getByLabelText('The problem'));
    await user.click(screen.getByLabelText('False'));
    await user.click(screen.getByRole('button', { name: 'Check answers' }));
    expect(await screen.findByText('Score 50%: not passed yet (70% needed).')).toBeInTheDocument();
    expect(screen.getAllByText('Not right')).toHaveLength(1);
    expect(screen.queryByText(/correct/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByLabelText('The problem')).not.toBeChecked());
    await user.click(screen.getByLabelText('The problem'));
    await user.click(screen.getByLabelText('True'));
    await user.click(screen.getByRole('button', { name: 'Check answers' }));
    expect(await screen.findByText('What will you change?')).toBeInTheDocument();
    expect(posts(fetchMock, '/checkpoint')).toEqual([{ answers: { [Q1]: ['a'], [Q2]: ['f'] } }, { answers: { [Q1]: ['a'], [Q2]: ['t'] } }]);

    const submit = screen.getByRole('button', { name: 'Submit' });
    await user.type(screen.getByLabelText('Your answer'), 'Open with the problem');
    expect(screen.getByText('21 characters, at least 20 needed')).toBeInTheDocument();
    expect(submit).toBeEnabled();
    await user.click(submit);
    expect(await screen.findByText('Course complete. Well done!')).toBeInTheDocument();
    expect(posts(fetchMock, '/reflection')).toEqual([{ text: 'Open with the problem' }]);
  });
});
