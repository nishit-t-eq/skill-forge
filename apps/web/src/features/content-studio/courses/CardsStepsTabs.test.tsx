import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { CourseEditorPage } from './CourseEditorPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const Q1 = '01900000-0000-7000-8000-000000000001';
const IMG = '01900000-0000-7000-8000-0000000000aa';

const course = (moduleType: 'FLASHCARDS' | 'GUIDED_LEARNING', config: object) => ({
  id: 'c1',
  title: moduleType === 'FLASHCARDS' ? 'Objection Words' : 'Pitch Walkthrough',
  category: null,
  description: null,
  skillTags: [],
  draft: {
    moduleType,
    config: { contentItems: [], test: null, flashcards: null, guided: null, ...config },
    estimatedHours: 1,
    passingScore: null,
    maxAttempts: null,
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

const library = [
  { id: IMG, name: 'diagram.png', kind: 'PNG' },
  { id: '01900000-0000-7000-8000-0000000000bb', name: 'guide.pdf', kind: 'PDF' },
];

type Handler = (url: string, init?: RequestInit) => Response;

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/content/courses/c1']}>
        <Routes>
          <Route path="/content/courses/:courseId" element={<CourseEditorPage />} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>
  );
}

function renderEditor(handler: Handler) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  render(<Harness />);
  return fetchMock;
}

const draftBody = (fetchMock: ReturnType<typeof renderEditor>) => {
  const call = fetchMock.mock.calls.find(([u, i]) => i?.method === 'PUT' && String(u).endsWith('/draft'));
  return call ? JSON.parse(String(call[1]!.body)) : undefined;
};

describe('course editor for Flashcards and Guided Learning', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the Cards tab instead of Test and Settings, adds cards and pastes many', async () => {
    const user = userEvent.setup();
    const detail = course('FLASHCARDS', { flashcards: { cards: [], cardsPerSession: 10, masteryPct: 80 } });
    const fetchMock = renderEditor((url, init) => {
      if (url.includes('/assets')) return json(library);
      if (init?.method === 'PUT') return json(detail);
      return json(detail);
    });
    await screen.findByRole('heading', { name: 'Objection Words' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Details', 'Content', 'Cards', 'Versions']);

    await user.click(screen.getByRole('tab', { name: 'Cards' }));
    expect(screen.getByText('No cards yet. Add one, or paste many from a spreadsheet.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Add card/ }));
    const card1 = screen.getByRole('group', { name: /Card 1/ });
    await user.type(within(card1).getByLabelText('Front'), 'Price objection');
    await user.type(within(card1).getByLabelText('Back'), 'Ask what they compare it with');
    await user.selectOptions(within(card1).getByLabelText('Picture (optional)'), IMG);
    // Only images are offered as card pictures.
    expect(within(card1).queryByRole('option', { name: /guide\.pdf/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Paste many/ }));
    fireEvent.change(screen.getByLabelText(/One card per line/), { target: { value: 'Stall\tA vague delay\nno tab here\nChampion\tAn inside supporter\tThink ally' } });
    expect(screen.getByText('2 cards ready to add.')).toBeInTheDocument();
    expect(screen.getByText('Line 2 skipped: No tab between front and back.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add 2 cards' }));
    expect(screen.getByText(/3 of 200 cards/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Move card 3 up' }));
    fireEvent.change(screen.getByLabelText('Cards per session'), { target: { value: '5' } });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Changes saved to the draft.');
    const body = draftBody(fetchMock);
    expect(body.config.flashcards.cardsPerSession).toBe(5);
    expect(body.config.flashcards.cards.map((c: { front: string }) => c.front)).toEqual(['Price objection', 'Champion', 'Stall']);
    expect(body.config.flashcards.cards[0]).toMatchObject({ back: 'Ask what they compare it with', imageAssetId: IMG, hint: null });
    expect(body.config.flashcards.cards[1]).toMatchObject({ hint: 'Think ally' });
    expect(new Set(body.config.flashcards.cards.map((c: { key: string }) => c.key)).size).toBe(3);
  });

  it('builds steps of each type on the Steps tab', async () => {
    const user = userEvent.setup();
    const detail = course('GUIDED_LEARNING', { guided: { steps: [] } });
    const fetchMock = renderEditor((url, init) => {
      if (url.includes('/assets')) return json(library);
      if (url.includes('/questions')) return json([{ id: Q1, prompt: 'What opens a pitch?' }]);
      if (init?.method === 'PUT') return json(detail);
      return json(detail);
    });
    await screen.findByRole('heading', { name: 'Pitch Walkthrough' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Details', 'Steps', 'Versions']);
    await user.click(screen.getByRole('tab', { name: 'Steps' }));

    await user.click(screen.getByRole('button', { name: /Add reading/ }));
    await user.click(screen.getByRole('button', { name: /Add checkpoint/ }));
    await user.click(screen.getByRole('button', { name: /Add reflection/ }));

    const s1 = screen.getByRole('group', { name: /Step 1: Reading or file/ });
    await user.type(within(s1).getByLabelText('Title'), 'Basics');
    await user.type(within(s1).getByLabelText('Text (Markdown)'), 'Open with the problem.');

    const s2 = screen.getByRole('group', { name: /Step 2: Checkpoint questions/ });
    await user.type(within(s2).getByLabelText('Title'), 'Check');
    await within(s2).findByRole('option', { name: 'What opens a pitch?' });
    await user.selectOptions(within(s2).getByLabelText('Add a question from the bank'), Q1);
    await user.click(within(s2).getByRole('button', { name: 'Add' }));
    expect(within(s2).getByText('What opens a pitch?')).toBeInTheDocument();

    const s3 = screen.getByRole('group', { name: /Step 3: Reflection/ });
    await user.type(within(s3).getByLabelText('Title'), 'Reflect');
    await user.type(within(s3).getByLabelText('Prompt'), 'What will you change?');

    await user.click(screen.getByRole('button', { name: 'Move step 3 up' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(draftBody(fetchMock)).toBeDefined());
    const steps = draftBody(fetchMock).config.guided.steps;
    expect(steps.map((s: { type: string; title: string }) => [s.type, s.title])).toEqual([
      ['READING', 'Basics'],
      ['REFLECTION', 'Reflect'],
      ['CHECKPOINT', 'Check'],
    ]);
    expect(steps[0]).toMatchObject({ bodyMd: 'Open with the problem.', assetId: null });
    expect(steps[1]).toMatchObject({ prompt: 'What will you change?', minChars: 120 });
    expect(steps[2]).toMatchObject({ questionIds: [Q1], passPct: 70 });
  });
});
