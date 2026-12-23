import type { SessionUser } from '@skillforge/shared';
import { useAuthStore } from './authStore';

export const API_BASE = '/api/v1';

export interface ApiErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface SessionResponse {
  accessToken: string;
  user: SessionUser;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  return isRecord(value) && isRecord(value.error) && typeof value.error.message === 'string';
}

async function parseBody(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  const body = await parseBody(res);
  if (isErrorBody(body)) {
    const { code, message, details } = body.error;
    return new ApiError(res.status, typeof code === 'string' ? code : 'ERROR', message, details);
  }
  return new ApiError(res.status, `HTTP_${res.status}`, res.statusText || 'Request failed');
}

let refreshInFlight: Promise<SessionResponse | null> | null = null;

/**
 * Exchange the HttpOnly refresh cookie for a new access token. Concurrent callers share one request.
 * Resolves to null (and clears the session) when the cookie is missing or expired.
 */
export function refreshSession(): Promise<SessionResponse | null> {
  if (!refreshInFlight) {
    refreshInFlight = withCrossTabLock(() => doRefresh()).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

/** Tabs take turns refreshing so they never present the same one-time refresh token together. */
function withCrossTabLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? (locks.request('sf-refresh', () => fn()) as Promise<T>) : fn();
}

/** Waits between refresh tries after a 429 when the server sends no Retry-After (about a minute in all). */
export const REFRESH_RATE_LIMIT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];
const MAX_RETRY_AFTER_MS = 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function retryAfterMs(res: Response, fallback: number): number {
  const seconds = Number(res.headers.get('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : fallback;
}

async function doRefresh(): Promise<SessionResponse | null> {
  let busy = 0;
  let limited = 0;
  try {
    for (;;) {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      // 409: many tabs or reloads used the same token at once; try again in a moment.
      if (res.status === 409 && busy < 2) {
        busy += 1;
        await sleep(300);
        continue;
      }
      // 429: too many refreshes from this network address (an office behind one address). The session is
      // still fine: wait and try again rather than signing the person out.
      if (res.status === 429 && limited < REFRESH_RATE_LIMIT_BACKOFF_MS.length) {
        await sleep(retryAfterMs(res, REFRESH_RATE_LIMIT_BACKOFF_MS[limited]!));
        limited += 1;
        continue;
      }
      if (!res.ok) {
        useAuthStore.getState().clear();
        return null;
      }
      const session = (await parseBody(res)) as SessionResponse;
      useAuthStore.getState().setSession(session.accessToken, session.user);
      return session;
    }
  } catch {
    useAuthStore.getState().clear();
    return null;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** Skip the refresh-and-retry dance (used by auth endpoints themselves). */
  noRetry?: boolean;
  /** Extra request headers, e.g. Accept for a file download. */
  headers?: Record<string, string>;
  /** Let the request finish after the page closes (small bodies only, such as a last SCORM commit). */
  keepalive?: boolean;
}

function buildUrl(path: string, query?: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') params.set(k, v);
  }
  const qs = params.toString();
  return `${API_BASE}${path}${qs ? `?${qs}` : ''}`;
}

async function send(path: string, opts: RequestOptions): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  const token = useAuthStore.getState().accessToken;
  if (token) headers.Authorization = `Bearer ${token}`;
  // A form (file upload) sets its own multipart content type and boundary.
  const isForm = typeof FormData !== 'undefined' && opts.body instanceof FormData;
  if (opts.body !== undefined && !isForm) headers['Content-Type'] = 'application/json';
  return fetch(buildUrl(path, opts.query), {
    method: opts.method ?? 'GET',
    headers,
    credentials: 'include',
    body: isForm ? (opts.body as FormData) : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
    ...(opts.keepalive ? { keepalive: true } : {}),
  });
}

/** JSON request against `/api/v1`. On a 401 it refreshes the session once and retries. */
export async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  let res = await send(path, opts);
  if (res.status === 401 && !opts.noRetry) {
    const session = await refreshSession();
    if (session) res = await send(path, opts);
  }
  if (!res.ok) throw await toApiError(res);
  return (await parseBody(res)) as T;
}

export const api = {
  get: <T>(path: string, query?: Record<string, string | undefined>, signal?: AbortSignal) =>
    apiRequest<T>(path, { query, signal }),
  post: <T>(path: string, body?: unknown, opts: Omit<RequestOptions, 'method' | 'body'> = {}) =>
    apiRequest<T>(path, { ...opts, method: 'POST', body }),
  put: <T>(path: string, body?: unknown) => apiRequest<T>(path, { method: 'PUT', body }),
  patch: <T>(path: string, body?: unknown) => apiRequest<T>(path, { method: 'PATCH', body }),
  delete: <T = void>(path: string) => apiRequest<T>(path, { method: 'DELETE' }),
};

/** Downloads a file from `/api/v1` with the session (refreshing once on a 401) and saves it in the browser. */
export async function downloadFile(path: string, fallbackName: string): Promise<void> {
  let res = await send(path, { headers: { Accept: '*/*' } });
  if (res.status === 401) {
    const session = await refreshSession();
    if (session) res = await send(path, { headers: { Accept: '*/*' } });
  }
  if (!res.ok) throw await toApiError(res);
  const blob = await res.blob();
  const disposition = res.headers.get('content-disposition') ?? '';
  const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
