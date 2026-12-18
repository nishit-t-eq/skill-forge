import { useCan } from '@/lib/permissions';
import { RetentionPanel } from '../retention/RetentionPanel';
import { ApiKeysPanel } from './ApiKeysPanel';
import { EmailPanel } from './EmailPanel';
import { WebhooksPanel } from './WebhooksPanel';

/**
 * Integrations & Retention: email (ADR-021), API keys and webhooks (ADR-023) and data retention (ADR-022).
 * Directory sync comes later.
 */
export function IntegrationsPage() {
  const canPurge = useCan('retention:purge');
  const canIntegrate = useCan('integration:manage');
  return (
    <div className="space-y-4">
      <EmailPanel />
      {canIntegrate && <ApiKeysPanel />}
      {canIntegrate && <WebhooksPanel />}
      {canPurge && <RetentionPanel />}
    </div>
  );
}
