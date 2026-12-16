import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { BundleEditorPage } from './BundleEditorPage';
import { BundlesPage } from './BundlesPage';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const C1 = '01900000-0000-7000-8000-0000000000c1';
const C2 = '01900000-0000-7000-8000-0000000000c2';
const C3 = '01900000-0000-7000-8000-0000000000c3';

const course = (id: string, title: string, hours: number | null, currentVersion: number | null = 1) => ({
  id,
  title,
  category: null,
  moduleType: 'ASSET_QUIZ',
  estimatedHours: hours,
  currentVersion,
  publishedAt: null,
  hasUnpublishedChanges: false,
  updatedAt: '',
});

function renderAt(path: string, handler: (url: string, init?: RequestInit) => Response) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/content/bundles" element={<BundlesPage />} />
          <Route path="/content/bundles/:bundleId" element={<BundleEditorPage />} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('bundle builder', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists bundles with hours and flags courses without hours', async () => {
    renderAt('/content/bundles', () =>
      json([
        {
          id: 'b1',
          title: 'SECURITY-MANDATORY',
          description: null,
          targetStack: null,
          courses: [{ id: 'c1', title: 'Security Awareness', moduleType: 'ASSET_QUIZ', estimatedHours: null, isRequired: true }],
          requiredHours: 0,
          optionalHours: 0,
          coursesMissingHours: 1,
          activeAssignments: 3,
        },
      ]),
    );
    const row = (await screen.findByText('SECURITY-MANDATORY')).closest('tr')!;
    expect(within(row).getByText('1 without hours')).toBeInTheDocument();
    expect(within(row).getByText('3')).toBeInTheDocument();
  });

  it('builds a new bundle from published courses only, in order, with live totals', async () => {
    const fetchMock = renderAt('/content/bundles/new', (url, init) => {
      if (url.endsWith('/courses')) return json([course(C1, 'Git Fundamentals', 3), course(C2, 'Security Awareness', 1.5), course(C3, 'Draft Course', 2, null)]);
      if (init?.method === 'POST')
        return json({ id: 'b9', title: 'DEVOPS-STARTER', description: null, targetStack: null, items: [], requiredHours: 0, optionalHours: 0, coursesMissingHours: 0, activeAssignments: 0 }, 201);
      return json({ id: 'b9', title: 'DEVOPS-STARTER', description: null, targetStack: null, items: [], requiredHours: 0, optionalHours: 0, coursesMissingHours: 0, activeAssignments: 0 });
    });
    await userEvent.type(screen.getByLabelText('Title'), 'DEVOPS-STARTER');
    const add = await screen.findByLabelText('Add a published course');
    await vi.waitFor(() => expect(within(add).getAllByRole('option')).toHaveLength(3));
    expect(within(add).queryByText('Draft Course')).toBeNull();

    await userEvent.selectOptions(add, C1);
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await userEvent.selectOptions(add, C2);
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await userEvent.click(screen.getByRole('button', { name: 'Move Security Awareness up' }));
    const git = screen.getByText('Git Fundamentals').closest('li')!;
    await userEvent.click(within(git).getByLabelText('Required'));

    const totals = screen.getByLabelText('Bundle totals');
    expect(within(totals).getByText('1.5 h')).toBeInTheDocument();
    expect(within(totals).getByText('3 h')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Save bundle' }));
    expect(await screen.findByText('Saved DEVOPS-STARTER.')).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({
      title: 'DEVOPS-STARTER',
      description: null,
      targetStack: null,
      items: [
        { courseId: C2, isRequired: true },
        { courseId: C1, isRequired: false },
      ],
    });
  });
});
