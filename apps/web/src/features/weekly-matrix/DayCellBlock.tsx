import type { MatrixBlock } from '@skillforge/shared';
import { formatHours, isBlockDone, roundHours } from '@skillforge/shared';
import { AlertTriangle, BookOpen, Briefcase, CalendarOff, CheckCircle2, ClipboardCheck } from 'lucide-react';
import { cx } from '@/components/ui/cx';
import { useOpenCourse, useShow } from './openCourse';

export type BlockVariant = 'project' | 'learning' | 'exam' | 'completed' | 'overdue';

/** Colour rule from spec §7.4: Completed emerald, Exam violet, Overdue/Review amber-brown, else slate-indigo. */
export function blockVariant(block: MatrixBlock, overdue: boolean): BlockVariant {
  if (block.kind === 'PROJECT') return 'project';
  if (isBlockDone(block)) return 'completed';
  if (overdue || block.blockType === 'REVIEW') return 'overdue';
  if (block.blockType === 'EXAM') return 'exam';
  return 'learning';
}

const variantClass: Record<BlockVariant, string> = {
  project: 'bg-cell-active text-white',
  learning: 'bg-cell-active-alt text-white',
  exam: 'bg-cell-exam text-white',
  completed: 'bg-cell-completed text-cell-fg-completed',
  overdue: 'bg-cell-warn text-white',
};

// Learning blocks carry an accent stripe and an icon so they stand apart from project work.
const variantAccent: Record<BlockVariant, string> = {
  project: '',
  learning: 'border-l-4 border-l-white/70',
  exam: 'border-l-4 border-l-white/70',
  completed: 'border-l-4 border-l-[color:color-mix(in_srgb,var(--cell-fg-completed)_40%,transparent)]',
  overdue: 'border-l-4 border-l-white/70',
};

const VariantIcon: Record<BlockVariant, typeof Briefcase> = {
  project: Briefcase,
  learning: BookOpen,
  exam: ClipboardCheck,
  completed: CheckCircle2,
  overdue: BookOpen,
};

const variantLabel: Record<BlockVariant, string> = {
  project: 'Project',
  learning: 'Learning',
  exam: 'Exam',
  completed: 'Completed',
  overdue: 'Overdue',
};

export interface DayCellBlockProps {
  blocks: readonly MatrixBlock[];
  /** True when unfinished learning on this day is past due. */
  overdue?: boolean;
  compact?: boolean;
  /** Public holiday name; the day has no working capacity. */
  holiday?: string | null;
  /** Bench hours left on this day after project and training blocks. */
  freeHours?: number;
  /** Hours booked beyond the day's working hours (or on a holiday); the manager should re-plan. */
  overbookedHours?: number;
  /** Working hours this day; 0 on an employee's day off (ADR-009). */
  capacityHours?: number;
  /** Project work is not known for this day (ADR-035), so free time is not called bench. */
  workMissing?: boolean;
}

/**
 * One day in the Weekly Matrix (ADR-008): project and training blocks, the bench time left,
 * a public-holiday marker, or italic muted "Bench" when nothing is scheduled.
 */
export function DayCellBlock({
  blocks,
  overdue = false,
  compact = false,
  holiday = null,
  freeHours,
  overbookedHours = 0,
  capacityHours,
  workMissing = false,
}: DayCellBlockProps) {
  const openCourse = useOpenCourse();
  const show = useShow();
  // "Show" only hides blocks: the hidden hours are named, and bench and overbooking still count them.
  const hiddenKind = show === 'both' ? null : show === 'work' ? 'LEARNING' : 'PROJECT';
  const visible = blocks.filter((b) => b.kind !== hiddenKind);
  const hiddenHours = roundHours(blocks.reduce((n, b) => n + (b.kind === hiddenKind ? b.hours : 0), 0));
  const holidayTag = holiday && (
    <span data-variant="holiday" className="flex items-start gap-1 px-1 py-1 text-xs font-medium text-fg-secondary" title={`Public holiday: ${holiday}`}>
      <CalendarOff size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="line-clamp-2 min-w-0 break-words">
        <span className="sr-only">Public holiday: </span>
        {holiday}
      </span>
    </span>
  );
  if (blocks.length === 0) {
    if (holidayTag) return holidayTag;
    if (capacityHours === 0) return <span className="block px-1 py-2 text-sm text-fg-secondary">Day off</span>;
    return <span className="block px-1 py-2 text-sm italic text-fg-secondary">{workMissing ? 'Not loaded' : 'Bench'}</span>;
  }
  return (
    <div className="flex flex-col gap-1">
      {holidayTag}
      {visible.length > 0 && (
        <ul className="flex flex-col gap-1">
          {visible.map((block, i) => {
            const variant = blockVariant(block, overdue && block.kind === 'LEARNING');
            const hoursText = `${formatHours(block.hours)} / day`;
            const Icon = VariantIcon[variant];
            return (
              <li
                key={`${block.title}-${i}`}
                data-variant={variant}
                title={`${variantLabel[variant]}: ${block.title} · ${hoursText}${block.progressPct !== undefined ? ` · ${block.progressPct}%` : ''}`}
                className={cx(
                  'relative overflow-hidden rounded-sm px-2 shadow-card',
                  compact ? 'py-1' : 'py-1.5',
                  variantClass[variant],
                  variantAccent[variant],
                )}
              >
                {(() => {
                  const titleLine = (
                    <>
                      <span className="sr-only">{variantLabel[variant]}: </span>
                      <span className="flex items-start gap-1 text-xs font-semibold leading-4">
                        <Icon size={11} aria-hidden="true" className="mt-0.5 shrink-0 opacity-90" />
                        <span className="line-clamp-2 min-w-0 break-words">{block.title}</span>
                      </span>
                    </>
                  );
                  const hoursLine = <span className="block text-xs leading-4 opacity-90">{hoursText}</span>;
                  const enrollmentId = block.enrollmentId;
                  if (!openCourse || !enrollmentId) {
                    return (
                      <>
                        {titleLine}
                        {hoursLine}
                      </>
                    );
                  }
                  // The hours stay outside the button so its name holds all of its visible text (WCAG 2.5.3);
                  // the button still covers the whole block for clicks.
                  return (
                    <>
                      <button
                        type="button"
                        onClick={() => openCourse(enrollmentId)}
                        aria-label={`Course details: ${block.title}`}
                        className="block w-full text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-white"
                      >
                        {titleLine}
                      </button>
                      {hoursLine}
                    </>
                  );
                })()}
                {block.progressPct !== undefined && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-0 left-0 h-[3px] bg-white/80"
                    style={{ width: `${Math.min(100, Math.max(0, block.progressPct))}%` }}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {hiddenHours > 0 && (
        <span data-variant="hidden" className="px-1 text-xs text-fg-secondary">
          {formatHours(hiddenHours)} {hiddenKind === 'PROJECT' ? 'work' : 'training'} not shown
        </span>
      )}
      {overbookedHours > 0 ? (
        <span data-variant="overbooked" className="flex items-center gap-1 px-1 text-xs font-semibold text-pill-review-fg">
          <AlertTriangle size={11} aria-hidden="true" /> Over by {formatHours(overbookedHours)}
        </span>
      ) : (
        freeHours !== undefined &&
        freeHours > 0 && <span className="px-1 text-xs italic text-fg-secondary">{workMissing ? 'Up to' : 'Bench'} {formatHours(freeHours)}{workMissing && ' free'}</span>
      )}
    </div>
  );
}
