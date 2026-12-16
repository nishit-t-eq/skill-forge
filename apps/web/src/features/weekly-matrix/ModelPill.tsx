import { Pill, type PillTone } from '@/components/ui/Pill';
import { humanize } from '@/lib/formatters';

const tones: Record<string, PillTone> = { DEDICATED: 'dedicated', FLOATING: 'floating', BENCH: 'neutral' };

export function ModelPill({ model }: { model: string }) {
  const key = model.toUpperCase();
  return <Pill tone={tones[key] ?? 'neutral'}>{key === 'UNASSIGNED' ? 'Unassigned' : humanize(key)}</Pill>;
}
