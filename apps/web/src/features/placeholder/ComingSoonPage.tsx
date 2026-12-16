import { Sparkles } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';

export function ComingSoonPage({ title }: { title: string }) {
  return (
    <Card>
      <StateMessage
        icon={Sparkles}
        title="Coming in a later phase"
        body={`${title} is on the roadmap. The Weekly Matrix Grid and My Learning are ready to use today.`}
      />
    </Card>
  );
}
