import { openSync, type Font, type FontLayout } from 'fontkit';
import { join } from 'node:path';

/**
 * Fonts for every PDF the app draws (TD-RC2): Noto Sans for Latin, Greek and Cyrillic, with Noto Sans
 * Devanagari and Noto Sans Gujarati for those scripts, bundled in `assets/fonts` (SIL Open Font License).
 * Each file embeds only the letters it uses. A character none of them has is drawn as "?".
 */
export const PDF_FONT_DIR = join(__dirname, '..', '..', '..', 'assets', 'fonts');

const FAMILIES = ['NotoSans', 'NotoSansDevanagari', 'NotoSansGujarati'] as const;
const LATIN = 0;
const DEVANAGARI = 1;
const GUJARATI = 2;

/** One family in one weight. */
export interface PdfFont {
  family: number;
  bold: boolean;
  font: Font;
  /** True when letters join and move (Devanagari, Gujarati): the drawn order is not the typed order. */
  shaped: boolean;
}

/** A stretch of text drawn with one font. */
export interface FontRun {
  font: PdfFont;
  text: string;
}

/** Shaped words kept per font: reports repeat names and statuses, while ids never repeat, so it is emptied when full. */
const SHAPED_WORDS = 2_000;

/** Ids, numbers and dates: letters and digits that need no shaping, only their widths, and rarely repeat. */
const CODE = /^(?=.*\d)[\w.:-]{2,} ?$/;

const joined = (parts: FontLayout[]): FontLayout => ({
  glyphs: parts.flatMap((p) => p.glyphs),
  positions: parts.flatMap((p) => p.positions),
  advanceWidth: parts.reduce((s, p) => s + p.advanceWidth, 0),
});

/**
 * Opens a font whose `layout` remembers recent words. pdfkit's own cache grows with every new word until the
 * file ends (1.8 GB for a 5,000-row audit log), so documents turn it off (`PDF_OPTIONS`) and use this one.
 * pdfkit scales the positions it gets by 1000 / unitsPerEm; for these fonts that is 1, so sharing them is safe.
 */
function openFont(file: string): Font {
  const font = openSync(join(PDF_FONT_DIR, file));
  if (font.unitsPerEm !== 1000) throw new Error(`${file}: expected 1000 units per em`);
  const shape = font.layout.bind(font);
  const recent = new Map<string, FontLayout>();
  font.layout = (text) => {
    let run = recent.get(text);
    if (!run) {
      run = CODE.test(text) ? joined([...text].map((ch) => font.layout(ch))) : shape(text);
      if (recent.size >= SHAPED_WORDS) recent.clear();
      recent.set(text, run);
    }
    return run;
  };
  return font;
}

/** For every `new PDFDocument`: see `openFont`. */
export const PDF_OPTIONS = { fontLayoutCache: false };

// Opened once for the life of the process: parsing is most of the cost of a small PDF.
const opened = new Map<string, PdfFont>();

export function pdfFont(family: number, bold: boolean): PdfFont {
  const key = `${FAMILIES[family]}-${bold ? 'Bold' : 'Regular'}`;
  let f = opened.get(key);
  if (!f) {
    f = { family, bold, font: openFont(`${key}.ttf`), shaped: family !== LATIN };
    opened.set(key, f);
  }
  return f;
}

const has = (family: number, code: number) => pdfFont(family, false).font.hasGlyphForCodePoint(code);

const DEVANAGARI_LETTER = /\p{Script=Devanagari}/u;
const GUJARATI_LETTER = /\p{Script=Gujarati}/u;
/** Marks and joiners belong to the letter before them, so they stay in its font. */
const ATTACHED = /\p{M}|\u200c|\u200d/u;
/** Direction marks, soft hyphens and the like: never drawn. */
const INVISIBLE = /[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]|\p{Variation_Selector}/u;
const CONTROL = /\p{Cc}/u;
/** Printable ASCII: one run, no checks per letter. */
const PLAIN = /^[ -~]*$/;

/** One line of drawable text: line breaks and tabs become spaces, other control characters go. */
export function pdfClean(text: string): string {
  if (PLAIN.test(text)) return text;
  let out = '';
  for (const ch of text.normalize('NFC')) {
    if (ch === '\n' || ch === '\r' || ch === '\t' || ch === '\u00a0') out += ' ';
    else if (!CONTROL.test(ch) && !INVISIBLE.test(ch)) out += ch;
  }
  return out;
}

/** Splits cleaned text into stretches of one font each. */
export function fontRuns(text: string, bold: boolean): FontRun[] {
  if (text === '') return [];
  if (PLAIN.test(text)) return [{ font: pdfFont(LATIN, bold), text }];
  const runs: { family: number; text: string }[] = [];
  let current = -1;
  const add = (family: number, ch: string) => {
    const last = runs[runs.length - 1];
    if (last && last.family === family) last.text += ch;
    else runs.push({ family, text: ch });
    current = family;
  };
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ATTACHED.test(ch)) {
      const own = DEVANAGARI_LETTER.test(ch) ? DEVANAGARI : GUJARATI_LETTER.test(ch) ? GUJARATI : current;
      // A mark no font has (or one with nothing before it to attach to) is left out rather than shown as "?".
      if (own >= 0 && has(own, code) && !(own === LATIN && (code === 0x200c || code === 0x200d))) add(own, ch);
    } else if (DEVANAGARI_LETTER.test(ch) && has(DEVANAGARI, code)) add(DEVANAGARI, ch);
    else if (GUJARATI_LETTER.test(ch) && has(GUJARATI, code)) add(GUJARATI, ch);
    // A space stays with the word before it, so a name is one run.
    else if (ch === ' ' && current >= 0) add(current, ch);
    else if (has(LATIN, code)) add(LATIN, ch);
    else {
      const other = [DEVANAGARI, GUJARATI].find((f) => has(f, code));
      add(other ?? LATIN, other === undefined ? '?' : ch);
    }
  }
  return runs.map((r) => ({ font: pdfFont(r.family, bold), text: r.text }));
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** Virama (the sign that joins two consonants) at the end of a piece, with or without a joiner after it. */
const JOINS_NEXT = /(?:\u094d|\u0acd)(?:\u200c|\u200d)?$/u;

/** The smallest pieces a word may be cut into: whole letters with their marks, combined letters kept together. */
export function letters(text: string): string[] {
  const out: string[] = [];
  for (const { segment } of segmenter.segment(text)) {
    const last = out.length - 1;
    if (last >= 0 && JOINS_NEXT.test(out[last]!)) out[last] += segment;
    else out.push(segment);
  }
  return out;
}
