import { api, API_BASE, refreshSession } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';

/** The server's viewing cookie lasts one hour; renew it well before that. */
const RENEW_AFTER_MS = 40 * 60 * 1000;
let session: { at: number; key: string; ready: Promise<void> } | null = null;

/**
 * Video, image and download links cannot send the Bearer header, so the server sets a short-lived
 * viewing cookie that works only for file reads (ADR-011). Call this before rendering such an element.
 */
export function ensureFileSession(): Promise<void> {
  // The cookie carries the identity and permissions of whoever asked for it: after a sign-out and a
  // different sign-in in the same tab, or a role change (the server ends the old cookie at once), ask
  // again so files are never read with the previous identity or rights.
  const user = useAuthStore.getState().user;
  const key = user ? `${user.id}|${[...user.permissions].sort().join(',')}` : '';
  if (!session || session.key !== key || Date.now() - session.at > RENEW_AFTER_MS) {
    const ready = api.post<void>('/assets/file-session').catch((err: unknown) => {
      session = null;
      throw err;
    });
    session = { at: Date.now(), key, ready };
  }
  return session.ready;
}

export const assetFileUrl = (id: string) => `${API_BASE}/assets/${id}/file`;

/** Reads a text file (Markdown) with the normal Bearer token, refreshing the session once on 401. */
export async function fetchAssetText(id: string, signal?: AbortSignal): Promise<string> {
  const get = () => {
    const token = useAuthStore.getState().accessToken;
    return fetch(assetFileUrl(id), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'include',
      signal,
    });
  };
  let res = await get();
  if (res.status === 401 && (await refreshSession())) res = await get();
  if (!res.ok) throw new Error(`Could not open the file (${res.status}).`);
  return res.text();
}

/** Forget the cached viewing session (on sign-out, and in tests). */
export function resetFileSession() {
  session = null;
}
