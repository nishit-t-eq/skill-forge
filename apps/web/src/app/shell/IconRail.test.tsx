import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useAuthStore } from '@/lib/authStore';
import { useCan } from '@/lib/permissions';
import { makeUser } from '@/test/session';
import { IconRail } from './IconRail';

function renderRail() {
  return render(
    <MemoryRouter>
      <IconRail />
    </MemoryRouter>,
  );
}

function CanProbe() {
  return <span>{useCan('matrix:read') ? 'yes' : 'no'}</span>;
}

describe('useCan and the icon rail', () => {
  beforeEach(() => useAuthStore.getState().clear());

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
    expect(screen.getByRole('link', { name: 'Review & Grading Queue' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Certificates' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Users & Roles' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Content Studio' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Integrations & Retention' })).not.toBeInTheDocument();
  });

  it('shows every item to a super admin', () => {
    useAuthStore.getState().setSession('t', makeUser('SUPER_ADMIN'));
    renderRail();
    expect(screen.getAllByRole('link')).toHaveLength(11);
  });
});
