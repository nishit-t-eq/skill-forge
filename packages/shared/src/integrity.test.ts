import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INTEGRITY_RULES,
  awayPeriods,
  clientIntegrityEventSchema,
  fastAnswerThresholdSeconds,
  focusLostPoints,
  integrityRulesSchema,
  isMobileUserAgent,
  median,
  parseIntegrityRules,
  reviewDecisionSchema,
  sameIntegrityRules,
  scoreIntegrity,
  secondsPerQuestion,
  workingDaysWaited,
  type IntegrityRules,
  type ScoredEventInput,
} from './integrity';

const T0 = Date.parse('2026-12-16T10:00:00.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
/** An event at second `s` of the attempt, with the browser's time in the payload like the server stores it. */
const ev = (type: string, s: number, payload: Record<string, unknown> = {}): ScoredEventInput => ({ type, at: at(s), payload: { clientAt: at(s), ...payload } });
const away = (s: number, seconds: number) => ev('FOCUS_LOST', s, { durationMs: seconds * 1000 });
const score = (events: ScoredEventInput[], policy: IntegrityRules = DEFAULT_INTEGRITY_RULES, questionCount = 10) =>
  scoreIntegrity(events, policy, { questionCount });
const lost = (events: ScoredEventInput[], rule: string) => score(events).breakdown.find((b) => b.rule === rule)?.pointsLost ?? 0;

describe('integrity scoring (spec 6.3, ADR-024)', () => {
  it('starts at 100 and is clean with no events', () => {
    expect(score([])).toEqual({ score: 100, verdict: 'CLEAN', fatal: false, breakdown: [] });
  });

  it('lets the first two times away go free, then 10, then 25 each, capped at 100', () => {
    const r = DEFAULT_INTEGRITY_RULES.rules.FOCUS_LOST;
    expect([1, 2, 3, 4, 5, 6, 9].map((n) => focusLostPoints(n, r))).toEqual([0, 0, 10, 35, 60, 85, 100]);
    expect(lost([away(10, 1), away(60, 1), away(120, 1)], 'FOCUS_LOST')).toBe(10);
  });

  it('counts a blur and a hidden tab at the same moment as one time away', () => {
    const events = [away(10, 5), ev('VISIBILITY_HIDDEN', 10.2, { durationMs: 4800 }), away(100, 3)];
    expect(awayPeriods(events)).toHaveLength(2);
    expect(score(events).breakdown.find((b) => b.rule === 'FOCUS_LOST')?.count).toBe(2);
  });

  it('takes 10 points per whole 30 seconds away, capped at 50', () => {
    expect(lost([away(10, 29)], 'TAB_AWAY_TOTAL_SECONDS')).toBe(0);
    expect(lost([away(10, 45), away(100, 46)], 'TAB_AWAY_TOTAL_SECONDS')).toBe(30);
    expect(lost([away(10, 600)], 'TAB_AWAY_TOTAL_SECONDS')).toBe(50);
  });

  it('takes 20 per full screen exit, capped at 60', () => {
    expect(lost([ev('FULLSCREEN_EXIT', 1)], 'FULLSCREEN_EXIT')).toBe(20);
    expect(lost([1, 2, 3, 4, 5].map((s) => ev('FULLSCREEN_EXIT', s * 10)), 'FULLSCREEN_EXIT')).toBe(60);
  });

  it('scores pastes of 20 characters or more at 25 each, capped at 75, but lists every paste', () => {
    const r = score([ev('PASTE_DETECTED', 1, { chars: 5 }), ev('PASTE_DETECTED', 2, { chars: 20 })]);
    expect(r.breakdown.find((b) => b.rule === 'PASTE_DETECTED')).toMatchObject({ count: 2, pointsLost: 25 });
    expect(lost([1, 2, 3, 4].map((s) => ev('PASTE_DETECTED', s, { chars: 500 })), 'PASTE_DETECTED')).toBe(75);
  });

  it('scores copy tries and blocked shortcuts lightly, with caps', () => {
    expect(lost([1, 2].map((s) => ev('COPY_DETECTED', s, { kind: 'COPY' })), 'COPY_DETECTED')).toBe(10);
    expect(lost([1, 2, 3, 4].map((s) => ev('COPY_DETECTED', s, { kind: 'COPY' })), 'COPY_DETECTED')).toBe(15);
    expect(lost([1, 2, 3, 4, 5, 6, 7].map((s) => ev('BLOCKED_ACTION', s, { action: 'SHORTCUT' })), 'BLOCKED_ACTION')).toBe(10);
  });

  it('takes 40 per developer tools suspicion and 35 per address or browser change', () => {
    expect(score([ev('DEVTOOLS_SUSPECTED', 1)])).toMatchObject({ score: 60, verdict: 'REVIEW' });
    expect(score([ev('IP_UA_CHANGE', 1)])).toMatchObject({ score: 65, verdict: 'REVIEW' });
  });

  it('makes a second tab fatal whatever the score', () => {
    expect(score([ev('DUPLICATE_SESSION', 1)])).toMatchObject({ score: 40, verdict: 'INVALID', fatal: true });
    const relaxed: IntegrityRules = { ...DEFAULT_INTEGRITY_RULES, rules: { ...DEFAULT_INTEGRITY_RULES.rules, DUPLICATE_SESSION: { weight: 10, fatal: false } }, fatal_events: [] };
    expect(score([ev('DUPLICATE_SESSION', 1), ev('DUPLICATE_SESSION', 2)], relaxed)).toMatchObject({ score: 90, verdict: 'CLEAN', fatal: false });
  });

  it('counts a takeover lightly and replaces the refused browser’s second-tab event with it (ADR-029)', () => {
    const refused = ev('DUPLICATE_SESSION', 10, { sessionId: 'b' });
    const moved = ev('EXAM_TAKEOVER', 12, { sessionId: 'b', previousSessionId: 'a' });
    expect(score([refused, moved])).toEqual({
      score: 95,
      verdict: 'CLEAN',
      fatal: false,
      breakdown: [{ rule: 'EXAM_TAKEOVER', label: 'Moved the exam to another browser', count: 1, pointsLost: 5 }],
    });
    // A browser that was refused and never took over is still a second tab.
    expect(score([refused, moved, ev('DUPLICATE_SESSION', 20, { sessionId: 'c' })])).toMatchObject({ verdict: 'INVALID', fatal: true });
    // Capped at 50.
    expect(score(Array.from({ length: 12 }, (_, i) => ev('EXAM_TAKEOVER', i, { sessionId: `s${i}` }))).score).toBe(50);
  });

  it('lets a takeover replace the browser-changed event for the browser it moved to, but not others', () => {
    const refused = ev('DUPLICATE_SESSION', 10, { sessionId: 'b' });
    const moved = ev('EXAM_TAKEOVER', 12, { sessionId: 'b', previousSessionId: 'a', ip: '10.0.0.2', userAgent: 'Firefox' });
    const toNew = ev('IP_UA_CHANGE', 13, { fromIp: '10.0.0.1', toIp: '10.0.0.2', fromUserAgent: 'Chrome', toUserAgent: 'Firefox' });
    expect(score([refused, moved, toNew])).toMatchObject({ score: 95, verdict: 'CLEAN' });
    // A change to some other address or browser still counts.
    const elsewhere = ev('IP_UA_CHANGE', 30, { fromIp: '10.0.0.1', toIp: '203.0.113.9', fromUserAgent: 'Chrome', toUserAgent: 'Firefox' });
    expect(score([refused, moved, toNew, elsewhere]).breakdown).toContainEqual(expect.objectContaining({ rule: 'IP_UA_CHANGE', count: 1, pointsLost: 35 }));
    // Without a takeover the change counts as before.
    expect(score([toNew]).breakdown).toContainEqual(expect.objectContaining({ rule: 'IP_UA_CHANGE', count: 1, pointsLost: 35 }));
  });

  it('scores attempts without takeovers exactly as before the rule existed', () => {
    const { EXAM_TAKEOVER: _unused, ...before } = DEFAULT_INTEGRITY_RULES.rules;
    const oldVersion = parseIntegrityRules({ ...DEFAULT_INTEGRITY_RULES, rules: before });
    expect(oldVersion.rules.EXAM_TAKEOVER).toEqual({ weight: 5, cap: 50 });
    const events = [away(1, 5), away(100, 5), away(200, 40), ev('DUPLICATE_SESSION', 300, { sessionId: 'x' }), ev('PASTE_DETECTED', 5, { chars: 40 })];
    expect(scoreIntegrity(events, oldVersion)).toEqual(scoreIntegrity(events, DEFAULT_INTEGRITY_RULES));
    expect(scoreIntegrity(events, oldVersion)).toMatchObject({ verdict: 'INVALID', fatal: true });
  });

  it('takes 30 for answering too fast, 60 when more than 30% of questions were too fast', () => {
    const fast = (n: number) => Array.from({ length: n }, (_, i) => ev('IMPOSSIBLE_LATENCY', i, { questionKey: `q${i}` }));
    expect(score(fast(1), DEFAULT_INTEGRITY_RULES, 10)).toMatchObject({ score: 70, verdict: 'REVIEW' });
    expect(score(fast(3), DEFAULT_INTEGRITY_RULES, 10).score).toBe(70);
    expect(score(fast(4), DEFAULT_INTEGRITY_RULES, 10).score).toBe(40);
  });

  it('records answer changes and window changes without points', () => {
    expect(score([ev('ANSWER_CHANGED', 1, { questionKey: 'a' }), ev('SESSION_ENVIRONMENT_CHANGE', 2, { change: 'RESIZE' })])).toMatchObject({ score: 100, breakdown: [] });
  });

  it('draws the verdict lines at 80 and 40', () => {
    // 20 points: 80 is still clean.
    expect(score([ev('FULLSCREEN_EXIT', 1)])).toMatchObject({ score: 80, verdict: 'CLEAN' });
    // 3 times away (10) + 45 s away (10) + 1 exit (20) = 40 lost: 60 is review.
    expect(score([away(1, 15), away(100, 15), away(200, 15), ev('FULLSCREEN_EXIT', 300)])).toMatchObject({ score: 60, verdict: 'REVIEW' });
    // 62 points lost: 38 is invalid.
    expect(score([ev('DEVTOOLS_SUSPECTED', 1), ev('FULLSCREEN_EXIT', 2), ev('BLOCKED_ACTION', 3, { action: 'SHORTCUT' })])).toMatchObject({ score: 38, verdict: 'INVALID' });
    expect(score([ev('DEVTOOLS_SUSPECTED', 1), ev('DEVTOOLS_SUSPECTED', 2), ev('DEVTOOLS_SUSPECTED', 3)]).score).toBe(0);
  });

  it('gives the spec 17.3 verdicts', () => {
    // Two tab switches, long ones: held for the manager.
    expect(score([away(60, 50), away(300, 45)]).verdict).toBe('REVIEW');
    // Focus and paste: under review.
    expect(score([away(60, 40), away(300, 30), ev('PASTE_DETECTED', 400, { chars: 180 })]).verdict).toBe('REVIEW');
    // Duplicate tab: invalid.
    expect(score([ev('DUPLICATE_SESSION', 5)]).verdict).toBe('INVALID');
  });

  it('uses the browser time for ordering when present, the server time otherwise', () => {
    const noClient: ScoredEventInput[] = [
      { type: 'FOCUS_LOST', at: at(10), payload: { durationMs: 1000 } },
      { type: 'VISIBILITY_HIDDEN', at: at(10.5), payload: { durationMs: 500 } },
    ];
    expect(awayPeriods(noClient)).toHaveLength(1);
  });
});

describe('integrity policy', () => {
  it('accepts the defaults and rejects a clean minimum at or below the review minimum', () => {
    expect(integrityRulesSchema.safeParse(DEFAULT_INTEGRITY_RULES).success).toBe(true);
    const bad = { ...DEFAULT_INTEGRITY_RULES, verdicts: { CLEAN_MIN_SCORE: 40, REVIEW_MIN_SCORE: 40, INVALID_BELOW: 40 } };
    expect(integrityRulesSchema.safeParse(bad).success).toBe(false);
    const mismatch = { ...DEFAULT_INTEGRITY_RULES, verdicts: { CLEAN_MIN_SCORE: 80, REVIEW_MIN_SCORE: 40, INVALID_BELOW: 30 } };
    expect(integrityRulesSchema.safeParse(mismatch).success).toBe(false);
  });

  it('keeps weights between 0 and 100', () => {
    const heavy = { ...DEFAULT_INTEGRITY_RULES, rules: { ...DEFAULT_INTEGRITY_RULES.rules, IP_UA_CHANGE: { weight: 101 } } };
    expect(integrityRulesSchema.safeParse(heavy).success).toBe(false);
    const negative = { ...DEFAULT_INTEGRITY_RULES, rules: { ...DEFAULT_INTEGRITY_RULES.rules, FULLSCREEN_EXIT: { weight: -1, cap: 60 } } };
    expect(integrityRulesSchema.safeParse(negative).success).toBe(false);
  });

  it('fills missing rules from the defaults when reading a stored policy', () => {
    const old = { starting_score: 100, rules: { FOCUS_LOST: DEFAULT_INTEGRITY_RULES.rules.FOCUS_LOST }, verdicts: DEFAULT_INTEGRITY_RULES.verdicts, fatal_events: ['DUPLICATE_SESSION'] };
    expect(parseIntegrityRules(old)).toEqual(DEFAULT_INTEGRITY_RULES);
    expect(parseIntegrityRules('nonsense')).toEqual(DEFAULT_INTEGRITY_RULES);
  });

  it('compares rule sets regardless of key order', () => {
    const reordered = JSON.parse(JSON.stringify({ verdicts: DEFAULT_INTEGRITY_RULES.verdicts, fatal_events: DEFAULT_INTEGRITY_RULES.fatal_events, rules: DEFAULT_INTEGRITY_RULES.rules, starting_score: 100 }));
    expect(sameIntegrityRules(reordered, DEFAULT_INTEGRITY_RULES)).toBe(true);
    expect(sameIntegrityRules({ ...DEFAULT_INTEGRITY_RULES, fatal_events: [] }, DEFAULT_INTEGRITY_RULES)).toBe(false);
  });
});

describe('fast answers', () => {
  const rule = DEFAULT_INTEGRITY_RULES.rules.IMPOSSIBLE_LATENCY;
  it('uses a 3-second floor until 20 finished attempts, then 15% of the median', () => {
    expect(fastAnswerThresholdSeconds(rule, 40, 19)).toBe(3);
    expect(fastAnswerThresholdSeconds(rule, null, 50)).toBe(3);
    expect(fastAnswerThresholdSeconds(rule, 40, 20)).toBeCloseTo(6);
  });
  it('works out time per question from the saves', () => {
    const t = secondsPerQuestion(T0, [
      { questionKey: 'a', at: T0 + 30_000 },
      { questionKey: 'b', at: T0 + 32_000 },
      { questionKey: 'a', at: T0 + 40_000 },
      { questionKey: 'c', at: T0 + 100_000 },
    ]);
    expect(Object.fromEntries(t)).toEqual({ a: 30, b: 2, c: 60 });
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

describe('working days waited', () => {
  it('counts weekdays after the start up to today, without holidays', () => {
    // Wednesday 16 Dec to Monday 21 Dec: Thu, Fri, Mon.
    expect(workingDaysWaited('2026-12-16', '2026-12-21')).toBe(3);
    expect(workingDaysWaited('2026-12-16', '2026-12-16')).toBe(0);
    expect(workingDaysWaited('2026-12-18', '2026-12-20')).toBe(0);
    // Christmas Day is a holiday: Tue 22 Dec to Mon 28 Dec is Wed, Thu, Mon.
    expect(workingDaysWaited('2026-12-22', '2026-12-28', new Set(['2026-12-25']))).toBe(3);
    expect(workingDaysWaited('2026-12-22', '2026-12-28')).toBe(4);
  });
});

describe('event input', () => {
  it('accepts the documented events and nothing extra', () => {
    expect(clientIntegrityEventSchema.safeParse({ type: 'FOCUS_LOST', at: at(1), durationMs: 1200 }).success).toBe(true);
    expect(clientIntegrityEventSchema.safeParse({ type: 'PASTE_DETECTED', at: at(1), chars: 40, questionKey: 'abc' }).success).toBe(true);
    expect(clientIntegrityEventSchema.safeParse({ type: 'DUPLICATE_SESSION', at: at(1) }).success).toBe(false);
    expect(clientIntegrityEventSchema.safeParse({ type: 'FOCUS_LOST', at: at(1), durationMs: 5, score: 100 }).success).toBe(false);
  });
  it('spots phones and tablets by user agent', () => {
    expect(isMobileUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148')).toBe(true);
    expect(isMobileUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8)')).toBe(true);
    expect(isMobileUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0')).toBe(false);
    expect(isMobileUserAgent(null)).toBe(false);
  });
});

describe('review decisions', () => {
  it('needs a note of at least 10 characters and allows give-back only when voiding', () => {
    expect(reviewDecisionSchema.safeParse({ action: 'CONFIRM_FAIL', note: 'too short' }).success).toBe(false);
    expect(reviewDecisionSchema.safeParse({ action: 'CONFIRM_FAIL', note: '   padded        ' }).success).toBe(false);
    expect(reviewDecisionSchema.safeParse({ action: 'VOID', note: 'Network kept dropping.', giveBack: true }).success).toBe(true);
    expect(reviewDecisionSchema.safeParse({ action: 'APPROVE_PASS', note: 'Looks fine to me.', giveBack: true }).success).toBe(false);
  });
});
