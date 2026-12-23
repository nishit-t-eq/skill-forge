import {
  BookOpen,
  Compass,
  FileQuestion,
  Layers,
  NotebookPen,
  Package,
  ShieldCheck,
  Target,
  type LucideIcon,
} from 'lucide-react';

const RULES: [string, LucideIcon, string][] = [
  ['SCORM', Package, 'SCORM package'],
  ['EXAM', ShieldCheck, 'Proctored exam'],
  ['FLASH', Layers, 'Flashcards'],
  ['PRACTICE', Target, 'Practice test'],
  ['HOMEWORK', NotebookPen, 'Homework'], // as in Content Studio (MODULE_TYPE_LABELS)
  ['GUIDED', Compass, 'Guided learning'],
  ['QUIZ', FileQuestion, 'Quiz'],
];

/** Picks an icon for a module type string (e.g. ASSET_QUIZ, FLASHCARDS, SCORM). Unknown types get a book. */
export function moduleTypeMeta(moduleType: string | null | undefined): { icon: LucideIcon; label: string } {
  const key = (moduleType ?? '').toUpperCase();
  const hit = RULES.find(([needle]) => key.includes(needle));
  return hit ? { icon: hit[1], label: hit[2] } : { icon: BookOpen, label: moduleType ? moduleType.replace(/_/g, ' ').toLowerCase() : 'Course' };
}

export function ModuleTypeIcon({ moduleType, size = 16 }: { moduleType: string | null | undefined; size?: number }) {
  const { icon: Icon, label } = moduleTypeMeta(moduleType);
  return (
    <span title={label} className="inline-flex shrink-0 text-brand">
      <Icon size={size} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}
