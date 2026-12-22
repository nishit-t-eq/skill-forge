import {
  certificateSettingLabel,
  GUIDED_STEP_LABELS,
  type CertificateConfig,
  REVEAL_RULE_LABELS,
  type FlashcardDeck,
  type GuidedStep,
  type ChangeSummaryEntry,
  type ContentItem,
  type FrozenQuestion,
  type FrozenTest,
  type HomeworkConfig,
  type ModuleTypeCode,
  type ScormPackageRef,
} from '@skillforge/shared';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../common/canonical-json';

/** Everything a published version freezes (ADR-012). `config.test` holds the frozen questions (ADR-013). */
export interface CourseSnapshot {
  moduleType: ModuleTypeCode;
  estimatedHours: number | null;
  passingScore: number | null;
  maxAttempts: number | null;
  timeLimitMinutes: number | null;
  isProctored: boolean;
  config: Record<string, unknown>;
}

export { canonicalJson };

export function snapshotHash(s: CourseSnapshot): string {
  return createHash('sha256').update(canonicalJson(s)).digest('hex');
}

const contentItems = (config: Record<string, unknown>): ContentItem[] =>
  Array.isArray(config.contentItems) ? (config.contentItems as ContentItem[]) : [];

const SETTINGS: {
  key: keyof CourseSnapshot;
  label: string;
  show: (v: unknown) => string | number | boolean | null;
}[] = [
  { key: 'estimatedHours', label: 'Estimated hours', show: (v) => v as number | null },
  { key: 'passingScore', label: 'Pass mark (%)', show: (v) => v as number | null },
  {
    key: 'maxAttempts',
    label: 'Allowed attempts',
    show: (v) => (v == null ? 'Unlimited' : (v as number)),
  },
  {
    key: 'timeLimitMinutes',
    label: 'Time limit (minutes)',
    show: (v) => (v == null ? 'None' : (v as number)),
  },
  { key: 'isProctored', label: 'Proctored', show: (v) => !!v },
];

/**
 * What changed between two versions (spec 4.6), in plain words for the Versions tab and the audit log.
 * `assetNames` maps asset ids to file names.
 */
export function diffSnapshots(
  prev: CourseSnapshot | null,
  next: CourseSnapshot,
  assetNames: Map<string, string>,
): ChangeSummaryEntry[] {
  if (!prev) return [{ field: 'initial', label: 'First published version' }];
  const out: ChangeSummaryEntry[] = [];
  if (prev.moduleType !== next.moduleType)
    out.push({
      field: 'moduleType',
      label: 'Module type',
      before: prev.moduleType,
      after: next.moduleType,
    });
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
  for (const id of before.keys())
    if (!after.has(id)) out.push({ field: 'content', label: 'File removed', before: name(id) });
  const order = (items: ContentItem[]) =>
    items
      .map((i) => i.assetId)
      .filter((id) => before.has(id) && after.has(id))
      .join(',');
  if (order(contentItems(prev.config)) !== order(contentItems(next.config)))
    out.push({ field: 'content', label: 'Files reordered' });
  const hwPrev = homeworkOf(prev.config);
  const hwNext = homeworkOf(next.config);
  // A Homework's test is built from its settings, so its changes are reported once, as Homework changes.
  if (hwPrev || hwNext) out.push(...diffHomework(hwPrev, hwNext, name));
  else out.push(...diffTests(testOf(prev.config), testOf(next.config)));
  out.push(...diffFlashcards(deckOf(prev.config), deckOf(next.config)));
  out.push(...diffGuided(stepsOf(prev.config), stepsOf(next.config)));
  out.push(...diffScorm(prev.config.scorm as ScormPackageRef | null | undefined, next.config.scorm as ScormPackageRef | null | undefined));
  const cert = (config: Record<string, unknown>) => certificateSettingLabel(config.certificate as CertificateConfig | null | undefined);
  if (cert(prev.config) !== cert(next.config))
    out.push({ field: 'certificate', label: 'Certificate when passed', before: cert(prev.config), after: cert(next.config) });
  return out;
}

/** A replaced SCORM package (ADR-026), by file name, with its SHA-256 start so equal names can be told apart. */
export function diffScorm(prev: ScormPackageRef | null | undefined, next: ScormPackageRef | null | undefined): ChangeSummaryEntry[] {
  const label = (p: ScormPackageRef) => `${p.fileName} (${p.sha256.slice(0, 8)})`;
  if (!prev && !next) return [];
  if (!prev) return [{ field: 'scorm', label: 'SCORM package added', after: label(next!) }];
  if (!next) return [{ field: 'scorm', label: 'SCORM package removed', before: label(prev) }];
  if (prev.packageId === next.packageId) return [];
  return [{ field: 'scorm', label: 'SCORM package replaced', before: label(prev), after: label(next) }];
}

const deckOf = (config: Record<string, unknown>) => (config.flashcards ?? null) as FlashcardDeck | null;
const stepsOf = (config: Record<string, unknown>) =>
  ((config.guided as { steps?: GuidedStep[] } | null | undefined)?.steps ?? null) as GuidedStep[] | null;

/** Keys present in both lists, in the order of `list`, to tell whether the shared items moved. */
const sharedOrder = <T extends { key: string }>(list: T[], a: Map<string, T>, b: Map<string, T>) =>
  list
    .map((i) => i.key)
    .filter((k) => a.has(k) && b.has(k))
    .join(',');

/** What changed in a Flashcards deck (spec 4.1): settings, cards added, removed, changed and moved. */
export function diffFlashcards(prev: FlashcardDeck | null, next: FlashcardDeck | null): ChangeSummaryEntry[] {
  if (!prev && !next) return [];
  const count = (d: FlashcardDeck) => `${d.cards.length} card${d.cards.length === 1 ? '' : 's'}`;
  if (!prev) return [{ field: 'flashcards', label: 'Cards added', after: count(next!) }];
  if (!next) return [{ field: 'flashcards', label: 'Cards removed', before: count(prev) }];
  const out: ChangeSummaryEntry[] = [];
  if (prev.cardsPerSession !== next.cardsPerSession)
    out.push({ field: 'flashcards', label: 'Cards per session', before: prev.cardsPerSession, after: next.cardsPerSession });
  if (prev.masteryPct !== next.masteryPct)
    out.push({ field: 'flashcards', label: 'Mastery (%)', before: prev.masteryPct, after: next.masteryPct });
  const before = new Map(prev.cards.map((c) => [c.key, c]));
  const after = new Map(next.cards.map((c) => [c.key, c]));
  for (const [key, c] of after) {
    const old = before.get(key);
    if (!old) out.push({ field: 'flashcards', label: 'Card added', after: short(c.front) });
    else if (canonicalJson(old) !== canonicalJson(c))
      out.push({ field: 'flashcards', label: 'Card changed', before: short(old.front), after: short(c.front) });
  }
  for (const [key, c] of before)
    if (!after.has(key)) out.push({ field: 'flashcards', label: 'Card removed', before: short(c.front) });
  if (sharedOrder(prev.cards, before, after) !== sharedOrder(next.cards, before, after))
    out.push({ field: 'flashcards', label: 'Cards reordered' });
  return out;
}

/** What changed in Guided Learning steps (spec 5.1): steps added, removed, changed and moved. */
export function diffGuided(prev: GuidedStep[] | null, next: GuidedStep[] | null): ChangeSummaryEntry[] {
  if (!prev && !next) return [];
  const out: ChangeSummaryEntry[] = [];
  const before = new Map((prev ?? []).map((s) => [s.key, s]));
  const after = new Map((next ?? []).map((s) => [s.key, s]));
  const name = (s: GuidedStep) => `${GUIDED_STEP_LABELS[s.type]}: ${short(s.title || 'Untitled')}`;
  for (const [key, s] of after) {
    const old = before.get(key);
    if (!old) out.push({ field: 'guided', label: 'Step added', after: name(s) });
    else if (canonicalJson(old) !== canonicalJson(s))
      out.push({ field: 'guided', label: 'Step changed', before: name(old), after: name(s) });
  }
  for (const [key, s] of before)
    if (!after.has(key)) out.push({ field: 'guided', label: 'Step removed', before: name(s) });
  if (sharedOrder(prev ?? [], before, after) !== sharedOrder(next ?? [], before, after))
    out.push({ field: 'guided', label: 'Steps reordered' });
  return out;
}

const homeworkOf = (config: Record<string, unknown>) => (config.homework ?? null) as HomeworkConfig | null;

/** What changed in a Homework (spec 7.1): instructions, starter files and rubric. */
export function diffHomework(prev: HomeworkConfig | null, next: HomeworkConfig | null, name: (id: string) => string): ChangeSummaryEntry[] {
  if (!prev || !next) return prev === next ? [] : [{ field: 'homework', label: next ? 'Homework added' : 'Homework removed' }];
  const out: ChangeSummaryEntry[] = [];
  if (prev.instructions !== next.instructions) out.push({ field: 'homework', label: 'Instructions changed' });
  for (const id of next.starterAssetIds) if (!prev.starterAssetIds.includes(id)) out.push({ field: 'homework', label: 'Starter file added', after: name(id) });
  for (const id of prev.starterAssetIds) if (!next.starterAssetIds.includes(id)) out.push({ field: 'homework', label: 'Starter file removed', before: name(id) });
  if (prev.written.minWords !== next.written.minWords)
    out.push({ field: 'homework', label: 'Minimum words', before: prev.written.minWords, after: next.written.minWords });
  if (canonicalJson(prev.written.items) !== canonicalJson(next.written.items) || prev.written.modelAnswer !== next.written.modelAnswer)
    out.push({ field: 'homework', label: 'Rubric or model answer changed' });
  return out;
}

const testOf = (config: Record<string, unknown>) => (config.test ?? null) as FrozenTest | null;
const short = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);
/** A question's content without its pool rule, to tell whether the question itself changed. */
const body = ({ rule: _rule, ...q }: FrozenQuestion) => canonicalJson(q);

/** What changed in the test of a Quiz or Practice Test (spec 4.6, 5.2). Works on drafts and on frozen versions. */
export function diffTests(prev: FrozenTest | null, next: FrozenTest | null): ChangeSummaryEntry[] {
  if (!prev && !next) return [];
  const count = (t: FrozenTest) =>
    t.questions
      ? `${t.questions.length} question${t.questions.length === 1 ? '' : 's'}`
      : undefined;
  if (!prev) return [{ field: 'test', label: 'Test added', after: count(next!) }];
  if (!next) return [{ field: 'test', label: 'Test removed', before: count(prev) }];
  const out: ChangeSummaryEntry[] = [];
  // Drafts hold test settings without frozen questions: a changed fixed list is reported as one entry.
  const frozenBoth = !!prev.questions && !!next.questions;
  if (prev.selection.mode !== next.selection.mode) {
    const mode = (t: FrozenTest) => (t.selection.mode === 'FIXED' ? 'Fixed list' : 'Pool draws');
    out.push({ field: 'test', label: 'Question selection', before: mode(prev), after: mode(next) });
  } else if (
    prev.selection.mode === 'POOL' &&
    canonicalJson(prev.selection) !== canonicalJson(next.selection)
  ) {
    out.push({ field: 'test', label: 'Pool rules changed' });
  }
  if (prev.shuffle !== next.shuffle)
    out.push({
      field: 'test',
      label: 'Shuffle questions and options',
      before: prev.shuffle,
      after: next.shuffle,
    });
  if (prev.revealRule !== next.revealRule) {
    out.push({
      field: 'test',
      label: 'Show answers',
      before: REVEAL_RULE_LABELS[prev.revealRule],
      after: REVEAL_RULE_LABELS[next.revealRule],
    });
  }
  if (prev.hintsAllowed !== next.hintsAllowed)
    out.push({
      field: 'test',
      label: 'Hints allowed',
      before: prev.hintsAllowed,
      after: next.hintsAllowed,
    });
  if (!frozenBoth) {
    if (
      prev.selection.mode === 'FIXED' &&
      next.selection.mode === 'FIXED' &&
      canonicalJson(prev.selection) !== canonicalJson(next.selection)
    ) {
      out.push({ field: 'test', label: 'Questions changed' });
    }
    return out;
  }
  const before = new Map(prev.questions.map((q) => [q.key, q]));
  const after = new Map(next.questions.map((q) => [q.key, q]));
  for (const [key, q] of after) {
    const old = before.get(key);
    if (!old) out.push({ field: 'test', label: 'Question added', after: short(q.prompt) });
    else if (body(old) !== body(q))
      out.push({
        field: 'test',
        label: 'Question changed',
        before: short(old.prompt),
        after: short(q.prompt),
      });
  }
  for (const [key, q] of before)
    if (!after.has(key))
      out.push({ field: 'test', label: 'Question removed', before: short(q.prompt) });
  if (next.selection.mode === 'FIXED' && prev.selection.mode === 'FIXED') {
    const order = (t: FrozenTest) =>
      t.questions
        .map((q) => q.key)
        .filter((k) => before.has(k) && after.has(k))
        .join(',');
    if (order(prev) !== order(next)) out.push({ field: 'test', label: 'Questions reordered' });
  }
  return out;
}
