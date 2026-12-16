import { makeUser } from '@/test/session';
import { api, ApiError } from './apiClient';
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

  it('parses the error envelope including details', async () => {
    fetchMock.mockResolvedValueOnce(
      json(422, { error: { code: 'CAPACITY_EXCEEDED', message: 'Not enough hours', details: { userId: 'u1', date: '2026-12-15', freeHours: 1 } } }),
    );
    const err = await api.post('/assignments', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 422, code: 'CAPACITY_EXCEEDED', details: { freeHours: 1 } });
  });
});
