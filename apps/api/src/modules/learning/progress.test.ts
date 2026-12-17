import { describe, expect, it } from 'vitest';
import { allowanceSeconds, applyReport, contentDone, enrollmentPercent, markdownSeconds, mergeRanges } from './progress';

const A = '01900000-0000-7000-8000-00000000000a';
const at = (s: number) => new Date(Date.UTC(2026, 11, 17, 9, 0, s));
const video = { durationSeconds: 100, pageCount: null, requiredSeconds: 5 };

describe('allowanceSeconds', () => {
  it('credits nothing on the first report, real time plus 5 seconds later, and never more than 30', () => {
    expect(allowanceSeconds(null, at(0))).toBe(0);
    expect(allowanceSeconds(at(0), at(15))).toBe(20);
    expect(allowanceSeconds(at(0), at(59))).toBe(30);
    expect(allowanceSeconds(at(10), at(0))).toBe(5);
  });
});

describe('applyReport', () => {
  it('counts each second of a video once', () => {
    let r = applyReport({}, { kind: 'VIDEO', assetId: A, from: 0, to: 15 }, 20, video);
    expect(r).toMatchObject({ credited: 15, percent: 15 });
    r = applyReport(r.units, { kind: 'VIDEO', assetId: A, from: 5, to: 20 }, 20, video);
    expect(r.units.ranges).toEqual([[0, 20]]);
    expect(r.percent).toBe(20);
  });

  it('does not credit a jump to the end of a video beyond the real time', () => {
    const r = applyReport({}, { kind: 'VIDEO', assetId: A, from: 0, to: 100 }, 20, video);
    expect(r).toMatchObject({ credited: 20, percent: 20 });
    const jump = applyReport({}, { kind: 'VIDEO', assetId: A, from: 99, to: 100 }, 20, video);
    expect(jump.percent).toBe(1);
  });

  it('counts a PDF page after 5 seconds on screen', () => {
    const pdf = { durationSeconds: null, pageCount: 4, requiredSeconds: 5 };
    let r = applyReport({}, { kind: 'PDF', assetId: A, page: 1 }, 3, pdf);
    expect(r.percent).toBe(0);
    r = applyReport(r.units, { kind: 'PDF', assetId: A, page: 1 }, 3, pdf);
    expect(r.percent).toBe(25);
    r = applyReport(r.units, { kind: 'PDF', assetId: A, page: 9 }, 20, pdf);
    expect(r).toMatchObject({ credited: 0, percent: 25 });
  });

  it('needs the end and the reading time for other files', () => {
    const doc = { durationSeconds: null, pageCount: null, requiredSeconds: 40 };
    let r = applyReport({}, { kind: 'DOCUMENT', assetId: A, reachedEnd: true }, 20, doc);
    expect(r.percent).toBe(74);
    r = applyReport(r.units, { kind: 'DOCUMENT', assetId: A, reachedEnd: false }, 20, doc);
    expect(r).toMatchObject({ percent: 100, units: { seconds: 40, reachedEnd: true } });
    expect(applyReport({}, { kind: 'DOCUMENT', assetId: A, reachedEnd: false }, 20, doc).percent).toBe(25);
  });
});

describe('helpers', () => {
  it('merges overlapping ranges and drops empty ones', () => {
    expect(
      mergeRanges([
        [10, 20],
        [0, 5],
        [4, 12],
        [30, 30],
      ]),
    ).toEqual([[0, 20]]);
  });

  it('works out reading time for Markdown within bounds', () => {
    expect(markdownSeconds(10)).toBe(5);
    expect(markdownSeconds(12_000)).toBe(300);
    expect(markdownSeconds(10_000_000)).toBe(600);
  });

  it('works out content completion and the enrollment percent', () => {
    const items = [
      { role: 'PRIMARY' as const, requiredPct: 90, percent: 45 },
      { role: 'SUPPLEMENTAL' as const, requiredPct: 0, percent: 0 },
    ];
    expect(contentDone(items)).toBe(false);
    expect(enrollmentPercent(items, false, false)).toBe(50);
    expect(enrollmentPercent(items, true, false)).toBe(45);
    expect(enrollmentPercent(items, true, true)).toBe(100);
    expect(contentDone([{ ...items[0]!, percent: 90 }])).toBe(true);
    expect(enrollmentPercent([], false, false)).toBe(100);
  });
});
