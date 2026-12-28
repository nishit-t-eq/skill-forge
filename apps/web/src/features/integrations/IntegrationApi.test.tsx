import type { ApiKeyItem, WebhookEndpointItem, WebhookListResponse } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { IntegrationsPage } from './IntegrationsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const emailOff = { enabled: false, settings: { host: null, port: 587, secure: false, from: null, signsIn: false, maxPerMinute: 20 }, last7Days: { PENDING: 0, SENT: 0, FAILED: 0, SKIPPED: 0 }, recent: [] };

const key: ApiKeyItem = {
  id: 'k1',
  name: 'Resource system',
  displayPrefix: 'sfk_0123456789ab_…',
  scopes: ['resource-sync:write'],
  status: 'ACTIVE',
  createdAt: '2026-12-10T09:00:00Z',
  createdBy: { id: 'u1', fullName: 'ALEX MORGAN' },
  expiresAt: null,
  lastUsedAt: '2026-12-18T08:00:00Z',
  revokedAt: null,
};

const endpoint: WebhookEndpointItem = {
  id: 'w1',
  name: 'HR system',
  url: 'https://hr.skillforge.test/hooks/skillforge',
  events: ['assignment.created', 'certificate.issued'],
  active: false,
  disabledReason: 'TOO_MANY_FAILURES',
  disabledAt: '2026-12-17T22:00:00Z',
  consecutiveFailures: 50,
  createdAt: '2026-12-01T09:00:00Z',
  lastDelivery: { status: 'FAILED', statusCode: 502, at: '2026-12-17T22:00:00Z' },
};

const webhooks: WebhookListResponse = {
  endpoints: [endpoint],
  events: [
    { type: 'assignment.created', label: 'Training assigned' },
    { type: 'assignment.completed', label: 'Training completed (every course passed)' },
    { type: 'certificate.issued', label: 'Certificate issued' },
  ],
  laterEvents: ['attempt.submitted', 'attempt.flagged', 'user.offboarded'],
};

type Call = { method: string; url: string; body?: Record<string, unknown> };

function stubApi() {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith('/admin/api-keys') && method === 'POST') {
        return json({ key: { ...key, id: 'k2', name: body!.name, scopes: body!.scopes, lastUsedAt: null }, token: 'sfk_aaaaaaaaaaaa_TOKENVALUEFORTESTSONLY0000000000000000000000000' }, 201);
      }
      if (url.endsWith('/admin/api-keys/k1/revoke')) return json({ ...key, status: 'REVOKED', revokedAt: '2026-12-18T10:00:00Z' });
      if (url.endsWith('/admin/api-keys')) return json({ keys: [key] });
      if (url.endsWith('/admin/webhooks/w1/test')) return json({ ok: false, statusCode: 502, error: 'The receiver answered 502', durationMs: 120, deliveryId: 9 });
      if (url.endsWith('/admin/webhooks/w1/deliveries')) {
        return json({
          deliveries: [
            { id: 9, eventType: 'webhook.test', isTest: true, status: 'FAILED', attempts: 1, statusCode: 502, error: 'The receiver answered 502', responseExcerpt: 'Bad gateway', durationMs: 120, createdAt: '2026-12-18T10:00:00Z', lastAttemptAt: '2026-12-18T10:00:00Z', nextRetryAt: null, deliveredAt: null },
          ],
        });
      }
      if (url.endsWith('/admin/webhooks/w1') && method === 'PATCH') return json({ ...endpoint, active: true, disabledReason: null, consecutiveFailures: 0 });
      if (url.endsWith('/admin/webhooks') && method === 'POST') {
        return json({ endpoint: { ...endpoint, id: 'w2', name: body!.name, url: body!.url, active: true, disabledReason: null, consecutiveFailures: 0, lastDelivery: null }, secret: 'whsec_SECRETVALUEFORTESTSONLY000000000000000000000' }, 201);
      }
      if (url.endsWith('/admin/webhooks')) return json(webhooks);
      if (url.endsWith('/retention')) return json({ hasPassword: true, jobs: [] });
      if (url.endsWith('/tracker-sync')) return json({ error: { code: 'FORBIDDEN', message: 'Only a Super Admin can see this.' } }, 403);
      return json(emailOff);
    }),
  );
  return calls;
}

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <IntegrationsPage />
      <Toaster />
    </QueryClientProvider>
  );
}

describe('API keys and webhooks cards', () => {
  beforeEach(() => useAuthStore.getState().setSession('tok', makeUser('SUPER_ADMIN')));
  afterEach(() => vi.unstubAllGlobals());

  it('creates an API key and shows it once, then revokes a key after confirmation', async () => {
    const calls = stubApi();
    const user = userEvent.setup();
    render(<Harness />);
    const row = await screen.findByRole('row', { name: /Resource system/ });
    expect(within(row).getByText('sfk_0123456789ab_…')).toBeInTheDocument();
    expect(within(row).getByText('Send project allocations and bench hours')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Create API key' }));
    const dialog = screen.getByRole('dialog', { name: 'Create API key' });
    const create = within(dialog).getByRole('button', { name: 'Create key' });
    expect(create).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Name'), 'Attendance system');
    await user.click(within(dialog).getByLabelText('Read a person’s training status'));
    await user.click(create);
    const shown = await screen.findByLabelText('API key for Attendance system');
    expect(shown).toHaveValue('sfk_aaaaaaaaaaaa_TOKENVALUEFORTESTSONLY0000000000000000000000000');
    expect(screen.getByText(/SkillForge will not show it again/)).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/admin/api-keys'))!.body).toEqual({ name: 'Attendance system', scopes: ['training-status:read'], expiresOn: null });
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByLabelText('API key for Attendance system')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Revoke Resource system' }));
    await user.click(await screen.findByRole('button', { name: 'Revoke key' }));
    expect(await screen.findByText(/revoked\. Systems using it are refused/)).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/admin/api-keys/k1/revoke'))).toBe(true);
  });

  it('shows an endpoint turned off after failures, sends a test event, lists deliveries and turns it on', async () => {
    const calls = stubApi();
    const user = userEvent.setup();
    render(<Harness />);
    const item = await screen.findByRole('listitem', { name: 'HR system' });
    expect(within(item).getByRole('alert')).toHaveTextContent(/turned this endpoint off .* after 50 failed tries in a row/);
    expect(within(item).getByText('Training assigned, Certificate issued')).toBeInTheDocument();
    expect(screen.getByText(/Coming later: exam submitted, exam flagged, person left the company/)).toBeInTheDocument();

    await user.click(within(item).getByRole('button', { name: 'Send test event to HR system' }));
    expect(await screen.findByText(/The test event to HR system failed: The receiver answered 502/)).toBeInTheDocument();

    await user.click(within(item).getByRole('button', { name: 'Deliveries' }));
    const drawer = await screen.findByRole('dialog', { name: 'Deliveries: HR system' });
    const delivery = await within(drawer).findByRole('row', { name: /Test event/ });
    expect(within(delivery).getByText('Failed')).toBeInTheDocument();
    expect(within(delivery).getByText('502')).toBeInTheDocument();
    await user.click(within(drawer).getByRole('button', { name: 'Close' }));

    await user.click(within(item).getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('HR system is on again.')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ active: true });
  });

  it('adds an endpoint and shows its signing secret once', async () => {
    const calls = stubApi();
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByRole('button', { name: 'Add endpoint' }));
    const dialog = screen.getByRole('dialog', { name: 'Add webhook endpoint' });
    await user.type(within(dialog).getByLabelText('Name'), 'Attendance');
    await user.type(within(dialog).getByLabelText('Address'), 'https://attendance.skillforge.test/hooks');
    await user.click(within(dialog).getByLabelText(/Training completed/));
    await user.click(within(dialog).getByRole('button', { name: 'Add endpoint' }));
    expect(await screen.findByLabelText('Signing secret for Attendance')).toHaveValue('whsec_SECRETVALUEFORTESTSONLY000000000000000000000');
    expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/admin/webhooks'))!.body).toEqual({ name: 'Attendance', url: 'https://attendance.skillforge.test/hooks', events: ['assignment.completed'] });
  });

  it('is not shown to an L&D Admin', async () => {
    stubApi();
    useAuthStore.getState().setSession('tok', makeUser('LND_ADMIN'));
    render(<Harness />);
    expect(await screen.findByRole('heading', { name: 'Email' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'API keys' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Webhooks' })).not.toBeInTheDocument();
  });
});
