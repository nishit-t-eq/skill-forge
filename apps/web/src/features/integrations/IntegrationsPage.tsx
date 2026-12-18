import { Sparkles } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { EmailPanel } from './EmailPanel';

/** Integrations & Retention. Email is the first connected system (ADR-021); the rest comes later. */
export function IntegrationsPage() {
  return (
    <div className="space-y-4">
      <EmailPanel />
      <Card>
        <StateMessage
          icon={Sparkles}
          title="More connections coming later"
          body="Google directory sync, webhooks and data retention are on the roadmap."
        />
      </Card>
    </div>
  );
}
