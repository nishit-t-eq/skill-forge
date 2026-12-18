import type { CertificateItem, CertificateListResponse, CertificateStatus, PublicCertificate } from '@skillforge/shared';
import { api, apiRequest, downloadFile } from '@/lib/apiClient';

export interface RegisterFilters {
  status: CertificateStatus | '';
  courseId: string;
  q: string;
}

export const REGISTER_PAGE_SIZE = 50;

export const certificateKeys = {
  all: ['certificates'] as const,
  mine: ['certificates', 'mine'] as const,
  register: (f: RegisterFilters, offset: number) => ['certificates', 'register', f, offset] as const,
  verify: (uuid: string) => ['public-certificate', uuid] as const,
};

export const certificatesApi = {
  mine: (signal?: AbortSignal) => api.get<CertificateItem[]>('/my/certificates', undefined, signal),
  register: (f: RegisterFilters, offset: number, signal?: AbortSignal) =>
    api.get<CertificateListResponse>(
      '/certificates',
      { status: f.status || undefined, courseId: f.courseId || undefined, q: f.q.trim() || undefined, limit: String(REGISTER_PAGE_SIZE), offset: String(offset) },
      signal,
    ),
  revoke: (id: string, reason: string) => api.post<CertificateItem>(`/certificates/${id}/revoke`, { reason }),
  downloadPdf: (c: Pick<CertificateItem, 'id' | 'credentialUuid'>) => downloadFile(`/certificates/${c.id}/pdf`, `certificate-${c.credentialUuid.slice(0, 8)}.pdf`),
  /** The public check; works without sign-in. */
  verify: (uuid: string, signal?: AbortSignal) => apiRequest<PublicCertificate>(`/public/certificates/${encodeURIComponent(uuid)}`, { signal, noRetry: true }),
};
