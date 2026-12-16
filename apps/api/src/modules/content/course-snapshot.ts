import type { ChangeSummaryEntry, ContentItem, ModuleTypeCode } from '@skillforge/shared';
import { createHash } from 'node:crypto';

/** Everything a published version freezes (ADR-012). Part 2 adds the frozen questions to `config`. */
export interface CourseSnapshot {
  moduleType: ModuleTypeCode;
  estimatedHours: number | null;
  passingScore: number | null;
  maxAttempts: number | null;
  timeLimitMinutes: number | null;
  isProctored: boolean;
  config: Record<string, unknown>;
}

/** JSON with object keys sorted at every level, so equal content always gives the same text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function snapshotHash(s: CourseSnapshot): string {
  return createHash('sha256').update(canonicalJson(s)).digest('hex');
}

const contentItems = (config: Record<string, unknown>): ContentItem[] =>
  Array.isArray(config.contentItems) ? (config.contentItems as ContentItem[]) : [];

const SETTINGS: { key: keyof CourseSnapshot; label: string; show: (v: unknown) => string | number | boolean | null }[] = [
  { key: 'estimatedHours', label: 'Estimated hours', show: (v) => (v as number | null) },
  { key: 'passingScore', label: 'Pass mark (%)', show: (v) => (v as number | null) },
  { key: 'maxAttempts', label: 'Allowed attempts', show: (v) => (v == null ? 'Unlimited' : (v as number)) },
  { key: 'timeLimitMinutes', label: 'Time limit (minutes)', show: (v) => (v == null ? 'None' : (v as number)) },
  { key: 'isProctored', label: 'Proctored', show: (v) => !!v },
];

/**
 * What changed between two versions (spec 4.6), in plain words for the Versions tab and the audit log.
 * `assetNames` maps asset ids to file names.
 */
export function diffSnapshots(prev: CourseSnapshot | null, next: CourseSnapshot, assetNames: Map<string, string>): ChangeSummaryEntry[] {
  if (!prev) return [{ field: 'initial', label: 'First published version' }];
  const out: ChangeSummaryEntry[] = [];
  if (prev.moduleType !== next.moduleType) out.push({ field: 'moduleType', label: 'Module type', before: prev.moduleType, after: next.moduleType });
  for (const s of SETTINGS) {
    const before = s.show(prev[s.key]);
    const after = s.show(next[s.key]);
    if (before !== after) out.push({ field: s.key, label: s.label, before, after });
  }
  const name = (id: string) => assetNames.get(id) ?? 'Deleted file';
  const before = new Map(contentItems(prev.config).map((i) => [i.assetId, i]));
  const after = new Map(contentItems(next.config).map((i) => [i.assetId, i]));
  for (const [id, item] of after) {
    const old = before.get(id);
    if (!old) out.push({ field: 'content', label: 'File added', after: name(id) });
    else if (old.role !== item.role || old.requiredPct !== item.requiredPct)
      out.push({
        field: 'content',
        label: `File settings changed: ${name(id)}`,
        before: `${old.role === 'PRIMARY' ? 'Main' : 'Extra'}, ${old.requiredPct}% required`,
        after: `${item.role === 'PRIMARY' ? 'Main' : 'Extra'}, ${item.requiredPct}% required`,
      });
  }
  for (const id of before.keys()) if (!after.has(id)) out.push({ field: 'content', label: 'File removed', before: name(id) });
  const order = (items: ContentItem[]) => items.map((i) => i.assetId).filter((id) => before.has(id) && after.has(id)).join(',');
  if (order(contentItems(prev.config)) !== order(contentItems(next.config))) out.push({ field: 'content', label: 'Files reordered' });
  return out;
}
