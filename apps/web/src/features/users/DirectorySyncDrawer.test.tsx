import type { DirectorySyncApplyResult, DirectorySyncOverview, DirectorySyncPreview } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { PeoplePage } from './PeoplePage';
import { asPeoplePage } from './testPeople';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const preview: DirectorySyncPreview = {
  runId: '01a00000-0000-7000-8000-000000000001',
  trigger: 'MANUAL',
  startedAt: '2026-12-21T09:00:00.000Z',
  previewToken: 'b'.repeat(64),
  counts: { total: 3, new: 1, update: 1, unchanged: 0, error: 1, missing: 1, offboard: 0 },
  rows: [
    { email: 'zoe.hart@skillforge.test', fullName: 'ZOE HART', orgUnitPath: '/Engineering', action: 'NEW', changes: [{ field: 'fullName', label: 'Name', from: null, to: 'ZOE HART' }], errors: [], warnings: [] },
    { email: 'ravi@skillforge.test', fullName: 'RAVI KUMAR SHAH', orgUnitPath: '/Engineering', action: 'UPDATE', changes: [{ field: 'jobTitle', label: 'Job title', from: 'Software Engineer', to: 'Senior Software Engineer' }], errors: [], warnings: [] },
    { email: 'gone@skillforge.test', fullName: 'GONE', orgUnitPath: '/Guests', action: 'ERROR', changes: [], errors: ['This email belongs to a deleted account, so it cannot be imported.'], warnings: [] },
  ],
  leavers: [{ userId: 'u-omar', email: 'omar@skillforge.test', fullName: 'OMAR FARUK', reason: 'NOT_IN_DIRECTORY', action: 'LIST_ONLY' }],
  unlinkedOrgUnits: [{ orgUnitPath: '/Guests', people: 1 }],
};

const overview = (over: Partial<DirectorySyncOverview> = {}): DirectorySyncOverview => ({
  state: 'on',
  problems: [],
  settings: { domain: 'skillforge.test', orgUnits: [], offboardMissing: false, autoApply: false, nightlyHourUtc: 2 },
  runs: [{ id: preview.runId, trigger: 'MANUAL', status: 'PREVIEWED', startedAt: preview.startedAt, startedBy: 'HELENA BROOKS', appliedAt: null, appliedBy: null, counts: preview.counts, error: null }],
  pending: preview,
  departments: [{ id: '01a00000-0000-7000-8000-0000000000d1', name: 'Engineering', orgUnitPath: '/Engineering' }],
  ...over,
});

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <PeoplePage />
      <Toaster />
    </QueryClientProvider>
  );
}

function setup(body: DirectorySyncOverview) {
  const sent: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') sent.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.includes('/directory-sync/apply')) return json({ runId: preview.runId, created: 1, updated: 1, offboarded: 0, skipped: 1 } satisfies DirectorySyncApplyResult);
      if (url.includes('/directory-sync/org-units')) return json(body.departments);
      if (url.includes('/directory-sync/preview')) return json(preview);
      if (url.includes('/directory-sync')) return json(body);
      if (url.includes('/people')) return json(asPeoplePage([]));
      return json([]);
    }),
  );
  render(<Harness />);
  return sent;
}

async function open() {
  await userEvent.click(await screen.findByRole('button', { name: /Directory sync/ }));
  return screen.getByRole('dialog', { name: 'Google Directory sync' });
}

describe('Google Directory sync panel', () => {
  beforeEach(() => useAuthStore.getState().setSession('t', makeUser('SUPER_ADMIN')));
  afterEach(() => vi.unstubAllGlobals());

  it('is offered only to people who manage users', async () => {
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    setup(overview());
    await screen.findByText('No one matches');
    expect(screen.queryByRole('button', { name: /Directory sync/ })).not.toBeInTheDocument();
  });

  it('says when the sync is off, with no Sync now button', async () => {
    setup(overview({ state: 'off', pending: null, runs: [] }));
    const dialog = await open();
    expect(await within(dialog).findByText('Off')).toBeInTheDocument();
    expect(within(dialog).getByText(/A server admin can turn it on/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /Sync now/ })).not.toBeInTheDocument();
  });

  it('shows the waiting preview with leavers and skipped rows, and applies it', async () => {
    const sent = setup(overview());
    const dialog = await open();
    expect(await within(dialog).findByText(/listed only, never offboarded/)).toBeInTheDocument();
    expect(within(dialog).getByText(/OMAR FARUK/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Skipped (1)' }));
    expect(within(dialog).getByText(/deleted account/)).toBeInTheDocument();
    expect(within(dialog).queryByText('ZOE HART')).not.toBeInTheDocument();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply 2 changes' }));
    expect(await within(dialog).findByText('Sync applied')).toBeInTheDocument();
    expect(sent.find((s) => s.url.endsWith('/directory-sync/apply'))!.body).toEqual({ runId: preview.runId, previewToken: 'b'.repeat(64) });
  });

  it('runs Sync now and links an org unit to a department', async () => {
    const sent = setup(overview());
    const dialog = await open();
    await userEvent.click(await within(dialog).findByRole('button', { name: /Sync now/ }));
    await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: /Guests/ }), 'Engineering (linked to /Engineering)');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link /Guests' }));
    expect(await screen.findByText('/Guests is now linked.')).toBeInTheDocument();
    expect(sent.map((s) => s.url.split('/api/v1')[1])).toEqual(['/directory-sync/preview', '/directory-sync/org-units']);
    expect(sent[1]!.body).toEqual({ orgUnitPath: '/Guests', departmentId: '01a00000-0000-7000-8000-0000000000d1' });
  });
});
