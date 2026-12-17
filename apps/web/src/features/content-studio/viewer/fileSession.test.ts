import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@skillforge/shared';
import { useAuthStore } from '@/lib/authStore';

const post = vi.fn(async () => undefined);
vi.mock('@/lib/apiClient', () => ({ api: { post }, API_BASE: '/api/v1', refreshSession: vi.fn() }));

const { ensureFileSession, resetFileSession } = await import('./fileSession');

const signIn = (id: string) => useAuthStore.getState().setSession('token', { id } as SessionUser);

describe('ensureFileSession', () => {
  afterEach(() => {
    resetFileSession();
    useAuthStore.getState().clear();
    post.mockClear();
  });

  it('reuses the viewing cookie for the same user', async () => {
    signIn('user-a');
    await ensureFileSession();
    await ensureFileSession();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('asks again when a different user signs in, so files are never read as the previous user', async () => {
    signIn('user-a');
    await ensureFileSession();
    signIn('user-b');
    await ensureFileSession();
    expect(post).toHaveBeenCalledTimes(2);
  });
});
