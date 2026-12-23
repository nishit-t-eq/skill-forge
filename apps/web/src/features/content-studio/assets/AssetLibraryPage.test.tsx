import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from '@/components/ui/Toast';
import { AssetLibraryPage } from './AssetLibraryPage';

const uploadMock = vi.fn();
vi.mock('@/lib/upload', () => ({ uploadAsset: (...args: unknown[]) => uploadMock(...args) }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const asset = (id: string, name: string, extra: object = {}) => ({
  id,
  name,
  kind: 'PDF',
  mimeType: 'application/pdf',
  sizeBytes: 1_572_864,
  sha256: 'x',
  pageCount: 12,
  durationSeconds: null,
  uploadedBy: { id: 'u1', fullName: 'HELENA BROOKS' },
  createdAt: '2026-12-16T10:00:00.000Z',
  usedIn: [],
  ...extra,
});

const GB = 1024 ** 3;

function renderPage(
  fetchImpl: (url: string, init?: RequestInit) => Response,
  storage: { usedBytes: number; quotaBytes: number | null } = { usedBytes: 12.4 * GB, quotaBytes: 50 * GB },
) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    String(url).includes('/assets/storage') ? json(storage) : fetchImpl(url, init),
  );
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AssetLibraryPage />
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('AssetLibraryPage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    uploadMock.mockReset();
  });

  it('lists files with their details and where they are used', async () => {
    renderPage(() =>
      json([
        asset('a1', 'Git basics.pdf', { usedIn: [{ courseId: 'c1', title: 'Git Fundamentals', published: true }] }),
        asset('a2', 'intro.mp4', { kind: 'MP4', mimeType: 'video/mp4', pageCount: null, durationSeconds: 185, sizeBytes: 2048 }),
      ]),
    );
    const row = (await screen.findByText('Git basics.pdf')).closest('tr')!;
    expect(within(row).getByText('12 pages')).toBeInTheDocument();
    expect(within(row).getByText('1.5 MB')).toBeInTheDocument();
    expect(within(row).getByText('Git Fundamentals')).toBeInTheDocument();
    const video = screen.getByText('intro.mp4').closest('tr')!;
    expect(within(video).getByText('3:05')).toBeInTheDocument();
    expect(within(video).getByText('Not used')).toBeInTheDocument();
  });

  it('filters by type', async () => {
    const fetchMock = renderPage(() => json([]));
    await screen.findByText('No files yet');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'MP4');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('kind=MP4'))).toBe(true));
    expect(await screen.findByText('No files match')).toBeInTheDocument();
  });

  it('lists "Image" once in the type filter and shows PNG, JPEG and WebP files for it', async () => {
    const fetchMock = renderPage(() =>
      json([
        asset('a1', 'Git basics.pdf'),
        asset('a2', 'diagram.png', { kind: 'PNG', mimeType: 'image/png', pageCount: null }),
        asset('a3', 'photo.jpg', { kind: 'JPEG', mimeType: 'image/jpeg', pageCount: null }),
      ]),
    );
    await screen.findByText('Git basics.pdf');
    const options = within(screen.getByLabelText('Type')).getAllByRole('option').map((o) => o.textContent);
    expect(options.filter((o) => o === 'Image')).toHaveLength(1);
    expect(new Set(options).size).toBe(options.length);
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'Image');
    await vi.waitFor(() => expect(screen.queryByText('Git basics.pdf')).not.toBeInTheDocument());
    expect(screen.getByText('diagram.png')).toBeInTheDocument();
    expect(screen.getByText('photo.jpg')).toBeInTheDocument();
    // Several kinds: the list is asked for without a kind and narrowed here.
    expect(fetchMock.mock.calls.some(([u]) => /kind=(PNG|JPEG|WEBP)/.test(String(u)))).toBe(false);
  });

  it('shows the server message when a published course still uses the file', async () => {
    renderPage((url, init) => {
      if (init?.method === 'DELETE')
        return json({ error: { code: 'ASSET_IN_USE', message: '“Git basics.pdf” is part of published courses and cannot be deleted: Git Fundamentals.' } }, 409);
      return json([asset('a1', 'Git basics.pdf', { usedIn: [{ courseId: 'c1', title: 'Git Fundamentals', published: true }] })]);
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Git basics.pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText(/cannot be deleted: Git Fundamentals/)).toBeInTheDocument();
  });

  it('uploads chosen files with progress and refreshes the list', async () => {
    let finish: (v: unknown) => void = () => undefined;
    uploadMock.mockImplementation((_file: File, onProgress: (p: number) => void) => {
      onProgress(0.4);
      return { promise: new Promise((r) => (finish = r)), cancel: vi.fn() };
    });
    const fetchMock = renderPage(() => json([]));
    await screen.findByText('No files yet');
    const file = new File(['%PDF-1.4'], 'notes.pdf', { type: 'application/pdf' });
    await userEvent.upload(screen.getByLabelText('Choose files to upload'), file);
    expect(uploadMock).toHaveBeenCalledWith(file, expect.any(Function));
    expect(screen.getByLabelText('Uploading notes.pdf')).toHaveAttribute('value', '0.4');
    const listCalls = fetchMock.mock.calls.length;
    finish({ asset: asset('a9', 'notes.pdf'), duplicateOf: null });
    expect(await screen.findByText('Uploaded notes.pdf.')).toBeInTheDocument();
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(listCalls));
  });

  it('rejects files over 250 MB before sending them', async () => {
    renderPage(() => json([]));
    await screen.findByText('No files yet');
    const big = new File(['x'], 'huge.mp4', { type: 'video/mp4' });
    Object.defineProperty(big, 'size', { value: 251 * 1024 * 1024 });
    await userEvent.upload(screen.getByLabelText('Choose files to upload'), big);
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Files can be up to 250 MB.');
  });

  it('shows the space the company uses against its quota', async () => {
    renderPage(() => json([]));
    expect(await screen.findByText('12.4 GB of 50 GB used')).toBeInTheDocument();
  });

  it('sends three files at a time and queues the rest', async () => {
    const finishers: ((v: unknown) => void)[] = [];
    uploadMock.mockImplementation((file: File) => ({
      promise: new Promise((r) => finishers.push(() => r({ asset: asset(file.name, file.name), duplicateOf: null }))),
      cancel: vi.fn(),
    }));
    renderPage(() => json([]));
    await screen.findByText('No files yet');
    const files = ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf'].map((n) => new File(['%PDF-1.4'], n, { type: 'application/pdf' }));
    await userEvent.upload(screen.getByLabelText('Choose files to upload'), files);
    await vi.waitFor(() => expect(uploadMock).toHaveBeenCalledTimes(3));
    expect(screen.getAllByText('Waiting for the other uploads to finish')).toHaveLength(2);

    // Cancelling a waiting file removes it without sending it.
    await userEvent.click(screen.getByRole('button', { name: 'Cancel upload of e.pdf' }));
    finishers[0]!(undefined);
    await vi.waitFor(() => expect(uploadMock).toHaveBeenCalledTimes(4));
    expect(uploadMock.mock.calls.map(([f]) => (f as File).name)).toEqual(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf']);
    expect(screen.queryByText('Waiting for the other uploads to finish')).toBeNull();
  });

  it('previews Markdown as text without running embedded HTML', async () => {
    renderPage((url) => {
      if (url.endsWith('/file')) return new Response('# Welcome\n\n<script>alert(1)</script>\n\nRead **this** first.');
      return json([asset('a3', 'readme.md', { kind: 'MARKDOWN', mimeType: 'text/markdown', pageCount: null })]);
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Preview readme.md' }));
    expect(await screen.findByRole('heading', { name: 'Welcome' })).toBeInTheDocument();
    expect(screen.getByText('this').tagName).toBe('STRONG');
    expect(document.querySelector('script')).toBeNull();
  });
});
