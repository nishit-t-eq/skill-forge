import { api, API_BASE, refreshSession } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';

/** The server's viewing cookie lasts one hour; renew it well before that. */
const RENEW_AFTER_MS = 40 * 60 * 1000;
let session: { at: number; userId: string | undefined; ready: Promise<void> } | null = null;

/**
 * Video, image and download links cannot send the Bearer header, so the server sets a short-lived
 * viewing cookie that works only for file reads (ADR-011). Call this before rendering such an element.
 */
export function ensureFileSession(): Promise<void> {
  // The cookie carries the identity of whoever asked for it: after a sign-out and a different
  // sign-in in the same tab, ask again so files are never read as the previous user.
  const userId = useAuthStore.getState().user?.id;
  if (!session || session.userId !== userId || Date.now() - session.at > RENEW_AFTER_MS) {
    const ready = api.post<void>('/assets/file-session').catch((err: unknown) => {
      session = null;
      throw err;
    });
    session = { at: Date.now(), userId, ready };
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
