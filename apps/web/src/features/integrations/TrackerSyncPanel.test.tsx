import type { MatrixDay, TrackerSyncOverview } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { DayExtras } from '../weekly-matrix/ResourceRow';
import { TrackerSyncPanel } from './TrackerSyncPanel';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const base: TrackerSyncOverview = {
  settings: {
    sync: 'on',
    signIn: 'on',
    problems: [],
    address: 'http://127.0.0.1:5000/api',
    keySet: true,
    emailDomain: 'skillforge.test',
    nearMinutes: 5,
    fullMinutes: 60,
    weeksBack: 1,
    weeksAhead: 8,
    backfillFrom: '2026-01-01',
    countedStatuses: ['active', 'pipeline'],
  },
  state: {
    paused: false,
    pausedAt: null,
    holidaysAdoptedAt: null,
    keyRefusedAt: null,
    retryAfter: null,
    backfill: null,
    lastSuccessAt: '2026-12-16T09:55:00Z',
    consecutiveFailures: 0,
    failing: false,
    heldBack: true,
    brakeOverride: null,
    backfillStopped: false,
  },
  runs: [
    {
      id: 'r1',
      kind: 'NEAR',
      windowFrom: '2026-12-14',
      windowTo: '2026-12-27',
      status: 'BRAKED',
      startedAt: '2026-12-16T09:55:00Z',
      finishedAt: '2026-12-16T09:55:02Z',
      startedBy: null,
      counts: { matched: 2 },
      problemCount: 0,
      error: 'Safety brake: The tracker answered with no active people.',
      brakeKind: 'PEOPLE',
    },
  ],
  problems: [
    {
      kind: 'UNMATCHED_TRACKER_PERSON',
      email: 'newhire@skillforge.test',
      name: 'NEW HIRE',
      date: null,
      detail: 'Active in the tracker',
    },
  ],
  holidayComparison: {
    trackerOnly: [{ date: '2026-12-24', name: 'Christmas Eve' }],
    skillforgeOnly: [],
    differentName: [],
  },
  localAccounts: [{ id: 'u1', fullName: 'VERA KOVAC', email: 'admin@skillforge.test' }],
  linkChanges: [],
};

function Harness() {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return (
    <QueryClientProvider client={client}>
      <TrackerSyncPanel />
      <Toaster />
    </QueryClientProvider>
  );
}

describe('Resource tracker panel', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the state, runs, problems, holiday differences and local accounts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(base)),
    );
    render(<Harness />);
    expect((await screen.findAllByText('Held back')).length).toBe(2);
    expect(screen.getByText(/held back by the safety brake \(far fewer people\)/)).toBeInTheDocument();
    expect(screen.getByText(/Safety brake/)).toBeInTheDocument();
    expect(screen.getAllByText(/In the tracker, no SkillForge account/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Only in the tracker: 2026-12-24 Christmas Eve/)).toBeInTheDocument();
    expect(screen.getByText('VERA KOVAC')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'I checked the tracker: apply once' })).toBeInTheDocument();
  });

  it('offers no override when nothing is held back, and says when the last run failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          ...base,
          state: { ...base.state, heldBack: false },
          runs: [{ ...base.runs[0], status: 'FAILED', brakeKind: null, error: 'The tracker answered with an error (503).' }],
          problems: [],
        }),
      ),
    );
    render(<Harness />);
    expect(await screen.findByText(/failed before it could compare anything/)).toBeInTheDocument();
    expect(screen.queryByText('No problems in the last run.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /apply once/ })).not.toBeInTheDocument();
  });

  it('confirms a changed tracker link', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Response(null, { status: 204 }) : json({
        ...base,
        linkChanges: [{ userId: 'u9', fullName: 'SOFIA REYES', email: 'sofia@skillforge.test', trackerPersonId: 41, pendingTrackerPersonId: 77 }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<Harness />);
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm the new tracker person for SOFIA REYES' }));
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).endsWith('/tracker-sync/confirm-link') && i?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ userId: 'u9', trackerPersonId: 77 });
  });

  it('marks an account local and shows its temporary password once', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT'
        ? json({ local: true, temporaryPassword: 'Temp-Pass-1234', expiresAt: '2026-12-17T10:00:00Z' })
        : json(base),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<Harness />);
    await userEvent.type(await screen.findByLabelText('Email of a person to mark as local'), 'kiran@skillforge.test');
    expect(screen.getByLabelText('Give a temporary password')).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Mark as local' }));
    expect(await screen.findByText('Temp-Pass-1234')).toBeInTheDocument();
    const put = fetchMock.mock.calls.find(([, i]) => i?.method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ email: 'kiran@skillforge.test', local: true, issueTemporaryPassword: true });
  });

  it('starts Sync now and shows the server message when a run is already going', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'POST' && String(url).endsWith('/sync-now')
        ? json(
            {
              error: {
                code: 'SYNC_RUNNING',
                message: 'A sync is running right now. Wait a minute and look again.',
              },
            },
            409,
          )
        : json(base),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<Harness />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
    expect(await screen.findByText('A sync is running right now. Wait a minute and look again.')).toHaveAttribute('role', 'alert');
  });

  it('is hidden for a company the tracker does not belong to', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { code: 'NOT_FOUND', message: 'Resource tracker sync not found' } }, 404)));
    const { container } = render(<Harness />);
    await vi.waitFor(() => expect(container.querySelector('#tracker-sync-title')).toBeNull());
    expect(screen.queryByText('Could not load the resource tracker sync')).not.toBeInTheDocument();
  });

  it('explains how to turn it on when it is off', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          ...base,
          settings: { ...base.settings, sync: 'off', signIn: 'off', keySet: false },
        }),
      ),
    );
    render(<Harness />);
    expect(await screen.findByText('Off')).toBeInTheDocument();
    expect(screen.getByText(/TRACKER_SYNC=on/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument();
  });
});

describe('Weekly Matrix tracker markers', () => {
  it('shows leave and bookings that leave the time free', () => {
    const day: MatrixDay = {
      date: '2026-12-16',
      blocks: [],
      capacityHours: 4,
      freeHours: 4,
      overbookedHours: 0,
      holiday: null,
      leave: { portion: 'HALF' },
      markers: [{ kind: 'HELD', title: 'Delta', hours: 8, note: 'Held until 2027-01-08' }],
    } as MatrixDay;
    render(<DayExtras day={day} />);
    expect(screen.getByText('Half-day leave')).toBeInTheDocument();
    expect(screen.getByText(/Delta · 8 h · Held until 2027-01-08/)).toBeInTheDocument();
  });
});
