import { useCan } from '@/lib/permissions';
import { RetentionPanel } from '../retention/RetentionPanel';
import { EmailPanel } from './EmailPanel';

/** Integrations & Retention: email (ADR-021) and data retention (ADR-022). Directory sync and webhooks come later. */
export function IntegrationsPage() {
  const canPurge = useCan('retention:purge');
  return (
    <div className="space-y-4">
      <EmailPanel />
      {canPurge && <RetentionPanel />}
    </div>
  );
}
