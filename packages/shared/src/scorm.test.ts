import { describe, expect, it } from 'vitest';
import {
  CMI_12,
  CMI_2004,
  compareCmiKeys,
  formatIsoDuration,
  formatTimespan12,
  parseIsoDuration,
  parseTimespan12,
  scaledToPercent,
  scormCommitSchema,
  scormOutcome,
  sessionSeconds,
  type ScormBoot,
} from './scorm';
import { scormRuntime, type ScormFrameMessage } from './scorm-runtime';

const boot = (over: Partial<ScormBoot> = {}): ScormBoot => ({
  version: '2004',
  mode: 'normal',
  sessionId: '00000000-0000-4000-8000-000000000001',
  model: over.version === '1.2' ? CMI_12 : CMI_2004,
  ro: { 'cmi.entry': 'ab-initio', 'cmi.learner_name': 'Avery Stone', 'cmi.credit': 'credit', 'cmi.mode': 'normal' },
  values: {},
  debounceMs: 1000,
  parentOrigin: 'https://skillforge.test',
  ...over,
});

function engine(over: Partial<ScormBoot> = {}) {
  const posted: ScormFrameMessage[] = [];
  const api = scormRuntime(null, { ...boot(over), post: (m) => posted.push(m) });
  return { api, posted };
}

describe('SCORM 2004 API object', () => {
  it('follows the session states and error codes', () => {
    const { api } = engine();
    expect(api.GetValue('cmi.location')).toBe('');
    expect(api.GetLastError()).toBe('122');
    expect(api.Terminate('')).toBe('false');
    expect(api.GetLastError()).toBe('112');
    expect(api.Initialize('')).toBe('true');
    expect(api.Initialize('')).toBe('false');
    expect(api.GetLastError()).toBe('103');
    expect(api.Terminate('')).toBe('true');
    expect(api.SetValue('cmi.location', 'p2')).toBe('false');
    expect(api.GetLastError()).toBe('133');
    expect(api.Terminate('')).toBe('false');
    expect(api.GetLastError()).toBe('113');
    expect(api.GetErrorString('113')).toBe('Termination After Termination');
  });

  it('reads launch values, defaults and keywords; refuses unset, read-only and write-only elements', () => {
    const { api } = engine();
    api.Initialize('');
    expect(api.GetValue('cmi.learner_name')).toBe('Avery Stone');
    expect(api.GetValue('cmi.completion_status')).toBe('unknown');
    expect(api.GetValue('cmi.score._children')).toBe('scaled,raw,min,max');
    expect(api.GetValue('cmi.location')).toBe('');
    expect(api.GetLastError()).toBe('403');
    expect(api.SetValue('cmi.learner_name', 'x')).toBe('false');
    expect(api.GetLastError()).toBe('404');
    api.SetValue('cmi.session_time', 'PT5M');
    expect(api.GetValue('cmi.session_time')).toBe('');
    expect(api.GetLastError()).toBe('405');
    expect(api.GetValue('cmi.nonsense')).toBe('');
    expect(api.GetLastError()).toBe('401');
    expect(api.SetValue('cmi.interactions._count', '3')).toBe('false');
    expect(api.GetLastError()).toBe('404');
  });

  it('checks types and ranges', () => {
    const { api } = engine();
    api.Initialize('');
    expect(api.SetValue('cmi.completion_status', 'done')).toBe('false');
    expect(api.GetLastError()).toBe('406');
    expect(api.SetValue('cmi.score.scaled', '1.5')).toBe('false');
    expect(api.GetLastError()).toBe('407');
    expect(api.SetValue('cmi.score.scaled', 'abc')).toBe('false');
    expect(api.GetLastError()).toBe('406');
    expect(api.SetValue('cmi.score.scaled', '0.85')).toBe('true');
    expect(api.SetValue('cmi.session_time', '5 minutes')).toBe('false');
    expect(api.SetValue('cmi.session_time', 'PT1H2M3.5S')).toBe('true');
    expect(api.SetValue('cmi.suspend_data', 'x'.repeat(64001))).toBe('false');
    expect(api.SetValue('cmi.suspend_data', 'x'.repeat(64000))).toBe('true');
  });

  it('grows collections one entry at a time and counts them', () => {
    const { api } = engine();
    api.Initialize('');
    expect(api.SetValue('cmi.interactions.1.id', 'q2')).toBe('false');
    expect(api.GetLastError()).toBe('351');
    expect(api.SetValue('cmi.interactions.0.id', 'q1')).toBe('true');
    expect(api.SetValue('cmi.interactions.0.type', 'choice')).toBe('true');
    expect(api.SetValue('cmi.interactions.1.id', 'q2')).toBe('true');
    expect(api.GetValue('cmi.interactions._count')).toBe('2');
    expect(api.SetValue('cmi.interactions.0.correct_responses.0.pattern', 'a')).toBe('true');
    expect(api.GetValue('cmi.interactions.0.correct_responses._count')).toBe('1');
  });

  it('resumes from saved values and posts every commit with all values', () => {
    const { api, posted } = engine({ values: { 'cmi.location': 'page-3', 'cmi.suspend_data': 'abc' } });
    api.Initialize('');
    expect(api.GetValue('cmi.location')).toBe('page-3');
    api.SetValue('cmi.completion_status', 'completed');
    api.Commit('');
    api.Terminate('');
    expect(posted.map((p) => p.kind)).toEqual(['initialize', 'commit', 'terminate']);
    expect(posted[2]!.values).toMatchObject({ 'cmi.location': 'page-3', 'cmi.completion_status': 'completed' });
  });

  it('commits by itself a while after the last change, in a window', () => {
    const timers: (() => void)[] = [];
    const sent: unknown[] = [];
    const listeners: Record<string, () => void> = {};
    const win = {
      top: { postMessage: (m: unknown, origin: string) => sent.push([m, origin]) },
      setTimeout: (fn: () => void) => timers.push(fn),
      clearTimeout: () => undefined,
      addEventListener: (t: string, fn: () => void) => (listeners[t] = fn),
    } as unknown as Parameters<typeof scormRuntime>[0] & Record<string, unknown>;
    scormRuntime(win, boot());
    const api = win!.API_1484_11 as ReturnType<typeof scormRuntime>;
    api.Initialize('');
    api.SetValue('cmi.location', 'a');
    api.SetValue('cmi.location', 'b');
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual([expect.objectContaining({ kind: 'commit' }), 'https://skillforge.test']);
    listeners.pagehide!();
    expect(sent[2]).toEqual([expect.objectContaining({ kind: 'unload' }), 'https://skillforge.test']);
  });

  it('can be inlined: its source text runs on its own', () => {
    const source = `(${scormRuntime.toString()})(null, boot)`;
    const run = new Function('boot', `return ${source};`) as (b: unknown) => ReturnType<typeof scormRuntime>;
    const api = run({ ...boot(), post: () => undefined });
    expect(api.Initialize('')).toBe('true');
  });
});

describe('SCORM 1.2 API object', () => {
  it('uses SCORM 1.2 names and codes', () => {
    const listeners: Record<string, () => void> = {};
    const win = {
      top: { postMessage: () => undefined },
      location: { origin: 'https://skillforge.test' },
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      addEventListener: (t: string, fn: () => void) => (listeners[t] = fn),
    } as unknown as Parameters<typeof scormRuntime>[0] & Record<string, unknown>;
    scormRuntime(win, boot({ version: '1.2', ro: { 'cmi.core.student_name': 'Stone, Avery' } }));
    const api = win!.API as Record<string, (...a: string[]) => string>;
    expect(win!.API_1484_11).toBeUndefined();
    expect(api.LMSGetValue!('cmi.core.lesson_status')).toBe('');
    expect(api.LMSGetLastError!()).toBe('301');
    expect(api.LMSInitialize!('')).toBe('true');
    expect(api.LMSGetValue!('cmi.core.lesson_status')).toBe('not attempted');
    expect(api.LMSGetValue!('cmi.core.student_name')).toBe('Stone, Avery');
    expect(api.LMSSetValue!('cmi.core.score.raw', '120')).toBe('false');
    expect(api.LMSGetLastError!()).toBe('405');
    expect(api.LMSSetValue!('cmi.core.score.raw', '80')).toBe('true');
    expect(api.LMSSetValue!('cmi.core.session_time', '0000:12:30')).toBe('true');
    expect(api.LMSSetValue!('cmi.interactions.0.id', 'q1')).toBe('true');
    expect(api.LMSGetValue!('cmi.interactions.0.id')).toBe('');
    expect(api.LMSGetLastError!()).toBe('404');
    expect(api.LMSGetValue!('cmi.core.score._count')).toBe('');
    expect(api.LMSGetLastError!()).toBe('203');
    expect(api.LMSFinish!('')).toBe('true');
  });
});

describe('completion rule', () => {
  it('passes on completed and passed, or completed with a score at the pass mark', () => {
    expect(scormOutcome('2004', { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed' }, null).passed).toBe(true);
    expect(scormOutcome('2004', { 'cmi.completion_status': 'completed', 'cmi.score.scaled': '0.7' }, 70).passed).toBe(true);
    expect(scormOutcome('2004', { 'cmi.completion_status': 'completed', 'cmi.score.scaled': '0.69' }, 70).passed).toBe(false);
    expect(scormOutcome('2004', { 'cmi.completion_status': 'incomplete', 'cmi.success_status': 'passed' }, 70).passed).toBe(false);
    // A SCO that reports a failure is not passed by its score.
    expect(scormOutcome('2004', { 'cmi.completion_status': 'completed', 'cmi.success_status': 'failed', 'cmi.score.scaled': '0.9' }, 70).passed).toBe(false);
    // Score worked out from raw, min and max when scaled is missing.
    const o = scormOutcome('2004', { 'cmi.completion_status': 'completed', 'cmi.score.raw': '8', 'cmi.score.max': '10', 'cmi.score.min': '0' }, 70);
    expect(o).toMatchObject({ passed: true, scaled: 0.8 });
    expect(scaledToPercent(o.scaled)).toBe(80);
  });

  it('reads SCORM 1.2 lesson status and score', () => {
    expect(scormOutcome('1.2', { 'cmi.core.lesson_status': 'passed' }, null)).toMatchObject({ completion: 'completed', success: 'passed', passed: true });
    expect(scormOutcome('1.2', { 'cmi.core.lesson_status': 'completed', 'cmi.core.score.raw': '75' }, 70).passed).toBe(true);
    expect(scormOutcome('1.2', { 'cmi.core.lesson_status': 'failed', 'cmi.core.score.raw': '75' }, 70).passed).toBe(false);
    expect(scormOutcome('1.2', { 'cmi.core.lesson_status': 'incomplete' }, 70).completion).toBe('incomplete');
  });
});

describe('time and keys', () => {
  it('parses and formats durations', () => {
    expect(parseIsoDuration('PT1H2M3.5S')).toBe(3723.5);
    expect(parseIsoDuration('P1D')).toBe(86400);
    expect(parseIsoDuration('P')).toBeNull();
    expect(parseIsoDuration('PT')).toBeNull();
    expect(parseTimespan12('0001:30:00')).toBe(5400);
    expect(parseTimespan12('1:30')).toBeNull();
    expect(formatIsoDuration(3723)).toBe('PT1H2M3S');
    expect(formatTimespan12(3723)).toBe('0001:02:03');
    expect(sessionSeconds('2004', { 'cmi.session_time': 'P3D' })).toBe(24 * 3600);
    expect(sessionSeconds('1.2', { 'cmi.core.session_time': 'bad' })).toBe(0);
  });

  it('sorts collection indexes as numbers, id first', () => {
    const keys = ['cmi.interactions.10.id', 'cmi.interactions.2.type', 'cmi.interactions.2.id', 'cmi.location'];
    expect([...keys].sort(compareCmiKeys)).toEqual(['cmi.interactions.2.id', 'cmi.interactions.2.type', 'cmi.interactions.10.id', 'cmi.location']);
  });

  it('limits commits', () => {
    const values = Object.fromEntries(Array.from({ length: 6001 }, (_, i) => [`k${i}`, 'v']));
    expect(scormCommitSchema.safeParse({ sessionId: '00000000-0000-4000-8000-000000000001', kind: 'commit', values }).success).toBe(false);
  });
});
