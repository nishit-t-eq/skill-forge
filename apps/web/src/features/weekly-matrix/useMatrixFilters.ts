import { addDays, addMonths, isMonth, mondayOf, monthOf, monthOfWeek, monthWeeks } from '@skillforge/shared';
import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { isIsoDate, todayIso } from '@/lib/formatters';
import { useCan } from '@/lib/permissions';
import { MATRIX_SHOW, MATRIX_STATUSES, type MatrixFilters, type MatrixShow, type MatrixStatus, type MatrixView } from './matrixApi';

type Param = 'view' | 'week' | 'month' | 'show' | 'stack' | 'manager' | 'status' | 'course' | 'bundle' | 'q';
const DEFAULTS: Partial<Record<Param, string>> = { status: 'ALL', show: 'both', view: 'week' };

/** "Flagged" follows the review queue: only people who decide there have it. The server refuses it for others. */
export function useMatrixStatuses() {
  const canDecide = useCan('review:decide');
  return useMemo(() => MATRIX_STATUSES.filter((s) => s.value !== 'FLAGGED' || canDecide), [canDecide]);
}

/** Week or month and the filters live in the URL (`?week=2026-12-14&stack=...`) so views are shareable. */
export function useMatrixFilters() {
  const [params, setParams] = useSearchParams();
  const statuses = useMatrixStatuses();
  const today = todayIso();
  const currentWeek = mondayOf(today);
  const currentMonth = monthOf(today);

  const filters: MatrixFilters = useMemo(() => {
    const week = params.get('week');
    const month = params.get('month');
    return {
      view: params.get('view') === 'month' ? 'month' : 'week',
      weekStart: isIsoDate(week) ? mondayOf(week) : currentWeek,
      month: isMonth(month) ? month : currentMonth,
      show: MATRIX_SHOW.find((s) => s.value === params.get('show'))?.value ?? ('both' satisfies MatrixShow),
      stack: params.get('stack') ?? '',
      managerId: params.get('manager') ?? '',
      status: statuses.find((s) => s.value === params.get('status'))?.value ?? ('ALL' satisfies MatrixStatus),
      courseId: params.get('course') ?? '',
      bundleId: params.get('bundle') ?? '',
      q: params.get('q') ?? '',
    };
  }, [params, statuses, currentWeek, currentMonth]);

  const update = useCallback(
    (patch: Partial<Record<Param, string>>, replace = true) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (!v || DEFAULTS[k as Param] === v) next.delete(k);
            else next.set(k, v);
          }
          return next;
        },
        { replace },
      );
    },
    [setParams],
  );

  const weekParam = (week: string) => (week === currentWeek ? '' : week);
  const monthParam = (month: string) => (month === currentMonth ? '' : month);
  const isMonthView = filters.view === 'month';
  const move = (step: number) =>
    isMonthView ? update({ month: monthParam(addMonths(filters.month, step)) }) : update({ week: weekParam(addDays(filters.weekStart, 7 * step)) });

  const setView = (view: MatrixView) => {
    if (view === filters.view) return;
    if (view === 'month') {
      update({ view, month: monthParam(filters.weekStart === currentWeek ? currentMonth : monthOfWeek(filters.weekStart)) });
      return;
    }
    // Back to the week looked at before when it is in this month, else this week, else the month's first week.
    const weeks = monthWeeks(filters.month);
    const week = [filters.weekStart, currentWeek].find((w) => weeks.includes(w)) ?? weeks[0]!;
    update({ view: '', month: '', week: weekParam(week) });
  };

  return {
    filters,
    currentWeek,
    isCurrent: isMonthView ? filters.month === currentMonth : filters.weekStart === currentWeek,
    update,
    setView,
    prev: () => move(-1),
    next: () => move(1),
    current: () => update(isMonthView ? { month: '' } : { week: '' }),
    /** From the Month view to one of its weeks; a new history entry, so Back returns to the month. */
    openWeek: (week: string) => update({ view: '', month: '', week: weekParam(week) }, false),
  };
}
