import { useQuery } from '@tanstack/react-query';
import { Award } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { certificateKeys, certificatesApi } from './certificatesApi';
import { CertificateActions, certificateDate, CertificateStatusPill, CompletedByHandPill, validityText } from './CertificateParts';

/** "My certificates" in My Learning: every certificate the employee earned, newest first (ADR-018). */
export function MyCertificates() {
  const query = useQuery({ queryKey: certificateKeys.mine, queryFn: ({ signal }) => certificatesApi.mine(signal) });
  return (
    <Card className="p-5">
      <section aria-labelledby="my-certificates-title">
        <h2 id="my-certificates-title" className="flex items-center gap-2 text-lg font-semibold text-fg">
          <Award size={18} aria-hidden="true" className="text-brand" /> My certificates
        </h2>
        {query.isPending ? (
          <div role="status" aria-label="Loading your certificates" className="skeleton mt-3 h-12" />
        ) : query.isError ? (
          <p role="alert" className="mt-2 text-sm text-pill-review-fg">
            Couldn’t load your certificates. Please try again later.
          </p>
        ) : query.data.length === 0 ? (
          <p className="mt-2 text-sm text-fg-secondary">No certificates yet. You get one when you pass a course that gives a certificate.</p>
        ) : (
          <ul className="mt-3 divide-y divide-border-subtle rounded-md border border-border-subtle">
            {query.data.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-3 px-3 py-3">
                <div className="min-w-48 flex-1">
                  <p className="text-sm font-medium text-fg">
                    {c.course.title} <span className="text-fg-muted">· version {c.versionNumber}</span>
                  </p>
                  <p className="text-xs text-fg-secondary">
                    Issued on {certificateDate(c.issuedAt)} · {validityText(c)}
                  </p>
                </div>
                <CertificateStatusPill status={c.status} />
                <CompletedByHandPill certificate={c} />
                <CertificateActions certificate={c} compact />
              </li>
            ))}
          </ul>
        )}
      </section>
    </Card>
  );
}
