import { useCan } from '@/lib/permissions';
import { RetentionPanel } from '../retention/RetentionPanel';
import { ApiKeysPanel } from './ApiKeysPanel';
import { EmailPanel } from './EmailPanel';
import { TrackerSyncPanel } from './TrackerSyncPanel';
import { WebhooksPanel } from './WebhooksPanel';

/**
 * Integrations & Retention: email (ADR-021), the resource tracker sync (ADR-033), API keys and webhooks
 * (ADR-023) and data retention (ADR-022).
 */
export function IntegrationsPage() {
  const canPurge = useCan('retention:purge');
  const canIntegrate = useCan('integration:manage');
  return (
    <div className="space-y-4">
      <EmailPanel />
      {canIntegrate && <TrackerSyncPanel />}
      {canIntegrate && <ApiKeysPanel />}
      {canIntegrate && <WebhooksPanel />}
      {canPurge && <RetentionPanel />}
    </div>
  );
}
