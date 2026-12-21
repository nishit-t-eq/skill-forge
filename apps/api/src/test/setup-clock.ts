import { clock } from '../common/clock';

/**
 * Every API test file runs with the server clock pinned inside the demo week (Dec 14–18, 2026), so rules
 * such as "overdue", "due soon", expiry and retention cutoffs give the same results on any day. The clock
 * still moves forward from there during the file. A test that needs another moment calls `clock.pin(...)`
 * and pins `TEST_NOW` again when it is done.
 */
export const TEST_NOW = '2026-12-16T10:00:00Z';

clock.pin(TEST_NOW);
