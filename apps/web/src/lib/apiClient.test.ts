import { makeUser } from '@/test/session';
import { api, ApiError, REFRESH_RATE_LIMIT_BACKOFF_MS } from './apiClient';
import { useAuthStore } from './authStore';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function authHeader(init: RequestInit | undefined): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.Authorization;
}

describe('apiClient', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    useAuthStore.getState().setSession('old-token', makeUser('MANAGER'));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('refreshes once on 401 and retries with the new token', async () => {
    const user = makeUser('MANAGER');
    fetchMock
      .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }))
      .mockResolvedValueOnce(json(200, { accessToken: 'new-token', user }))
      .mockResolvedValueOnce(json(200, [{ id: 'b1' }]));

    const result = await api.get<{ id: string }[]>('/bundles');

    expect(result).toEqual([{ id: 'b1' }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [first, refresh, retry] = fetchMock.mock.calls;
    expect(first?.[0]).toBe('/api/v1/bundles');
    expect(authHeader(first?.[1])).toBe('Bearer old-token');
    expect(refresh?.[0]).toBe('/api/v1/auth/refresh');
    expect(refresh?.[1]?.method).toBe('POST');
    expect(refresh?.[1]?.credentials).toBe('include');
    expect(authHeader(retry?.[1])).toBe('Bearer new-token');
    expect(useAuthStore.getState().accessToken).toBe('new-token');
  });

  it('renews the session once when access was revoked (roles changed) and keeps the person signed in with the new roles', async () => {
    const demoted = makeUser('EMPLOYEE');
    fetchMock
      .mockResolvedValueOnce(json(401, { error: { code: 'SESSION_REVOKED', message: 'Your access has changed. Please sign in again.' } }))
      .mockResolvedValueOnce(json(200, { accessToken: 'new-token', user: demoted }))
      .mockResolvedValueOnce(json(403, { error: { code: 'FORBIDDEN', message: 'Forbidden' } }));

    await expect(api.get('/matrix/weekly')).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/v1/auth/refresh');
    expect(useAuthStore.getState()).toMatchObject({ status: 'authenticated', accessToken: 'new-token', user: { roles: ['EMPLOYEE'] } });
  });

  it('signs a leaver out: access revoked and the session cannot be renewed', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, { error: { code: 'SESSION_REVOKED', message: 'Your access has changed.' } }))
      .mockResolvedValueOnce(json(401, { error: { code: 'ACCOUNT_INACTIVE', message: 'This account is not active.' } }));

    await expect(api.get('/me/assignments')).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(useAuthStore.getState().status).toBe('anonymous');
  });

  it('does not loop: a second 401 after refresh surfaces as an ApiError', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }))
      .mockResolvedValueOnce(json(200, { accessToken: 'new-token', user: makeUser('MANAGER') }))
      .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'still no' } }));

    await expect(api.get('/bundles')).rejects.toMatchObject({ status: 401, message: 'still no' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('clears the session when refresh fails', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }))
      .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'no cookie' } }));

    await expect(api.get('/bundles')).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(useAuthStore.getState().status).toBe('anonymous');
  });

  it('treats a 429 on refresh as "try again shortly", not as signed out', async () => {
    vi.useFakeTimers();
    try {
      const user = makeUser('MANAGER');
      fetchMock
        .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }))
        .mockResolvedValueOnce(json(429, { error: { code: 'RATE_LIMITED', message: 'Too many attempts.' } }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Too many attempts.' } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '3' },
          }),
        )
        .mockResolvedValueOnce(json(200, { accessToken: 'new-token', user }))
        .mockResolvedValueOnce(json(200, [{ id: 'b1' }]));

      const pending = api.get<{ id: string }[]>('/bundles');
      await vi.advanceTimersByTimeAsync(REFRESH_RATE_LIMIT_BACKOFF_MS[0]!);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(useAuthStore.getState().status).toBe('authenticated');
      // The second 429 says Retry-After: 3 seconds.
      await vi.advanceTimersByTimeAsync(2999);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([{ id: 'b1' }]);
      expect(useAuthStore.getState().accessToken).toBe('new-token');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up only after about a minute of 429s on refresh', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }));
      fetchMock.mockImplementation(async () => json(429, { error: { code: 'RATE_LIMITED', message: 'Too many attempts.' } }));
      const pending = api.get('/bundles').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(useAuthStore.getState().status).toBe('authenticated');
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await pending).toBeInstanceOf(ApiError);
      expect(fetchMock).toHaveBeenCalledTimes(2 + REFRESH_RATE_LIMIT_BACKOFF_MS.length);
      expect(useAuthStore.getState().status).toBe('anonymous');
    } finally {
      vi.useRealTimers();
    }
  });

  it('parses the error envelope including details', async () => {
    fetchMock.mockResolvedValueOnce(
      json(422, { error: { code: 'CAPACITY_EXCEEDED', message: 'Not enough hours', details: { userId: 'u1', date: '2026-12-15', freeHours: 1 } } }),
    );
    const err = await api.post('/assignments', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 422, code: 'CAPACITY_EXCEEDED', details: { freeHours: 1 } });
  });
});
