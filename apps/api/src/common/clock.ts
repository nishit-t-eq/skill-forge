/**
 * The server's single source of "now" for anything date-based: overdue and due-soon rules, "today",
 * expiry checks, retention cutoffs and the timestamps the server writes.
 *
 * Production always uses the real time. Tests and local development can pin the clock (`clock.pin`, or
 * the `SKILLFORGE_FIXED_NOW` setting, which the configuration refuses in production) so results do not
 * change with the calendar. A pinned clock still moves forward from the pinned moment, so durations,
 * ordering and short time windows behave as usual.
 *
 * Not for: measuring durations, per-minute rate-limit windows in Redis, token lifetimes or file ages on
 * disk. Those compare against other real clocks and keep using `Date.now()`.
 */
let offsetMs = 0;

export const clock = {
  /** The current moment. */
  now(): Date {
    return new Date(Date.now() + offsetMs);
  },
  /** The current moment in milliseconds since 1970. */
  ms(): number {
    return Date.now() + offsetMs;
  },
  /** Today's date in UTC, as YYYY-MM-DD. Business dates use the company time zone instead (`common/company-time`, ADR-030). */
  todayUtc(): string {
    return clock.now().toISOString().slice(0, 10);
  },
  /** Pins the clock so that "now" is `at`; it keeps moving forward from there. */
  pin(at: Date | string): void {
    const t = (typeof at === 'string' ? new Date(at) : at).getTime();
    if (!Number.isFinite(t)) throw new Error(`Cannot pin the clock to an invalid time: ${String(at)}`);
    offsetMs = t - Date.now();
  },
  /** Back to the real time. */
  reset(): void {
    offsetMs = 0;
  },
  isPinned(): boolean {
    return offsetMs !== 0;
  },
};
