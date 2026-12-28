import { summarizeWeek, weekDays, type WeeklyMatrixResponse } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { WeeklyMatrixPage } from './WeeklyMatrixPage';

const days = weekDays('2026-12-14');
const matrix: WeeklyMatrixResponse = {
  weekStart: '2026-12-14',
  days,
  holidays: [],
  trackerSyncOn: true,
  filters: { stacks: ['Engineering'], managers: [{ id: 'm1', fullName: 'Maya Manager' }] },
  rows: [
    {
      user: { id: 'u1', fullName: 'Ravi Kumar', email: 'ravi@skillforge.test', techStack: 'Engineering', resourceModel: 'BENCH' },
      manager: { id: 'm1', fullName: 'Maya Manager' },
      days: days.map((date, i) => ({
        date,
        blocks: i === 0 ? [{ kind: 'LEARNING' as const, title: 'React Basics', hours: 4 }] : [],
        capacityHours: 8,
        holiday: null,
        freeHours: i === 0 ? 4 : 8,
        overbookedHours: 0,
      })),
      summary: summarizeWeek(days.map((_, i) => ({ capacityHours: 8, blocks: i === 0 ? [{ kind: 'LEARNING' as const, hours: 4 }] : [] }))),
      hasOverdue: false,
    },
  ],
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('WeeklyMatrixPage', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => (String(input).startsWith('/api/v1/bundles') ? json([]) : json(matrix))),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('renders the requested week and opens the assign drawer with the employee preselected', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/matrix?week=2026-12-16']}>
          <WeeklyMatrixPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText('Dec 14 – Dec 18, 2026')).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Weekly schedule per employee' });
    expect(within(table).getByText('Ravi Kumar')).toBeInTheDocument();
    expect(within(table).getAllByText('Bench', { selector: 'span.italic' })).toHaveLength(4);
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain('weekStart=2026-12-14');

    fireEvent.click(within(table).getByRole('button', { name: 'Assign a bundle to Ravi Kumar' }));
    const dialog = await screen.findByRole('dialog', { name: 'Assign Bundle' });
    expect(within(dialog).getByRole('checkbox', { name: /Ravi Kumar/ })).toBeChecked();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('exports the current week and filters from the toolbar menu, by keyboard', async () => {
    const createObjectURL = vi.fn(() => 'blob:x');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    vi.mocked(fetch).mockImplementation(async (input) =>
      String(input).includes('/export')
        ? new Response('x', { status: 200, headers: { 'Content-Disposition': 'attachment; filename="weekly-matrix-2026-12-14-to-2026-12-18.xlsx"' } })
        : json(matrix),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/matrix?week=2026-12-16&stack=Engineering']}>
          <WeeklyMatrixPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole('table', { name: 'Weekly schedule per employee' });
    const button = screen.getByRole('button', { name: 'Export' });
    button.focus();
    await userEvent.keyboard('{ArrowDown}');
    const menu = screen.getByRole('menu', { name: 'Export' });
    expect(within(menu).getByRole('menuitem', { name: 'CSV file' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalled());
    const call = vi.mocked(fetch).mock.calls.find(([u]) => String(u).includes('/export'));
    expect(String(call?.[0])).toBe('/api/v1/reports/weekly-matrix/export?weekStart=2026-12-14&stack=Engineering&status=ALL&format=xlsx');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it('has no Export button without the export permission', async () => {
    const manager = makeUser('MANAGER');
    useAuthStore.getState().setSession('tok', { ...manager, permissions: manager.permissions.filter((p) => p !== 'report:export') });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/matrix']}>
          <WeeklyMatrixPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole('table', { name: 'Weekly schedule per employee' });
    expect(screen.queryByRole('button', { name: 'Export' })).not.toBeInTheDocument();
  });
});
