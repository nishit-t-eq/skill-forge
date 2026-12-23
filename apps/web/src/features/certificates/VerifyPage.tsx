import { MARKED_COMPLETE_BY_LND, MARKED_COMPLETE_BY_LND_DETAIL, type PublicCertificate, type SignatureCheck } from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { Award, CircleCheck, CircleSlash, Clock, SearchX, ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { ThemeToggle } from '@/app/shell/ThemeToggle';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { ApiError } from '@/lib/apiClient';
import { certificateKeys, certificatesApi } from './certificatesApi';
import { certificateDate } from './CertificateParts';

const SIGNATURE: Record<SignatureCheck, { text: string; ok: boolean }> = {
  VALID: { text: 'The signature checks out: this record has not been changed since it was issued.', ok: true },
  MISMATCH: { text: 'The signature does not match this record. It may have been changed after it was issued.', ok: false },
  UNKNOWN_KEY: { text: 'The signature cannot be checked: the certificate was signed with a key this server no longer uses.', ok: false },
};

function StatusBanner({ c }: { c: PublicCertificate }) {
  if (c.status === 'REVOKED')
    return (
      <Banner tone="review" icon={<CircleSlash size={20} aria-hidden="true" />}>
        Revoked{c.revokedAt ? ` on ${certificateDate(c.revokedAt)}` : ''}. This certificate is no longer valid.
      </Banner>
    );
  if (c.status === 'EXPIRED')
    return (
      <Banner tone="neutral" icon={<Clock size={20} aria-hidden="true" />}>
        Expired{c.expiresAt ? ` on ${certificateDate(c.expiresAt)}` : ''}.
      </Banner>
    );
  return (
    <Banner tone="valid" icon={<CircleCheck size={20} aria-hidden="true" />}>
      Valid certificate
    </Banner>
  );
}

function Banner({ tone, icon, children }: { tone: 'valid' | 'neutral' | 'review'; icon: ReactNode; children: ReactNode }) {
  const tones = {
    valid: 'border-pill-dedicated-border bg-pill-dedicated-bg text-pill-dedicated-fg',
    neutral: 'border-border-strong bg-surface-subtle text-fg',
    review: 'border-transparent bg-pill-review-bg text-pill-review-fg',
  };
  return (
    <div role="status" className={`flex items-center gap-3 rounded-lg border p-4 text-base font-semibold ${tones[tone]}`}>
      {icon}
      <p>{children}</p>
    </div>
  );
}

/**
 * Public certificate check at /verify/:uuid, reachable without sign-in (ADR-018). Shows only the name,
 * course and version, dates, status, issuer and whether the signature checks out.
 */
export function VerifyPage() {
  const { uuid = '' } = useParams();
  const query = useQuery({
    queryKey: certificateKeys.verify(uuid),
    queryFn: ({ signal }) => certificatesApi.verify(uuid, signal),
    retry: false,
  });

  let body: ReactNode;
  if (query.isPending) {
    body = <div role="status" aria-label="Checking the certificate" className="skeleton h-64" />;
  } else if (query.isError) {
    const notFound = query.error instanceof ApiError && query.error.status === 404;
    body = (
      <Card>
        {notFound ? (
          <StateMessage
            role="alert"
            icon={SearchX}
            title="We could not find this certificate"
            body="Check that the link or certificate number is complete. If it came from a PDF, scan the QR code again or ask the person who gave it to you."
          />
        ) : (
          <StateMessage role="alert" icon={TriangleAlert} title="We could not check this certificate" body="Please try again in a few minutes." />
        )}
      </Card>
    );
  } else {
    const c = query.data;
    const sig = SIGNATURE[c.signature];
    body = (
      <div className="space-y-4">
        <StatusBanner c={c} />
        <Card className="p-6">
          <p className="text-sm font-semibold uppercase tracking-wide text-fg-secondary">{c.issuerName}</p>
          <h1 className="mt-1 text-xl font-semibold text-fg">{c.fullName}</h1>
          <p className="mt-1 text-base text-fg-secondary">{c.completedByHand ? 'has completed the course' : 'has passed the course'}</p>
          <p className="mt-1 text-lg font-semibold text-fg">
            {c.courseTitle} <span className="text-base font-normal text-fg-muted">· version {c.courseVersion}</span>
          </p>
          <dl className="mt-5 grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
            <dt className="text-fg-muted">Issued on</dt>
            <dd className="text-fg">{certificateDate(c.issuedAt)}</dd>
            <dt className="text-fg-muted">Valid until</dt>
            <dd className="text-fg">{c.expiresAt ? certificateDate(c.expiresAt) : 'Does not expire'}</dd>
            {c.revokedAt && (
              <>
                <dt className="text-fg-muted">Revoked on</dt>
                <dd className="text-fg">{certificateDate(c.revokedAt)}</dd>
              </>
            )}
            {c.completedByHand && (
              <>
                <dt className="text-fg-muted">Completion</dt>
                <dd className="text-fg">
                  {MARKED_COMPLETE_BY_LND}
                  <span className="block text-xs text-fg-muted">{MARKED_COMPLETE_BY_LND_DETAIL}</span>
                </dd>
              </>
            )}
            <dt className="text-fg-muted">Issued by</dt>
            <dd className="text-fg">{c.issuerName}</dd>
            <dt className="text-fg-muted">Certificate number</dt>
            <dd className="break-all font-mono text-xs text-fg">{c.credentialUuid}</dd>
          </dl>
          <p className={`mt-5 flex items-start gap-2 text-sm ${sig.ok ? 'text-pill-dedicated-fg' : 'text-pill-review-fg'}`}>
            {sig.ok ? <ShieldCheck size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> : <ShieldAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />}
            {sig.text}
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-app text-fg">
      <header className="flex items-center justify-between border-b border-border-subtle bg-surface px-6 py-3">
        <span className="flex items-center gap-2 text-base font-semibold text-fg">
          <Award size={18} aria-hidden="true" className="text-brand" /> Certificate check
        </span>
        <ThemeToggle />
      </header>
      <main className="mx-auto max-w-2xl px-4 py-8">{body}</main>
    </div>
  );
}
