import { describe, expect, it } from 'vitest';
import { canonicalJson, diffSnapshots, snapshotHash, type CourseSnapshot } from './course-snapshot';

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
    const shuffled = Object.fromEntries(Object.entries(base).reverse()) as unknown as CourseSnapshot;
    expect(snapshotHash(shuffled)).toBe(snapshotHash(base));
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
    expect(snapshotHash({ ...base, estimatedHours: 2.5 })).not.toBe(snapshotHash(base));
  });

  it('marks the first version', () => {
    expect(diffSnapshots(null, base, names)).toEqual([{ field: 'initial', label: 'First published version' }]);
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
      { field: 'content', label: 'File settings changed: Intro.pdf', before: 'Main, 100% required', after: 'Main, 80% required' },
      { field: 'content', label: 'File added', after: 'Cheat sheet.md' },
      { field: 'content', label: 'File removed', before: 'Demo.mp4' },
    ]);
  });

  it('notices a new order and reports nothing when nothing changed', () => {
    const items = base.config.contentItems as unknown[];
    expect(diffSnapshots(base, { ...base, config: { contentItems: [...items].reverse() } }, names)).toEqual([
      { field: 'content', label: 'Files reordered' },
    ]);
    expect(diffSnapshots(base, structuredClone(base), names)).toEqual([]);
  });
});
