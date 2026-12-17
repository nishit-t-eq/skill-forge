import { roundHours } from './matrix';

/** Bench time below this on a day is not worth booking (ADR-009, ADR-012). */
export const MIN_BOOKABLE_HOURS = 0.5;
/** How far ahead the scheduler looks for bench time (ADR-012). */
export const EFFORT_SEARCH_WEEKS = 26;

export interface EffortCourse {
  courseId: string;
  hours: number;
}

export interface EffortBlock {
  date: string;
  courseId: string;
  hours: number;
}

export interface EffortPlan {
  blocks: EffortBlock[];
  /** Last day with a block, or null when nothing could be booked. */
  finishDate: string | null;
  requiredHours: number;
  scheduledHours: number;
  /** Hours that did not fit in the search window; 0 means the plan is complete. */
  shortfallHours: number;
  /** Last day searched, for the "Only Xh of Yh fit by <date>" message. */
  searchedUntil: string | null;
}

/**
 * Effort-based scheduling (spec 4.8, ADR-012). Walks the given working days in order; each day books
 * min(hoursPerDay, free bench hours), skipping days with less than 0.5h, and fills the courses in
 * bundle order. When a course is covered mid-day, the rest of that day goes to the next course, so
 * one day can hold blocks of two courses. Stops when every course is covered.
 */
export function planEffortSchedule(input: {
  courses: readonly EffortCourse[];
  days: readonly { date: string; freeHours: number }[];
  hoursPerDay: number;
}): EffortPlan {
  const requiredHours = roundHours(input.courses.reduce((n, c) => n + c.hours, 0));
  const blocks: EffortBlock[] = [];
  let ci = 0;
  let leftInCourse = input.courses[0]?.hours ?? 0;
  let scheduled = 0;
  let finishDate: string | null = null;

  for (const day of input.days) {
    if (ci >= input.courses.length) break;
    let available = roundHours(Math.min(input.hoursPerDay, day.freeHours));
    if (available < MIN_BOOKABLE_HOURS) continue;
    while (available > 0 && ci < input.courses.length) {
      const take = roundHours(Math.min(available, leftInCourse));
      if (take > 0) {
        blocks.push({ date: day.date, courseId: input.courses[ci]!.courseId, hours: take });
        scheduled = roundHours(scheduled + take);
        available = roundHours(available - take);
        leftInCourse = roundHours(leftInCourse - take);
        finishDate = day.date;
      }
      if (leftInCourse <= 0) {
        ci += 1;
        leftInCourse = input.courses[ci]?.hours ?? 0;
      }
    }
  }
  return {
    blocks,
    finishDate,
    requiredHours,
    scheduledHours: scheduled,
    shortfallHours: roundHours(Math.max(0, requiredHours - scheduled)),
    searchedUntil: input.days.at(-1)?.date ?? null,
  };
}
