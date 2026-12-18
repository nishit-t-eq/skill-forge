import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { CourseEditorPage } from './CourseEditorPage';
import { CoursesPage } from './CoursesPage';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const A = '01900000-0000-7000-8000-00000000000a';
const B = '01900000-0000-7000-8000-00000000000b';

const detail = (over: object = {}) => ({
  id: 'c1',
  title: 'Docker Basics',
  category: 'Engineering',
  description: null,
  skillTags: [],
  draft: {
    moduleType: 'ASSET_QUIZ',
    config: { contentItems: [{ assetId: A, role: 'PRIMARY', requiredPct: 100 }] },
    estimatedHours: 2,
    passingScore: 70,
    maxAttempts: 3,
    timeLimitMinutes: null,
    isProctored: false,
    updatedAt: '2026-12-16T10:00:00.000Z',
    updatedBy: { id: 'u1', fullName: 'HELENA BROOKS' },
  },
  assets: [{ id: A, name: 'Intro.pdf', kind: 'PDF', pageCount: 4, durationSeconds: null }],
  currentVersion: null,
  hasUnpublishedChanges: true,
  activeAssignments: 0,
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
          <Route path="/content/courses" element={<CoursesPage />} />
          <Route path="/content/courses/:courseId" element={<CourseEditorPage />} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

const bodyOf = (fetchMock: ReturnType<typeof renderAt>, method: string, suffix: string) => {
  const call = fetchMock.mock.calls.find(
    ([u, i]) => i?.method === method && String(u).endsWith(suffix),
  );
  return call ? JSON.parse(String(call[1]!.body)) : undefined;
};

describe('courses', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists courses with their publish status and creates a new one', async () => {
    const fetchMock = renderAt('/content/courses', (url, init) => {
      if (init?.method === 'POST')
        return json(detail({ id: 'new1', title: 'Kubernetes Drill' }), 201);
      if (url.endsWith('/courses/new1'))
        return json(detail({ id: 'new1', title: 'Kubernetes Drill' }));
      return json([
        {
          id: 'c1',
          title: 'Docker Basics',
          category: null,
          moduleType: 'ASSET_QUIZ',
          estimatedHours: 2,
          currentVersion: 2,
          publishedAt: null,
          hasUnpublishedChanges: true,
          updatedAt: '',
        },
        {
          id: 'c2',
          title: 'Git Fundamentals',
          category: 'Engineering',
          moduleType: 'SCORM_2004',
          estimatedHours: 3,
          currentVersion: 1,
          publishedAt: null,
          hasUnpublishedChanges: false,
          updatedAt: '',
        },
      ]);
    });
    expect(await screen.findByText('v2, changes not published')).toBeInTheDocument();
    expect(screen.getByText('v1 published')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'New course' }));
    await userEvent.type(screen.getByLabelText('Title'), 'Kubernetes Drill');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'PRACTICE_TEST');
    await userEvent.click(screen.getByRole('button', { name: 'Create course' }));
    expect(await screen.findByRole('heading', { name: 'Kubernetes Drill' })).toBeInTheDocument();
    expect(bodyOf(fetchMock, 'POST', '/courses')).toEqual({
      title: 'Kubernetes Drill',
      moduleType: 'PRACTICE_TEST',
      category: null,
    });
  });

  it('saves only the draft when only settings changed, and shows why publishing is blocked', async () => {
    const fetchMock = renderAt('/content/courses/c1', (url, init) => {
      if (init?.method === 'PUT')
        return json(detail({ draft: { ...detail().draft, estimatedHours: 2.5 } }));
      if (init?.method === 'POST' && url.endsWith('/publish'))
        return json(
          {
            error: {
              code: 'PUBLISH_BLOCKED',
              message: 'This course cannot be published yet.',
              details: {
                problems: [{ field: 'isProctored', message: 'Turn off Proctored to publish.' }],
              },
            },
          },
          422,
        );
      return json(detail());
    });
    const hours = await screen.findByLabelText('Estimated hours');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await userEvent.clear(hours);
    await userEvent.type(hours, '2.5');
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Changes saved to the draft.')).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(
        ([u, i]) => i?.method === 'PUT' && String(u).endsWith('/courses/c1'),
      ),
    ).toBe(false);
    expect(bodyOf(fetchMock, 'PUT', '/courses/c1/draft')).toMatchObject({
      estimatedHours: 2.5,
      maxAttempts: 3,
      isProctored: false,
    });

    await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
    expect(await screen.findByText('Turn off Proctored to publish.')).toBeInTheDocument();
  });

  it('saves the certificate setting from the Details tab', async () => {
    const withCert = detail({ draft: { ...detail().draft, config: { ...detail().draft.config, certificate: { enabled: true, validMonths: null } } } });
    const fetchMock = renderAt('/content/courses/c1', () => json(withCert));
    const box = await screen.findByLabelText('Issue a certificate when passed');
    expect(box).toBeChecked();
    const months = screen.getByLabelText('Valid for (months)');
    await userEvent.type(months, '200');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/certificate: it can be valid for 1 to 120 months/);
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(false);
    await userEvent.clear(months);
    await userEvent.type(months, '24');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(bodyOf(fetchMock, 'PUT', '/courses/c1/draft')).toBeDefined());
    expect(bodyOf(fetchMock, 'PUT', '/courses/c1/draft').config.certificate).toEqual({ enabled: true, validMonths: 24 });
  });

  it('turns the certificate off', async () => {
    const fetchMock = renderAt('/content/courses/c1', () =>
      json(detail({ draft: { ...detail().draft, config: { ...detail().draft.config, certificate: { enabled: true, validMonths: 12 } } } })),
    );
    await userEvent.click(await screen.findByLabelText('Issue a certificate when passed'));
    expect(screen.queryByLabelText('Valid for (months)')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(bodyOf(fetchMock, 'PUT', '/courses/c1/draft')).toBeDefined());
    expect(bodyOf(fetchMock, 'PUT', '/courses/c1/draft').config.certificate).toBeNull();
  });

  it('keeps the certificate off for a Practice Test', async () => {
    renderAt('/content/courses/c1', () => json(detail({ draft: { ...detail().draft, moduleType: 'PRACTICE_TEST' } })));
    expect(await screen.findByLabelText('Issue a certificate when passed')).toBeDisabled();
    expect(screen.getByText(/A Practice Test is for practice only/)).toBeInTheDocument();
  });

  it('stops invalid hours before sending them', async () => {
    const fetchMock = renderAt('/content/courses/c1', () => json(detail()));
    const hours = await screen.findByLabelText('Estimated hours');
    await userEvent.clear(hours);
    await userEvent.type(hours, '2.3');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/steps of 0.5/);
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(false);
  });

  it('adds, reorders and configures files on the Content tab', async () => {
    const fetchMock = renderAt('/content/courses/c1', (url, init) => {
      if (url.includes('/assets'))
        return json([
          { id: A, name: 'Intro.pdf', kind: 'PDF', usedIn: [] },
          { id: B, name: 'Demo.mp4', kind: 'MP4', usedIn: [] },
        ]);
      if (init?.method === 'PUT') return json(detail());
      return json(detail());
    });
    await userEvent.click(await screen.findByRole('tab', { name: 'Content' }));
    await userEvent.selectOptions(await screen.findByLabelText('Add a file from the library'), B);
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await userEvent.click(screen.getByRole('button', { name: 'Move Demo.mp4 up' }));
    const demo = screen.getByText('Demo.mp4').closest('li')!;
    await userEvent.selectOptions(within(demo).getByRole('combobox'), 'SUPPLEMENTAL');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(bodyOf(fetchMock, 'PUT', '/courses/c1/draft')).toBeDefined());
    expect(bodyOf(fetchMock, 'PUT', '/courses/c1/draft').config.contentItems).toEqual([
      { assetId: B, role: 'SUPPLEMENTAL', requiredPct: 100 },
      { assetId: A, role: 'PRIMARY', requiredPct: 100 },
    ]);
  });

  it('shows each version with its change summary', async () => {
    renderAt('/content/courses/c1', (url) => {
      if (url.endsWith('/versions'))
        return json([
          {
            id: 'v2',
            versionNumber: 2,
            moduleType: 'ASSET_QUIZ',
            estimatedHours: 3,
            publishedAt: '2026-12-16T10:00:00.000Z',
            publishedBy: { id: 'u1', fullName: 'HELENA BROOKS' },
            contentHash: 'h',
            changeSummary: [
              { field: 'maxAttempts', label: 'Allowed attempts', before: 3, after: 'Unlimited' },
            ],
          },
        ]);
      return json(detail());
    });
    await userEvent.click(await screen.findByRole('tab', { name: 'Versions' }));
    expect(await screen.findByText('Version 2')).toBeInTheDocument();
    expect(screen.getByText('Allowed attempts: 3 → Unlimited')).toBeInTheDocument();
    expect(screen.getByText(/by HELENA BROOKS/)).toBeInTheDocument();
  });
  it('builds a fixed test from the question bank and a pool rule with its match count', async () => {
    const user = userEvent.setup();
    const bankItem = (id: string, prompt: string, tags: string[]) => ({
      id,
      type: 'MCQ_SINGLE',
      prompt,
      options: [],
      explanation: null,
      hint: null,
      points: 1,
      difficulty: 'EASY',
      tags,
      usedBy: [],
      createdBy: null,
      createdAt: '2026-12-17T10:00:00.000Z',
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    const fetchMock = renderAt('/content/courses/c1', (url, init) => {
      if (url.includes('/questions'))
        return json([
          bankItem(A, 'Spot the phishing email', ['phishing']),
          bankItem(B, 'Lock your screen?', ['desk']),
        ]);
      if (init?.method === 'PUT') return json(detail());
      return json(detail());
    });
    await user.click(await screen.findByRole('tab', { name: 'Test' }));
    await user.click(await screen.findByRole('button', { name: /Add a test/ }));
    await user.selectOptions(await screen.findByLabelText('Add a question'), 'Lock your screen?');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await user.selectOptions(screen.getByLabelText('Add a question'), 'Spot the phishing email');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await user.click(screen.getByRole('button', { name: 'Move question 2 up' }));
    expect(screen.getByLabelText('Show correct answers and explanations')).toHaveValue('AFTER_PASS_OR_LAST');
    expect(screen.queryByLabelText('Allow hints')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findAllByText('Changes saved to the draft.');
    expect(bodyOf(fetchMock, 'PUT', '/courses/c1/draft').config.test).toEqual({
      selection: { mode: 'FIXED', questionIds: [A, B] },
      shuffle: true,
      revealRule: 'AFTER_PASS_OR_LAST',
      hintsAllowed: false,
    });

    await user.click(screen.getByLabelText('Pool draws'));
    await user.type(screen.getByLabelText('With any of these tags (empty for any)'), 'phishing');
    expect(screen.getByText(/1 matching question: add 4 more/)).toBeInTheDocument();
  });
});
