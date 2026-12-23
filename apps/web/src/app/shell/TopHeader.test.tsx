import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { moduleTypeMeta } from '@/components/ModuleTypeIcon';
import { useAuthStore } from '@/lib/authStore';
import { roleLabel } from '@/lib/permissions';
import { makeUser } from '@/test/session';
import { TopHeader } from './TopHeader';

function renderHeader() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <TopHeader title="My Learning" onLogout={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('top header role pill', () => {
  afterEach(() => useAuthStore.getState().clear());

  it('shows the role as people read it, not the code in capitals', () => {
    useAuthStore.getState().setSession('t', makeUser('LND_ADMIN'));
    renderHeader();
    expect(screen.getByText('L&D Admin')).toBeInTheDocument();
    expect(screen.queryByText('L&D ADMIN')).not.toBeInTheDocument();
  });

  it('labels every role readably', () => {
    expect(roleLabel('EMPLOYEE')).toBe('Employee');
    expect(roleLabel('SUPER_ADMIN')).toBe('Super Admin');
    expect(roleLabel('AUDITOR')).toBe('Auditor');
    expect(roleLabel(null)).toBe('User');
  });
});

describe('module type names', () => {
  it('calls a homework course "Homework", as Content Studio does', () => {
    expect(moduleTypeMeta('HOMEWORK_HELPER').label).toBe('Homework');
  });
});
