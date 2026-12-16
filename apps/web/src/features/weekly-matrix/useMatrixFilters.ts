import { addDays, mondayOf } from '@skillforge/shared';
import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { isIsoDate, todayIso } from '@/lib/formatters';
import { MATRIX_STATUSES, type MatrixFilters, type MatrixStatus } from './matrixApi';

function asStatus(value: string | null): MatrixStatus {
  return MATRIX_STATUSES.find((s) => s.value === value)?.value ?? 'ALL';
}

/** Week and filters live in the URL (`?week=2026-12-14&stack=...`) so views are shareable. */
export function useMatrixFilters() {
  const [params, setParams] = useSearchParams();
  const currentWeek = mondayOf(todayIso());
  const weekParam = params.get('week');

  const filters: MatrixFilters = useMemo(
    () => ({
      weekStart: isIsoDate(weekParam) ? mondayOf(weekParam) : currentWeek,
      stack: params.get('stack') ?? '',
      managerId: params.get('manager') ?? '',
      status: asStatus(params.get('status')),
      q: params.get('q') ?? '',
    }),
    [params, weekParam, currentWeek],
  );

  const update = useCallback(
    (patch: Partial<Record<'week' | 'stack' | 'manager' | 'status' | 'q', string>>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (!v || (k === 'status' && v === 'ALL')) next.delete(k);
            else next.set(k, v);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  const goToWeek = useCallback(
    (weekStart: string) => update({ week: weekStart === currentWeek ? '' : weekStart }),
    [update, currentWeek],
  );

  return {
    filters,
    currentWeek,
    isCurrentWeek: filters.weekStart === currentWeek,
    update,
    prevWeek: () => goToWeek(addDays(filters.weekStart, -7)),
    nextWeek: () => goToWeek(addDays(filters.weekStart, 7)),
    thisWeek: () => goToWeek(currentWeek),
  };
}
