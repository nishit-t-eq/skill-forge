import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { CourseEditorPage, tabsFor } from './CourseEditorPage';

const uploadMock = vi.fn();
vi.mock('@/lib/upload', () => ({ uploadTo: (...args: unknown[]) => uploadMock(...args) }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const pkg = {
  packageId: '01900000-0000-7000-8000-0000000000f1',
  assetId: '01900000-0000-7000-8000-0000000000f2',
  fileName: 'git-starter.zip',
  version: '2004',
  schemaVersion: '2004 4th Edition',
  title: 'Git Fundamentals',
  launchHref: 'index.html',
  sha256: 'ab'.repeat(32),
  fileCount: 7,
  unpackedBytes: 20480,
};

const detail = (scorm: object | null) => ({
  id: 'c1',
  title: 'Git Fundamentals',
  category: null,
  description: null,
  skillTags: [],
  draft: {
    moduleType: 'SCORM_2004',
    config: { contentItems: [], scorm },
    estimatedHours: 3,
    passingScore: 70,
    maxAttempts: 3,
    timeLimitMinutes: null,
    isProctored: false,
    updatedAt: '2026-12-16T10:00:00.000Z',
    updatedBy: { id: 'u1', fullName: 'HELENA BROOKS' },
  },
  assets: [],
  currentVersion: null,
  hasUnpublishedChanges: true,
  activeAssignments: 0,
});

function renderEditor(handler: (url: string, init?: RequestInit) => Response) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/content/courses/c1']}>
        <Routes>
          <Route path="/content/courses/:courseId" element={<CourseEditorPage />} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('SCORM course editor', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    uploadMock.mockReset();
  });

  it('has a Package tab instead of Content and Test, and no time limit or proctoring', async () => {
    expect(tabsFor('SCORM_2004')).toEqual(['Details', 'Package', 'Settings', 'Versions']);
    expect(tabsFor('SCORM_12')).toEqual(['Details', 'Package', 'Settings', 'Versions']);
    const user = userEvent.setup();
    renderEditor(() => json(detail(pkg)));
    await user.click(await screen.findByRole('tab', { name: 'Settings' }));
    expect(screen.getByLabelText('Pass mark (%)')).toBeInTheDocument();
    expect(screen.queryByLabelText('Time limit (minutes)')).not.toBeInTheDocument();
    expect(screen.queryByText('Proctored')).not.toBeInTheDocument();
  });

  it('shows the package, and lists in plain English why an upload was refused', async () => {
    const user = userEvent.setup();
    const problems = ['imsmanifest.xml is inside the folder “course”. It must be at the top level of the ZIP.'];
    uploadMock.mockImplementation(() => ({
      promise: Promise.reject(new ApiError(422, 'SCORM_INVALID', 'This SCORM package cannot be used.', { problems })),
      cancel: vi.fn(),
    }));
    renderEditor(() => json(detail(pkg)));
    await user.click(await screen.findByRole('tab', { name: 'Package' }));
    expect(screen.getByText('git-starter.zip')).toBeInTheDocument();
    expect(screen.getByText('7 files, 20 KB')).toBeInTheDocument();

    const file = new File(['PK'], 'course.zip', { type: 'application/zip' });
    await user.upload(screen.getByLabelText('SCORM package (.zip)'), file);
    expect(uploadMock).toHaveBeenCalledWith('/courses/c1/scorm-package', file, expect.any(Function));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('This package cannot be used')).toBeInTheDocument();
    expect(within(alert).getByText(problems[0]!)).toBeInTheDocument();
  });

  it('refuses a file that is not a .zip before uploading', async () => {
    const user = userEvent.setup({ applyAccept: false });
    renderEditor(() => json(detail(null)));
    await user.click(await screen.findByRole('tab', { name: 'Package' }));
    expect(screen.getByText('No package yet')).toBeInTheDocument();
    await user.upload(screen.getByLabelText('SCORM package (.zip)'), new File(['x'], 'slides.pdf'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a .zip file');
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('opens a preview in a sandboxed frame', async () => {
    const user = userEvent.setup();
    const fetchMock = renderEditor((url) =>
      url.endsWith('/scorm-preview')
        ? json({ mode: 'browse', attemptId: null, sessionId: 's', launchUrl: '/api/v1/scorm/play/t/index.html', expiresAt: '2026-12-16T14:00:00.000Z' })
        : json(detail(pkg)),
    );
    await user.click(await screen.findByRole('tab', { name: 'Package' }));
    await user.click(screen.getByRole('button', { name: /Preview/ }));
    const frame = await screen.findByTitle('Preview of Git Fundamentals');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(fetchMock.mock.calls.some(([u, i]) => String(u).endsWith('/courses/c1/scorm-preview') && i?.method === 'POST')).toBe(true);
  });
});
