import type { DeletedBundleItem, DeletedCourseItem } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { DeletedItemsPage } from './DeletedItemsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const courses: DeletedCourseItem[] = [
  { id: 'c1', title: 'Secure coding basics', deletedAt: '2026-12-01T09:00:00Z', publishedVersions: 2, purgedFiles: [] },
  { id: 'c2', title: 'Old onboarding', deletedAt: '2026-10-01T09:00:00Z', publishedVersions: 0, purgedFiles: ['intro.mp4'] },
];
const bundles: DeletedBundleItem[] = [{ id: 'b1', title: 'Starter pack', deletedAt: '2026-11-01T09:00:00Z', courseCount: 3 }];

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <DeletedItemsPage />
      <Toaster />
    </QueryClientProvider>
  );
}

describe('Archived / Deleted', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists deleted courses and bundles, blocks courses with purged files and restores after a confirm', async () => {
    useAuthStore.getState().setSession('tok', makeUser('LND_ADMIN'));
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (init?.method === 'POST') return json({});
        if (url.endsWith('/courses/deleted')) return json(courses);
        if (url.endsWith('/bundles/deleted')) return json(bundles);
        return json([]);
      }),
    );
    render(<Harness />);
    const courseTable = await screen.findByRole('region', { name: 'Deleted courses' });
    expect(await within(courseTable).findByText('Secure coding basics')).toBeInTheDocument();
    expect(within(courseTable).getByText(/Cannot be restored: files removed for good \(intro\.mp4\)/)).toBeInTheDocument();
    expect(within(courseTable).getByRole('button', { name: 'Restore Old onboarding' })).toBeDisabled();
    expect(await screen.findByText('Starter pack')).toBeInTheDocument();

    await userEvent.click(within(courseTable).getByRole('button', { name: 'Restore Secure coding basics' }));
    expect(screen.getByText(/It is not put back into the bundles/)).toBeInTheDocument();
    expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('“Secure coding basics” is back in Courses.')).toBeInTheDocument();
    expect(calls).toContain('POST /api/v1/courses/c1/restore');
  });

  it('shows only what the person may restore', async () => {
    useAuthStore.getState().setSession('tok', makeUser('MANAGER'));
    vi.stubGlobal('fetch', vi.fn(async () => json([])));
    render(<Harness />);
    expect(screen.queryByRole('region', { name: 'Deleted courses' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Deleted bundles' })).not.toBeInTheDocument();
  });
});
