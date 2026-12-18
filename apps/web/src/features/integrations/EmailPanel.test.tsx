import type { EmailStatusResponse } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { IntegrationsPage } from './IntegrationsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const off: EmailStatusResponse = {
  enabled: false,
  settings: { host: null, port: 587, secure: false, from: null, signsIn: false, maxPerMinute: 20 },
  last7Days: { PENDING: 0, SENT: 0, FAILED: 0, SKIPPED: 1 },
  recent: [
    {
      id: 'n1',
      template: 'ASSIGNMENT_CREATED',
      status: 'SKIPPED',
      skipReason: 'EMAIL_OFF',
      recipient: { id: 'u1', fullName: 'NINA PETROVA', email: 'nina@skillforge.test' },
      tries: 0,
      lastError: null,
      createdAt: '2026-12-18T09:00:00Z',
      sentAt: null,
    },
  ],
};

const on: EmailStatusResponse = {
  ...off,
  enabled: true,
  settings: { host: 'smtp-relay.skillforge.test', port: 587, secure: false, from: 'SkillForge <skillforge@skillforge.test>', signsIn: false, maxPerMinute: 20 },
  recent: [
    { ...off.recent[0]!, id: 'n2', template: 'OVERDUE', status: 'FAILED', skipReason: null, tries: 5, lastError: 'EAUTH 535 Authentication failed' },
  ],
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

describe('Email panel', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('explains that email is off, shows skipped emails, and cannot send a test', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(off)));
    render(<Harness />);
    expect(await screen.findByText(/Email is off, so nothing is sent/)).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();
    const row = screen.getByRole('row', { name: /NINA PETROVA/ });
    expect(within(row).getByText('New training assigned')).toBeInTheDocument();
    expect(within(row).getByText('Skipped')).toBeInTheDocument();
    expect(within(row).getByText('Email is off')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send test email to me' })).toBeDisabled();
  });

  it('shows the settings without secrets, failures with their reason, and sends a test email', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (init?.method === 'POST') return json({ status: 'SENT', to: 'admin@skillforge.test', error: null });
        return json(on);
      }),
    );
    render(<Harness />);
    expect(await screen.findByText('smtp-relay.skillforge.test:587')).toBeInTheDocument();
    expect(screen.getByText('No (allowed by IP address)')).toBeInTheDocument();
    expect(screen.getByText('EAUTH 535 Authentication failed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Send test email to me' }));
    expect(await screen.findByText('Test email sent to admin@skillforge.test. Check that it arrived.')).toBeInTheDocument();
    expect(calls.some((c) => c.startsWith('POST') && c.endsWith('/api/v1/admin/email/test'))).toBe(true);
  });
});
