import type { CertificateItem, CertificateListResponse, PublicCertificate } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { CertificatesPage } from './CertificatesPage';
import { MyCertificates } from './MyCertificates';
import { VerifyPage } from './VerifyPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const UUID = '6f1c1f5e-1c55-4a3e-9d55-0d1f3b1f2a11';

const item = (over: Partial<CertificateItem> = {}): CertificateItem => ({
  id: 'cert-1',
  credentialUuid: UUID,
  recipient: { id: 'u1', fullName: 'LIAM OCONNOR' },
  course: { id: 'c1', title: 'Security Awareness' },
  versionNumber: 1,
  issuedAt: '2026-12-04T10:05:00.000Z',
  expiresAt: '2027-12-04T10:05:00.000Z',
  status: 'VALID',
  revokedAt: null,
  revokeReason: null,
  verifyPath: `/verify/${UUID}`,
  completedByHand: false,
  ...over,
});

function renderWith(ui: ReactNode, handler: (url: string, init?: RequestInit) => Response, path = '/') {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(String(url), init));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/verify/:uuid" element={<VerifyPage />} />
          <Route path="*" element={ui} />
        </Routes>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  useAuthStore.getState().clear();
});

describe('My certificates', () => {
  it('lists each certificate with its status, Download PDF and the verification page', async () => {
    renderWith(<MyCertificates />, () =>
      json([item(), item({ id: 'cert-2', credentialUuid: 'b', verifyPath: '/verify/b', course: { id: 'c2', title: 'Responsible AI Tool Usage' }, expiresAt: null, status: 'VALID' })]),
    );
    const list = await screen.findByRole('list');
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Security Awareness · version 1');
    expect(rows[0]).toHaveTextContent('Issued on Dec 4, 2026 · Valid until Dec 4, 2027');
    expect(rows[1]).toHaveTextContent('Does not expire');
    expect(within(rows[0]!).getByRole('button', { name: 'Download PDF: Security Awareness, LIAM OCONNOR' })).toBeInTheDocument();
    expect(within(rows[0]!).getByRole('link', { name: /Verification page/ })).toHaveAttribute('href', `/verify/${UUID}`);
  });

  it('explains how to get one when there are none', async () => {
    renderWith(<MyCertificates />, () => json([]));
    expect(await screen.findByText(/No certificates yet/)).toBeInTheDocument();
  });

  it('downloads the PDF with the session', async () => {
    useAuthStore.getState().setSession('tok', makeUser('EMPLOYEE'));
    const createObjectURL = vi.fn(() => 'blob:cert');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const fetchMock = renderWith(<MyCertificates />, (url) =>
      url.endsWith('/pdf') ? new Response('%PDF-1.4', { status: 200, headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="certificate-security.pdf"' } }) : json([item()]),
    );
    await userEvent.click(await screen.findByRole('button', { name: /Download PDF/ }));
    await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/certificates/cert-1/pdf'));
    expect((call?.[1]?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });
});

describe('Certificates register', () => {
  const register = (items: CertificateItem[]): CertificateListResponse => ({ items, total: items.length, courses: [{ id: 'c1', title: 'Security Awareness' }] });

  it('filters by person, course and status', async () => {
    useAuthStore.getState().setSession('tok', makeUser('AUDITOR'));
    const fetchMock = renderWith(<CertificatesPage />, () => json(register([item()])));
    expect(await screen.findByText('LIAM OCONNOR')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Person'), 'liam');
    await userEvent.selectOptions(screen.getByLabelText('Course'), 'c1');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'REVOKED');
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('q=liam') && String(u).includes('courseId=c1') && String(u).includes('status=REVOKED'))).toBe(true),
    );
  });

  it('flags certificates whose course L&D marked complete by hand', async () => {
    useAuthStore.getState().setSession('tok', makeUser('AUDITOR'));
    renderWith(<CertificatesPage />, () => json(register([item({ completedByHand: true }), item({ id: 'cert-2', recipient: { id: 'u2', fullName: 'NINA PATEL' } })])));
    await screen.findByText('LIAM OCONNOR');
    expect(screen.getAllByText('Completed by hand')).toHaveLength(1);
  });

  it('does not offer Revoke to an Auditor', async () => {
    useAuthStore.getState().setSession('tok', makeUser('AUDITOR'));
    renderWith(<CertificatesPage />, () => json(register([item()])));
    await screen.findByText('LIAM OCONNOR');
    expect(screen.queryByRole('button', { name: /^Revoke/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Download PDF/ })).toBeInTheDocument();
  });

  it('revokes after the reason and the typed phrase, and shows the reason afterwards', async () => {
    useAuthStore.getState().setSession('tok', makeUser('LND_ADMIN'));
    let revoked = false;
    const fetchMock = renderWith(<CertificatesPage />, (url, init) => {
      if (init?.method === 'POST') {
        revoked = true;
        return json(item({ status: 'REVOKED', revokedAt: '2026-12-18T10:00:00.000Z', revokeReason: 'Answers were shared' }));
      }
      return json(register([revoked ? item({ status: 'REVOKED', revokedAt: '2026-12-18T10:00:00.000Z', revokeReason: 'Answers were shared' }) : item()]));
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke: Security Awareness, LIAM OCONNOR' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Revoke this certificate?' });
    expect(dialog).toHaveTextContent(UUID);
    const confirm = within(dialog).getByRole('button', { name: 'Revoke certificate' });
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'Answers were shared');
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Type REVOKE to confirm/), 'REVOKE');
    await userEvent.click(confirm);
    expect(await screen.findByText(/Certificate revoked/)).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST');
    expect(String(post?.[0])).toContain('/certificates/cert-1/revoke');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ reason: 'Answers were shared' });
    expect(await screen.findByText('Reason: Answers were shared')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});

describe('Verification page', () => {
  const pub = (over: Partial<PublicCertificate> = {}): PublicCertificate => ({
    credentialUuid: UUID,
    fullName: 'LIAM OCONNOR',
    courseTitle: 'Security Awareness',
    courseVersion: 1,
    issuedAt: '2026-12-04T10:05:00.000Z',
    expiresAt: '2027-12-04T10:05:00.000Z',
    status: 'VALID',
    revokedAt: null,
    issuerName: 'SkillForge Demo',
    signature: 'VALID',
    completedByHand: false,
    ...over,
  });

  it('shows a valid certificate without sign-in', async () => {
    const fetchMock = renderWith(null, () => json(pub()), `/verify/${UUID}`);
    expect(await screen.findByText('Valid certificate')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'LIAM OCONNOR' })).toBeInTheDocument();
    expect(screen.getByText('Dec 4, 2027')).toBeInTheDocument();
    expect(screen.getByText(/The signature checks out/)).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`/api/v1/public/certificates/${UUID}`);
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('shows a revoked certificate with its date, and a signature that cannot be checked', async () => {
    renderWith(null, () => json(pub({ status: 'REVOKED', revokedAt: '2026-12-07T09:30:00.000Z', signature: 'UNKNOWN_KEY' })), `/verify/${UUID}`);
    expect(await screen.findByText(/Revoked on Dec 7, 2026/)).toBeInTheDocument();
    expect(screen.getByText(/signature cannot be checked/)).toBeInTheDocument();
  });

  it('says plainly when L&D marked the course complete by hand', async () => {
    renderWith(null, () => json(pub({ completedByHand: true })), `/verify/${UUID}`);
    expect(await screen.findByText('Marked complete by L&D')).toBeInTheDocument();
    expect(screen.getByText('has completed the course')).toBeInTheDocument();
    expect(screen.queryByText('has passed the course')).not.toBeInTheDocument();
  });

  it('says "has passed the course" for an earned certificate', async () => {
    renderWith(null, () => json(pub()), `/verify/${UUID}`);
    expect(await screen.findByText('has passed the course')).toBeInTheDocument();
    expect(screen.queryByText('Marked complete by L&D')).not.toBeInTheDocument();
  });

  it('shows an expired certificate', async () => {
    renderWith(null, () => json(pub({ status: 'EXPIRED', expiresAt: '2026-12-01T00:00:00.000Z' })), `/verify/${UUID}`);
    expect(await screen.findByText(/Expired on Dec 1, 2026/)).toBeInTheDocument();
  });

  it('shows a friendly page for an unknown number', async () => {
    renderWith(null, () => json({ error: { code: 'NOT_FOUND', message: 'Certificate not found' } }, 404), '/verify/nope');
    expect(await screen.findByText('We could not find this certificate')).toBeInTheDocument();
  });
});
