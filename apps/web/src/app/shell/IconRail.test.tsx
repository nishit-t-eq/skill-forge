import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useAuthStore } from '@/lib/authStore';
import { useCan } from '@/lib/permissions';
import { makeUser } from '@/test/session';
import { IconRail } from './IconRail';

function renderRail() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <IconRail />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

function CanProbe() {
  return <span>{useCan('matrix:read') ? 'yes' : 'no'}</span>;
}

describe('useCan and the icon rail', () => {
  beforeEach(() => {
    useAuthStore.getState().clear();
    vi.stubGlobal('fetch', vi.fn(async () => json({ waiting: 0, overdue: 0 })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('useCan reflects the session permissions', () => {
    useAuthStore.getState().setSession('t', makeUser('EMPLOYEE'));
    const { rerender } = render(<CanProbe />);
    expect(screen.getByText('no')).toBeInTheDocument();
    act(() => useAuthStore.getState().setSession('t', makeUser('MANAGER')));
    rerender(<CanProbe />);
    expect(screen.getByText('yes')).toBeInTheDocument();
  });

  it('shows an employee only My Learning', () => {
    useAuthStore.getState().setSession('t', makeUser('EMPLOYEE'));
    renderRail();
    const links = screen.getAllByRole('link').map((a) => a.getAttribute('aria-label'));
    expect(links).toEqual(['My Learning']);
  });

  it('hides admin-only items from a manager', () => {
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    renderRail();
    expect(screen.getByRole('link', { name: 'Weekly Matrix Grid' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Certificates' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Users & Roles' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Content Studio' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Integrations & Retention' })).not.toBeInTheDocument();
  });

  it('shows every item to a super admin', () => {
    useAuthStore.getState().setSession('t', makeUser('SUPER_ADMIN'));
    renderRail();
    expect(screen.getAllByRole('link')).toHaveLength(12);
  });

  it('shows the number of reviews waiting on the Review item', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ waiting: 3, overdue: 1 })));
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    renderRail();
    expect(await screen.findByRole('link', { name: 'Review, 3 waiting' })).toHaveAttribute('href', '/reviews');
  });

  it('gives an auditor the review queue without a badge and no integrity settings', () => {
    useAuthStore.getState().setSession('t', makeUser('AUDITOR'));
    renderRail();
    expect(screen.getByRole('link', { name: 'Review' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Exam Integrity Settings' })).not.toBeInTheDocument();
  });
});
