import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HolidaysPage } from './HolidaysPage';

function renderPage(fetchImpl: typeof fetch) {
  vi.stubGlobal('fetch', fetchImpl);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <HolidaysPage />
    </QueryClientProvider>,
  );
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('HolidaysPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists the year’s holidays', async () => {
    renderPage(vi.fn(async () => json([{ id: 'h1', date: '2026-12-25', name: 'Christmas Day' }])) as unknown as typeof fetch);
    expect(await screen.findByText('Christmas Day')).toBeInTheDocument();
    expect(screen.getByText('Fri, Dec 25, 2026')).toBeInTheDocument();
  });

  it('asks for a date and a name before sending', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json([]));
    renderPage(fetchMock as unknown as typeof fetch);
    await screen.findByText(/No holidays for/);
    await userEvent.click(screen.getByRole('button', { name: 'Add holiday' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a valid date and a name.');
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('shows the server message when the date is already a holiday', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? json({ error: { code: 'HOLIDAY_EXISTS', message: '2026-12-25 is already a holiday (Christmas Day).' } }, 409)
        : json([]),
    );
    renderPage(fetchMock as unknown as typeof fetch);
    await screen.findByText(/No holidays for/);
    await userEvent.type(screen.getByLabelText('Date'), '2026-12-25');
    await userEvent.type(screen.getByLabelText('Name'), 'Christmas');
    await userEvent.click(screen.getByRole('button', { name: 'Add holiday' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already a holiday');
  });

  it('is read-only while holidays come from the resource tracker', async () => {
    renderPage(
      vi.fn(async (url: string) =>
        String(url).includes('/holidays/source')
          ? json({ managedByTracker: true, adoptedAt: '2026-12-01T10:00:00.000Z' })
          : json([{ id: 'h1', date: '2026-12-25', name: 'Christmas Day' }]),
      ) as unknown as typeof fetch,
    );
    expect(await screen.findByText('Managed in the resource tracker')).toBeInTheDocument();
    expect(await screen.findByText('Christmas Day')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add holiday' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Christmas Day' })).not.toBeInTheDocument();
  });
});
