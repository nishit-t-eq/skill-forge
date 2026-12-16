import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuditLogPage } from './AuditLogPage';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const entry = (id: number, action: string, extra: object = {}) => ({
  id,
  createdAt: '2026-12-16T10:00:00.000Z',
  actor: { id: 'u1', email: 'admin@skillforge.test', fullName: 'ADMIN USER' },
  action,
  resourceType: 'course',
  resourceId: 'c1',
  ipAddress: '10.0.0.5',
  userAgent: 'Firefox',
  details: { before: 3, after: 5 },
  ...extra,
});

function renderPage(fetchImpl: (url: string) => Response) {
  const fetchMock = vi.fn(async (url: string) => fetchImpl(url));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AuditLogPage />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('AuditLogPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists entries, shows details and loads older pages', async () => {
    const fetchMock = renderPage((url) => {
      if (url.includes('/users')) return json([{ id: 'u1', fullName: 'ADMIN USER' }]);
      if (url.includes('before=5')) return json({ entries: [entry(4, 'holiday.create')], nextBefore: null });
      return json({ entries: [entry(5, 'course.published')], nextBefore: 5 });
    });
    expect(await screen.findByText('course.published')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show details of course.published' }));
    expect(screen.getByText(/"after": 5/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Load older entries' }));
    expect(await screen.findByText('holiday.create')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('before=5'))).toBe(true);
  });

  it('sends the chosen filters', async () => {
    const fetchMock = renderPage((url) =>
      url.includes('/users') ? json([{ id: 'u1', fullName: 'ADMIN USER' }]) : json({ entries: [], nextBefore: null }),
    );
    await screen.findByText('No entries match these filters');
    await userEvent.type(screen.getByLabelText('Action starts with'), 'course.');
    await userEvent.selectOptions(screen.getByLabelText('Record type'), 'course');
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('action=course.') && String(u).includes('resourceType=course'))).toBe(true),
    );
  });

  it('highlights a change that reached the system without its own audit entry', async () => {
    renderPage((url) =>
      url.includes('/users') ? json([]) : json({ entries: [entry(9, 'request.unaudited', { resourceType: 'route' })], nextBefore: null }),
    );
    expect(await screen.findByText('Missing audit entry')).toBeInTheDocument();
  });
});
