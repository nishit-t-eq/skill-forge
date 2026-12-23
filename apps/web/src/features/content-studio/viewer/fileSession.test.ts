import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoleCode } from '@skillforge/shared';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';

const post = vi.fn(async () => undefined);
vi.mock('@/lib/apiClient', () => ({ api: { post }, API_BASE: '/api/v1', refreshSession: vi.fn() }));

const { ensureFileSession, resetFileSession } = await import('./fileSession');

const signIn = (id: string, role: RoleCode = 'EMPLOYEE') => useAuthStore.getState().setSession('token', makeUser(role, { id }));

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

  it('asks again after a role change, since the server ended the old viewing cookie', async () => {
    signIn('user-a', 'MANAGER');
    await ensureFileSession();
    signIn('user-a', 'EMPLOYEE');
    await ensureFileSession();
    expect(post).toHaveBeenCalledTimes(2);
  });
});
