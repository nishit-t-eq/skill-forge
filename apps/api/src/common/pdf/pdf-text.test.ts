import { existsSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';
import { readPdf } from '../../test/read-pdf';
import { fontRuns, letters, PDF_FONT_DIR, PDF_OPTIONS, pdfClean } from './pdf-fonts';
import { PdfText, type TextBox } from './pdf-text';

/** Word, glyph numbers and total width as HarfBuzz (the reference shaping engine) gives them for these font files. */
const HARFBUZZ: [string, number[], number][] = [
  ['श्रीकृष्ण', [317, 33, 56, 36, 255, 70], 2780],
  ['चतुर्वेदी', [61, 71, 34, 84, 514, 73, 33], 2551],
  ['क्षितिज', [551, 90, 545, 71, 63], 2547],
  ['शर्मिष्ठा', [85, 591, 80, 785, 469, 31], 2385],
  ['पूर्णिमा', [76, 35, 596, 70, 785, 80, 31], 2407],
  ['राष्ट्रीय', [82, 31, 467, 508, 33, 81], 2091],
  ['रुद्र', [493, 306], 1129],
  ['पढ़ाई', [76, 226, 31, 7, 506], 1881],
  ['જીજ્ઞેશ', [458, 130, 65, 51], 2359],
  ['બ્રહ્મભટ્ટ', [226, 415, 44, 374], 2804],
  ['ક્ષમા', [129, 45, 57], 1576],
  ['પ્રિયંકા', [655, 224, 46, 5, 21, 57], 2203],
  ['માર્ગદર્શિકા', [45, 57, 23, 131, 38, 668, 51, 677, 21, 57], 3698],
  ['ઊર્મિલા', [12, 667, 45, 677, 48, 57], 2663],
  ['Žižek', [318, 76, 319, 72, 78], 2398],
  ['Nguyễn', [49, 74, 88, 92, 795, 81], 3685],
];

const runs = (text: string) => fontRuns(pdfClean(text), false).map((r) => [r.font.font.postscriptName.replace('-Regular', ''), r.text]);

async function draw(boxes: [string, Partial<TextBox>][]): Promise<{ pdf: Buffer; heights: number[] }> {
  const doc = new PDFDocument({ ...PDF_OPTIONS, size: 'A4', margin: 0 });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', resolve));
  const text = new PdfText(doc);
  let y = 20;
  const heights = boxes.map(([value, box]) => {
    const height = text.draw(value, 20, y, { size: 10, color: '#000000', width: 500, ...box });
    y += height;
    return height;
  });
  doc.end();
  await done;
  return { pdf: Buffer.concat(chunks), heights };
}

describe('PDF fonts (TD-RC2)', () => {
  it('ships the licence of every bundled font', () => {
    for (const family of ['NotoSans', 'NotoSansDevanagari', 'NotoSansGujarati']) {
      for (const file of ['Regular.ttf', 'Bold.ttf', 'OFL.txt']) expect(existsSync(join(PDF_FONT_DIR, `${family}-${file}`)), `${family}-${file}`).toBe(true);
    }
  });

  it.each(HARFBUZZ)('shapes %s with the right combined letters', (word, glyphs, width) => {
    const [run, ...rest] = fontRuns(word, false);
    expect(rest).toEqual([]);
    const shaped = run!.font.font.layout(word);
    expect(shaped.glyphs.map((g) => g.id)).toEqual(glyphs);
    expect(Math.round(shaped.advanceWidth)).toBe(width);
  });

  it('picks the font per stretch of text', () => {
    expect(runs('Priya प्रिया शर्मा (L2) ક્ષમા 7')).toEqual([
      ['NotoSans', 'Priya '],
      ['NotoSansDevanagari', 'प्रिया शर्मा '],
      ['NotoSans', '(L2) '],
      ['NotoSansGujarati', 'ક્ષમા '],
      ['NotoSans', '7'],
    ]);
    expect(runs('Łukasz Дмитрий Γιώργος Nguyễn €5 ₹500…')).toEqual([['NotoSans', 'Łukasz Дмитрий Γιώργος Nguyễn €5 ₹500…']]);
    // The full stop of Hindi (danda) is not in the Gujarati font.
    expect(runs('ક્ષમા।')).toEqual([['NotoSansGujarati', 'ક્ષમા'], ['NotoSansDevanagari', '।']]);
  });

  it('shows "?" for scripts without a font and drops characters that are never drawn', () => {
    expect(runs('山田 عمر 😀')).toEqual([['NotoSans', '?? ??? ?']]);
    expect(pdfClean('one\ntwo\tthree\u0000\u00ad\u200e\u202e')).toBe('one two three');
    // A letter typed as letter + accent is the same as the single letter.
    expect(pdfClean('e\u0301')).toBe('é');
    // Joiners change how letters combine, so they stay in Indian scripts and go elsewhere.
    expect(runs('क्\u200dष a\u200db')).toEqual([['NotoSansDevanagari', 'क्\u200dष '], ['NotoSans', 'ab']]);
  });

  it('never cuts inside a combined letter', () => {
    expect(letters('क्षितिज')).toEqual(['क्षि', 'ति', 'ज']);
    expect(letters('બ્રહ્મ')).toEqual(['બ્ર', 'હ્મ']);
  });
});

describe('PdfText', () => {
  it('embeds only the fonts and letters used, and keeps the text readable by machines', async () => {
    const { pdf } = await draw([['Course', { bold: true }], ['कार्यस्थल सुरक्षा (Level 2)', {}], ['ક્ષમા પટેલ', { align: 'right' }]]);
    const read = readPdf(pdf);
    expect(read.fonts).toEqual(['NotoSans-Bold', 'NotoSans-Regular', 'NotoSansDevanagari-Regular', 'NotoSansGujarati-Regular']);
    expect(read.text.split('\n')).toEqual(['Course', 'कार्यस्थल सुरक्षा ', '(Level 2)', 'ક્ષમા પટેલ']);
    expect(pdf.length).toBeLessThan(25_000);
  });

  it('wraps at spaces, breaks long addresses after punctuation and ends cut text with "…"', async () => {
    const { pdf, heights } = await draw([
      ['one two three four five six', { width: 60 }],
      ['someone.with.a.long.address@training.example.com', { width: 100 }],
      ['one two three four five six', { width: 60, maxLines: 1 }],
      ['', {}],
    ]);
    expect(readPdf(pdf).text.split('\n')).toEqual(['one two', 'three four', 'five six', 'someone.with.a.', 'long.address@', 'training.example.', 'com', 'one two thr…']);
    expect(heights.map((h) => Math.round(h / PdfText.height(10)))).toEqual([3, 4, 1, 0]);
  });

  it('makes long text smaller, down to a limit, to fit one line', () => {
    const text = new PdfText(new PDFDocument(PDF_OPTIONS));
    expect(text.fitSize('Short', 500, 30, 14)).toBe(30);
    expect(text.fitSize('A rather long course title for one line', 400, 30, 14)).toBeLessThan(30);
    expect(text.fitSize('Very long '.repeat(50), 400, 30, 14)).toBe(14);
  });
});
