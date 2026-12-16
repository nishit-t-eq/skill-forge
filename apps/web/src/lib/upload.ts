import type { UploadAssetResponse } from '@skillforge/shared';
import { API_BASE, ApiError, refreshSession } from './apiClient';
import { useAuthStore } from './authStore';

export interface UploadHandle {
  promise: Promise<UploadAssetResponse>;
  cancel: () => void;
}

function toError(xhr: XMLHttpRequest): ApiError {
  try {
    const body = JSON.parse(xhr.responseText) as { error?: { code?: string; message?: string; details?: Record<string, unknown> } };
    if (body.error?.message) return new ApiError(xhr.status, body.error.code ?? 'ERROR', body.error.message, body.error.details);
  } catch {
    // not JSON: fall through
  }
  if (xhr.status === 413) return new ApiError(413, 'FILE_TOO_LARGE', 'Files can be up to 250 MB.');
  return new ApiError(xhr.status, `HTTP_${xhr.status}`, 'The upload failed. Please try again.');
}

/**
 * Uploads one file to the asset library with progress (fetch cannot report upload progress).
 * On a 401 it refreshes the session once and starts again.
 */
export function uploadAsset(file: File, onProgress: (fraction: number) => void): UploadHandle {
  let current: XMLHttpRequest | null = null;
  let cancelled = false;

  const attempt = (retry: boolean): Promise<UploadAssetResponse> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      current = xhr;
      xhr.open('POST', `${API_BASE}/assets`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Accept', 'application/json');
      const token = useAuthStore.getState().accessToken;
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      };
      xhr.onload = () => {
        if (xhr.status === 401 && retry) {
          void refreshSession().then((s) => (s ? attempt(false).then(resolve, reject) : reject(toError(xhr))));
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve(JSON.parse(xhr.responseText) as UploadAssetResponse);
        else reject(toError(xhr));
      };
      xhr.onerror = () => reject(new ApiError(0, 'NETWORK', 'The connection dropped during the upload. Please try again.'));
      xhr.onabort = () => reject(new ApiError(0, 'CANCELLED', 'Upload cancelled.'));
      const form = new FormData();
      form.append('file', file, file.name);
      if (cancelled) xhr.abort();
      else xhr.send(form);
    });

  return {
    promise: attempt(true),
    cancel: () => {
      cancelled = true;
      current?.abort();
    },
  };
}
