import { addDays, mondayOf, type ReportPreview } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { visibleNavItems } from '@/app/navItems';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { todayIso } from '@/lib/formatters';
import { makeUser } from '@/test/session';
import { ReportsPage } from './ReportsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const options = { stacks: ['Engineering'], departments: [{ id: 'd1', name: 'Engineering' }], managers: [{ id: 'm1', fullName: 'MARCUS REID' }], courses: [] };

const progress: ReportPreview = {
  report: 'employee-progress',
  title: 'Employee progress',
  columns: [
    { key: 'employee', label: 'Employee', kind: 'text' },
    { key: 'course', label: 'Course', kind: 'text' },
    { key: 'progressPct', label: 'Progress %', kind: 'percent' },
    { key: 'bestScore', label: 'Best score %', kind: 'percent' },
    { key: 'dueDate', label: 'Due date', kind: 'date' },
    { key: 'daysOverdue', label: 'Days overdue', kind: 'number' },
  ],
  rows: [{ employee: 'NINA PETROVA', course: 'Security Awareness', progressPct: 30, bestScore: null, dueDate: '2026-12-11', daysOverdue: 7 }],
  total: 120,
  help: ['One row for each employee and course they are assigned.'],
  options,
};

const bench: ReportPreview = {
  report: 'bench-utilization',
  title: 'Bench utilization',
  columns: [
    { key: 'employee', label: 'Employee', kind: 'text' },
    { key: 'trainingScheduledHours', label: 'Training hours scheduled', kind: 'hours' },
    { key: 'utilizationPct', label: 'Utilization %', kind: 'percent' },
  ],
  rows: [{ employee: 'OMAR FARUK', trainingScheduledHours: 20, utilizationPct: 50 }],
  total: 1,
  help: ['Bench hours available = working hours minus project hours.'],
  options,
  unassigned: [{ id: 'u2', fullName: 'NINA PETROVA', stack: 'Engineering', benchHours: 40 }],
};

function renderPage(handler: (url: string) => Response, path = '/reports'): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => handler(String(url)));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui: ReactNode = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ReportsPage />
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>
  );
  render(ui);
  return fetchMock;
}

const route = (url: string) => (url.includes('/reports/bench-utilization') ? json(bench) : json(progress));

afterEach(() => {
  vi.unstubAllGlobals();
  useAuthStore.getState().clear();
});

describe('Reports page', () => {
  it('is not offered to learners', () => {
    expect(visibleNavItems(makeUser('EMPLOYEE').permissions).map((n) => n.key)).not.toContain('reports');
    expect(visibleNavItems(makeUser('MANAGER').permissions).map((n) => n.key)).toContain('reports');
  });

  it('shows one tab per report the person may see', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    renderPage(route);
    const tabs = within(screen.getByRole('tablist', { name: 'Reports' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Employee progress', 'Bench utilization', 'Course effectiveness', 'Certificate register']);
    useAuthStore.getState().setSession('tok', makeUser('AUDITOR'));
    expect(await screen.findByRole('tab', { name: 'Audit log' })).toBeInTheDocument();
  });

  it('previews the first rows in an accessible table, in the app formats', async () => {
    useAuthStore.getState().setSession('tok', makeUser('LND_ADMIN'));
    renderPage(route);
    const table = await screen.findByRole('table', { name: 'Employee progress, first 1 of 120 rows' });
    const row = within(table).getAllByRole('row')[1]!;
    expect(within(row).getByRole('rowheader')).toHaveTextContent('NINA PETROVA');
    expect(row).toHaveTextContent('30%');
    expect(row).toHaveTextContent('—');
    expect(row).toHaveTextContent('Dec 11, 2026');
    expect(screen.getByText('Showing the first 1 of 120 rows. Downloads include every row.')).toBeInTheDocument();
    expect(screen.getByText('One row for each employee and course they are assigned.')).toBeInTheDocument();
  });

  it('moves between tabs with the arrow keys and starts bench utilization on this week', async () => {
    useAuthStore.getState().setSession('tok', makeUser('LND_ADMIN'));
    const fetchMock = renderPage(route);
    await screen.findByRole('table');
    screen.getByRole('tab', { name: 'Employee progress' }).focus();
    await userEvent.keyboard('{ArrowRight}');
    const benchTab = screen.getByRole('tab', { name: 'Bench utilization' });
    expect(benchTab).toHaveAttribute('aria-selected', 'true');
    expect(benchTab).toHaveFocus();
    expect(await screen.findByText('OMAR FARUK')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Bench time with nothing assigned (1)' })).toBeInTheDocument();
    expect(screen.getByText('NINA PETROVA')).toBeInTheDocument();
    const monday = mondayOf(todayIso());
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes(`/reports/bench-utilization?from=${monday}&to=${addDays(monday, 4)}`))).toBe(true);
    expect(screen.getByRole('row', { name: /OMAR FARUK/ })).toHaveTextContent('20h');
  });

  it('downloads with the current filters, and explains when the export is too large', async () => {
    useAuthStore.getState().setSession('tok', makeUser('LND_ADMIN'));
    const fetchMock = renderPage((url) =>
      url.includes('/export')
        ? json({ error: { code: 'EXPORT_TOO_LARGE', message: 'This export has 63,000 rows. One file can hold at most 50,000. Narrow the dates or filters and try again.' } }, 422)
        : route(url),
    );
    await screen.findByRole('table');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'OVERDUE');
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('status=OVERDUE'))).toBe(true));
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(await screen.findByText(/This export has 63,000 rows/)).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([u]) => String(u).includes('/export'));
    expect(String(call?.[0])).toBe('/api/v1/reports/employee-progress/export?status=OVERDUE&format=csv');
  });

  it('hides downloads from people without the export permission', async () => {
    const auditor = makeUser('AUDITOR');
    useAuthStore.getState().setSession('tok', { ...auditor, permissions: auditor.permissions.filter((p) => p !== 'report:export') });
    renderPage(route);
    await screen.findByRole('table');
    expect(screen.queryByRole('button', { name: 'Download CSV' })).not.toBeInTheDocument();
  });
});
