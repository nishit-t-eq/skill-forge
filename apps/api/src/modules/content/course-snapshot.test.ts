import { describe, expect, it } from 'vitest';
import type { FrozenQuestion, FrozenTest } from '@skillforge/shared';
import {
  diffGuided,
  canonicalJson,
  diffSnapshots,
  diffTests,
  snapshotHash,
  type CourseSnapshot,
} from './course-snapshot';
import { publishSnapshot } from './test-freeze';

const A = '00000000-0000-7000-8000-00000000000a';
const B = '00000000-0000-7000-8000-00000000000b';
const C = '00000000-0000-7000-8000-00000000000c';
const names = new Map([
  [A, 'Intro.pdf'],
  [B, 'Demo.mp4'],
  [C, 'Cheat sheet.md'],
]);

const base: CourseSnapshot = {
  moduleType: 'ASSET_QUIZ',
  estimatedHours: 2,
  passingScore: 70,
  maxAttempts: 3,
  timeLimitMinutes: null,
  isProctored: false,
  config: {
    contentItems: [
      { assetId: A, role: 'PRIMARY', requiredPct: 100 },
      { assetId: B, role: 'SUPPLEMENTAL', requiredPct: 0 },
    ],
  },
};

describe('course snapshots', () => {
  it('gives the same hash whatever the key order', () => {
    const shuffled = Object.fromEntries(
      Object.entries(base).reverse(),
    ) as unknown as CourseSnapshot;
    expect(snapshotHash(shuffled)).toBe(snapshotHash(base));
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}',
    );
    expect(snapshotHash({ ...base, estimatedHours: 2.5 })).not.toBe(snapshotHash(base));
  });

  it('marks the first version', () => {
    expect(diffSnapshots(null, base, names)).toEqual([
      { field: 'initial', label: 'First published version' },
    ]);
  });

  it('lists setting changes and file changes in plain words', () => {
    const next: CourseSnapshot = {
      ...base,
      estimatedHours: 3,
      maxAttempts: null,
      config: {
        contentItems: [
          { assetId: A, role: 'PRIMARY', requiredPct: 80 },
          { assetId: C, role: 'SUPPLEMENTAL', requiredPct: 0 },
        ],
      },
    };
    expect(diffSnapshots(base, next, names)).toEqual([
      { field: 'estimatedHours', label: 'Estimated hours', before: 2, after: 3 },
      { field: 'maxAttempts', label: 'Allowed attempts', before: 3, after: 'Unlimited' },
      {
        field: 'content',
        label: 'File settings changed: Intro.pdf',
        before: 'Main, 100% required',
        after: 'Main, 80% required',
      },
      { field: 'content', label: 'File added', after: 'Cheat sheet.md' },
      { field: 'content', label: 'File removed', before: 'Demo.mp4' },
    ]);
  });

  it('notices a new order and reports nothing when nothing changed', () => {
    const items = base.config.contentItems as unknown[];
    expect(
      diffSnapshots(base, { ...base, config: { contentItems: [...items].reverse() } }, names),
    ).toEqual([{ field: 'content', label: 'Files reordered' }]);
    expect(diffSnapshots(base, structuredClone(base), names)).toEqual([]);
  });
});

describe('diffTests', () => {
  const q = (key: string, prompt = `Question ${key}`): FrozenQuestion => ({
    key,
    type: 'MCQ_SINGLE',
    prompt,
    options: [
      { id: 'a', text: 'Yes', isCorrect: true },
      { id: 'b', text: 'No', isCorrect: false },
    ],
    explanation: null,
    hint: null,
    points: 1,
    difficulty: 'EASY',
    tags: [],
    rule: null,
  });
  const test = (questions: FrozenQuestion[] | undefined, over: Partial<FrozenTest> = {}) =>
    ({
      selection: { mode: 'FIXED', questionIds: (questions ?? []).map((x) => x.key) },
      shuffle: true,
      revealRule: 'NEVER',
      hintsAllowed: false,
      questions,
      ...over,
    }) as FrozenTest;

  it('reports added, removed, reordered and changed questions and settings', () => {
    const before = test([q('1'), q('2'), q('3')]);
    const after = test([q('3'), q('1', 'Question one, reworded'), q('4')], {
      revealRule: 'AFTER_EACH_ATTEMPT',
    });
    expect(diffTests(before, after)).toEqual([
      { field: 'test', label: 'Show answers', before: 'Never', after: 'After each attempt' },
      {
        field: 'test',
        label: 'Question changed',
        before: 'Question 1',
        after: 'Question one, reworded',
      },
      { field: 'test', label: 'Question added', after: 'Question 4' },
      { field: 'test', label: 'Question removed', before: 'Question 2' },
      { field: 'test', label: 'Questions reordered' },
    ]);
  });

  it('reports a test added or removed, and a changed fixed list on drafts without frozen questions', () => {
    expect(diffTests(null, test([q('1')]))).toEqual([
      { field: 'test', label: 'Test added', after: '1 question' },
    ]);
    expect(diffTests(test([q('1')]), null)).toEqual([
      { field: 'test', label: 'Test removed', before: '1 question' },
    ]);
    const a = test(undefined, { selection: { mode: 'FIXED', questionIds: ['x'] } });
    const b = test(undefined, { selection: { mode: 'FIXED', questionIds: ['x', 'y'] } });
    expect(diffTests(a, b)).toEqual([{ field: 'test', label: 'Questions changed' }]);
    expect(diffTests(a, a)).toEqual([]);
  });
});

describe('diffGuided', () => {
  const read = (key: string, title: string) => ({ key, type: 'READING' as const, title, bodyMd: 'Text', assetId: null, requiredPct: 100 });
  it('lists steps added, removed, changed and moved', () => {
    const prev = [read('step-0001', 'One'), read('step-0002', 'Two'), read('step-0003', 'Three')];
    const next = [read('step-0002', 'Two'), read('step-0001', 'One, edited'), read('step-0004', 'Four')];
    expect(diffGuided(prev, next)).toEqual([
      { field: 'guided', label: 'Step changed', before: 'Reading or file: One', after: 'Reading or file: One, edited' },
      { field: 'guided', label: 'Step added', after: 'Reading or file: Four' },
      { field: 'guided', label: 'Step removed', before: 'Reading or file: Three' },
      { field: 'guided', label: 'Steps reordered' },
    ]);
    expect(diffGuided(prev, prev)).toEqual([]);
    expect(diffGuided(null, null)).toEqual([]);
  });

  it('keeps the hash of a version published before certificates existed (ADR-018)', () => {
    const old = publishSnapshot(base, []).snapshot;
    const withOff = publishSnapshot({ ...base, config: { ...base.config, certificate: null } }, []).snapshot;
    const withDisabled = publishSnapshot({ ...base, config: { ...base.config, certificate: { enabled: false, validMonths: 6 } } }, []).snapshot;
    expect(snapshotHash(withOff)).toBe(snapshotHash(old));
    expect(snapshotHash(withDisabled)).toBe(snapshotHash(old));
    const on = publishSnapshot({ ...base, config: { ...base.config, certificate: { enabled: true, validMonths: 12 } } }, []).snapshot;
    expect(on.config.certificate).toEqual({ enabled: true, validMonths: 12 });
    expect(snapshotHash(on)).not.toBe(snapshotHash(old));
  });

  it('names a change to the certificate setting', () => {
    const on = { ...base, config: { ...base.config, certificate: { enabled: true, validMonths: null } } };
    expect(diffSnapshots(base, on, names)).toEqual([
      { field: 'certificate', label: 'Certificate when passed', before: 'Off', after: 'On, never expires' },
    ]);
  });
});
