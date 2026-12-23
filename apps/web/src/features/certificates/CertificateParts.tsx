import {
  CERTIFICATE_STATUS_LABELS,
  COMPLETED_BY_HAND_LABEL,
  MARKED_COMPLETE_BY_LND_DETAIL,
  type CertificateItem,
  type CertificateStatus,
} from '@skillforge/shared';
import { Download, ExternalLink } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { certificatesApi } from './certificatesApi';

const TONES: Record<CertificateStatus, PillTone> = { VALID: 'dedicated', EXPIRED: 'neutral', REVOKED: 'review' };

const dateFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** "Dec 16, 2026" in UTC, the time zone certificates are issued in. */
export const certificateDate = (iso: string) => dateFmt.format(new Date(iso));

export function CertificateStatusPill({ status }: { status: CertificateStatus }) {
  return <Pill tone={TONES[status]}>{CERTIFICATE_STATUS_LABELS[status]}</Pill>;
}

/** Shown next to the status when L&D marked the course complete by hand (completion source MANUAL). */
export function CompletedByHandPill({ certificate }: { certificate: Pick<CertificateItem, 'completedByHand'> }) {
  if (!certificate.completedByHand) return null;
  return (
    <span title={MARKED_COMPLETE_BY_LND_DETAIL}>
      <Pill tone="neutral">{COMPLETED_BY_HAND_LABEL}</Pill>
    </span>
  );
}

/** "Valid until Dec 4, 2027", "Does not expire", "Expired on …" or "Revoked on …". */
export function validityText(c: Pick<CertificateItem, 'status' | 'expiresAt' | 'revokedAt'>): string {
  if (c.status === 'REVOKED' && c.revokedAt) return `Revoked on ${certificateDate(c.revokedAt)}`;
  if (!c.expiresAt) return 'Does not expire';
  return c.status === 'EXPIRED' ? `Expired on ${certificateDate(c.expiresAt)}` : `Valid until ${certificateDate(c.expiresAt)}`;
}

/** Download PDF and the link to the public verification page. */
export function CertificateActions({ certificate, compact = false }: { certificate: CertificateItem; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      await certificatesApi.downloadPdf(certificate);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not download the certificate. Please try again.');
    } finally {
      setBusy(false);
    }
  };
  const label = `${certificate.course.title}, ${certificate.recipient.fullName}`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" onClick={() => void download()} disabled={busy} aria-label={compact ? `Download PDF: ${label}` : undefined}>
        <Download size={14} aria-hidden="true" /> {busy ? 'Preparing…' : 'Download PDF'}
      </Button>
      <Link
        to={certificate.verifyPath}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-brand hover:underline"
        aria-label={`Verification page: ${label} (opens in a new tab)`}
      >
        <ExternalLink size={14} aria-hidden="true" /> Verification page
      </Link>
    </div>
  );
}
