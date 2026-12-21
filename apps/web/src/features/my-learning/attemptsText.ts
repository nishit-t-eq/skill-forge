/** "2 of 3 attempts used", or with no limit "2 attempts used, no limit" (spec 5.6). */
export const attemptsText = (used: number, allowed: number | null) =>
  allowed == null
    ? `${used} attempt${used === 1 ? '' : 's'} used, no limit`
    : `${used} of ${allowed} attempts used`;
