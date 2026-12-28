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
    brakeOverride: false,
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
    expect(await screen.findByText('Held back')).toBeInTheDocument();
    expect(screen.getAllByText('On').length).toBeGreaterThan(0);
    expect(screen.getByText('Held back')).toBeInTheDocument();
    expect(screen.getByText(/Safety brake/)).toBeInTheDocument();
    expect(screen.getAllByText(/In the tracker, no SkillForge account/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Only in the tracker: 2026-12-24 Christmas Eve/)).toBeInTheDocument();
    expect(screen.getByText('VERA KOVAC')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply next Sync now anyway' })).toBeInTheDocument();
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
    expect(await screen.findByRole('alert')).toHaveTextContent('A sync is running right now');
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
