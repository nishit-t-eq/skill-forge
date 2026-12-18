import type { PurgeJobItem, RetentionOverview, RetentionPreview } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { IntegrationsPage } from '../integrations/IntegrationsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const preview: RetentionPreview = {
  dataClass: 'attempt_events',
  window: '5y',
  cutoffDate: '2021-12-18',
  phrase: 'PURGE ATTEMPT_EVENTS BEFORE 2021-12-18',
  rows: 1234,
  oldestAt: '2015-03-01T10:00:00Z',
  newestAt: '2021-11-30T10:00:00Z',
  people: 12,
  courses: 3,
  attempts: 40,
  approxBytes: 512_000,
};

const done: PurgeJobItem = {
  id: 'j1',
  dataClass: 'audit_logs',
  cutoffDate: '2020-01-01',
  status: 'COMPLETED',
  requestedBy: { id: 'u1', fullName: 'VERA KOVAC', email: 'admin@skillforge.test' },
  expectedRows: 10,
  deletedRows: 10,
  approxBytes: 3000,
  archiveRequested: true,
  archiveFileName: '20261218-101500-audit_logs-before-2020-01-01-j1j1j1j1.jsonl.gz',
  archiveSha256: 'a'.repeat(64),
  archiveBytes: 900,
  error: null,
  createdAt: '2026-12-18T10:15:00Z',
  startedAt: '2026-12-18T10:15:10Z',
  finishedAt: '2026-12-18T10:15:12Z',
};

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <IntegrationsPage />
      <Toaster />
    </QueryClientProvider>
  );
}

function stubApi(overview: RetentionOverview, purge: (body: Record<string, unknown>) => Response) {
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith('/retention/preview')) return json(preview);
      if (url.endsWith('/retention/purge')) return purge(body!);
      if (url.endsWith('/retention')) return json(overview);
      if (url.includes('/admin/api-keys')) return json({ keys: [] });
      if (url.includes('/admin/webhooks')) return json({ endpoints: [], events: [], laterEvents: [] });
      return json({ enabled: false, settings: { host: null, port: 587, secure: false, from: null, signsIn: false, maxPerMinute: 20 }, last7Days: { PENDING: 0, SENT: 0, FAILED: 0, SKIPPED: 0 }, recent: [] });
    }),
  );
  return calls;
}

describe('Data retention panel', () => {
  beforeEach(() => useAuthStore.getState().setSession('tok', makeUser('SUPER_ADMIN')));
  afterEach(() => vi.unstubAllGlobals());

  it('previews, then purges only after the phrase, the tick box and the password', async () => {
    let tries = 0;
    const calls = stubApi({ hasPassword: true, jobs: [done] }, () => {
      tries++;
      return tries === 1
        ? json({ error: { code: 'WRONG_PASSWORD', message: 'Your password is wrong.' } }, 422)
        : json({ ...done, id: 'j2', status: 'QUEUED', dataClass: 'attempt_events' }, 202);
    });
    render(<Harness />);
    expect(await screen.findByRole('heading', { name: 'Data retention' })).toBeInTheDocument();
    // Old purges with their receipt and archive.
    const row = screen.getByRole('row', { name: /VERA KOVAC/ });
    expect(within(row).getByText('Done')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: /Download receipt/ })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: /Download archive/ })).toBeInTheDocument();

    // The audit log never offers less than a year.
    await userEvent.selectOptions(screen.getByLabelText('Records'), 'audit_logs');
    expect(within(screen.getByLabelText('Age')).queryByRole('option', { name: 'Older than 6 months' })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Records'), 'attempt_events');

    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const region = await screen.findByRole('region', { name: 'Preview' });
    expect(within(region).getByText('1,234')).toBeInTheDocument();
    expect(within(region).getByRole('alert')).toHaveTextContent(
      'You are about to permanently delete 1,234 rows of Test attempt history older than 2021-12-18. This action is irreversible and may remove historical audit/attempt records.',
    );
    expect(calls.find((c) => c.url.endsWith('/retention/preview'))?.body).toEqual({ dataClass: 'attempt_events', window: '5y' });

    await userEvent.click(within(region).getByRole('button', { name: 'Purge these rows…' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Purge test attempt history?' });
    const confirm = within(dialog).getByRole('button', { name: 'Purge for good' });
    await userEvent.type(within(dialog).getByLabelText(/Type PURGE ATTEMPT_EVENTS BEFORE 2021-12-18 to confirm/), 'PURGE ATTEMPT_EVENTS BEFORE 2021-12-18');
    await userEvent.click(within(dialog).getByLabelText('I have kept an archive or no archive is needed'));
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByLabelText(/Keep an archive first/)).toBeChecked();
    await userEvent.type(within(dialog).getByLabelText('Your password'), 'wrong one');
    await userEvent.click(confirm);
    expect(await within(dialog).findByText('Your password is wrong.')).toBeInTheDocument();

    await userEvent.clear(within(dialog).getByLabelText('Your password'));
    await userEvent.type(within(dialog).getByLabelText('Your password'), 'right one');
    await userEvent.click(within(dialog).getByLabelText(/Keep an archive first/));
    await userEvent.click(confirm);
    expect(await screen.findByText(/Purge started/)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    const purges = calls.filter((c) => c.url.endsWith('/retention/purge'));
    expect(purges[1]?.body).toEqual({
      dataClass: 'attempt_events',
      window: '5y',
      cutoffDate: '2021-12-18',
      phrase: 'PURGE ATTEMPT_EVENTS BEFORE 2021-12-18',
      acknowledged: true,
      password: 'right one',
      archive: false,
    });
  });

  it('asks an admin without a password to set one first, and blocks a second purge while one runs', async () => {
    stubApi({ hasPassword: false, jobs: [{ ...done, status: 'RUNNING', deletedRows: 4 }] }, () => json({}, 500));
    render(<Harness />);
    await userEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    const region = await screen.findByRole('region', { name: 'Preview' });
    expect(within(region).getByText(/You do not have one yet: set one first with/)).toBeInTheDocument();
    expect(within(region).getByText(/A purge is already waiting or running/)).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Purge these rows…' })).toBeDisabled();
    expect(screen.getByText('4 of 10')).toBeInTheDocument();
  });

  it('is not shown to someone without the purge permission', async () => {
    useAuthStore.getState().setSession('tok', makeUser('LND_ADMIN'));
    stubApi({ hasPassword: true, jobs: [] }, () => json({}, 500));
    render(<Harness />);
    expect(await screen.findByRole('heading', { name: 'Email' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Data retention' })).not.toBeInTheDocument();
  });
});
