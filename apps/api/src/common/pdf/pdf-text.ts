import { fontRuns, letters, pdfClean, type FontRun, type PdfFont } from './pdf-fonts';

type Doc = PDFKit.PDFDocument;

/** Space from one line to the next, and from the top of a line to its baseline, per point of font size. */
const LEADING = 1.36;
const BASELINE = 1.02;
/** Widths are kept per 1000 points of font size. */
const UNITS = 1000;

interface Run extends FontRun {
  width: number;
}

interface Line {
  runs: Run[];
  width: number;
}

export interface TextStyle {
  size: number;
  bold?: boolean;
}

export interface TextBox extends TextStyle {
  color: string;
  width: number;
  align?: 'left' | 'right' | 'center';
  /** Longer text is cut on the last line and ends with "…". */
  maxLines?: number;
  link?: string;
}

/**
 * Draws text in any supported script (TD-RC2). pdfkit draws one font at a time, so lines are measured,
 * wrapped and cut here and each stretch of one script is placed on a shared baseline. One per document.
 */
export class PdfText {
  constructor(private readonly doc: Doc) {}

  /** Height of `lines` lines at this size. */
  static height(size: number, lines = 1): number {
    return lines * size * LEADING;
  }

  /** Draws the text with its top left corner at x, y and returns the height used. */
  draw(text: string, x: number, y: number, box: TextBox): number {
    const lines = wrap(text, box);
    const { doc } = this;
    doc.fillColor(box.color);
    lines.forEach((line, i) => {
      const width = (line.width * box.size) / UNITS;
      let at = x + (box.align === 'right' ? box.width - width : box.align === 'center' ? (box.width - width) / 2 : 0);
      const top = y + i * box.size * LEADING;
      const start = at;
      for (const run of line.runs) {
        this.use(run.font, box.size);
        // The typed text goes with shaped letters, so copying, searching and screen readers get real words.
        if (run.font.shaped) doc.markContent('Span', { actual: run.text });
        doc.text(run.text, at, top + box.size * BASELINE, { lineBreak: false, baseline: 'alphabetic' });
        if (run.font.shaped) doc.endMarkedContent();
        at += (run.width * box.size) / UNITS;
      }
      if (box.link) doc.link(start, top, width, box.size * LEADING, box.link);
    });
    return PdfText.height(box.size, lines.length);
  }

  /** Lines the text takes in a box. */
  countLines(text: string, box: TextStyle & { width: number; maxLines?: number }): number {
    return wrap(text, box).length;
  }

  /** The largest size from `max` down to `min` (half points) at which the text fits on one line. */
  fitSize(text: string, width: number, max: number, min: number, bold = false): number {
    const natural = measure(pdfClean(text).trim(), bold).width;
    if (natural === 0) return max;
    return Math.max(min, Math.min(max, Math.floor(((width * UNITS) / natural) * 2) / 2));
  }

  private use(font: PdfFont, size: number): void {
    // pdfkit takes an opened fontkit font as well as a file; its types only list files.
    this.doc.font(font.font as unknown as Buffer).fontSize(size);
  }
}

/** Measures word by word (a word keeps the spaces after it), as pdfkit draws. */
function measure(text: string, bold: boolean): Line {
  const line: Line = { runs: [], width: 0 };
  for (const word of text.match(/[^ ]+ */g) ?? []) append(line, word, bold);
  return line;
}

function append(line: Line, word: string, bold: boolean): void {
  for (const run of fontRuns(word, bold)) {
    const width = run.font.font.layout(run.text).advanceWidth;
    const last = line.runs[line.runs.length - 1];
    // Joined only after a space: pdfkit shapes from space to space, so the widths still add up.
    if (last && last.font === run.font && last.text.endsWith(' ')) {
      last.text += run.text;
      last.width += width;
    } else line.runs.push({ ...run, width });
    line.width += width;
  }
}

/** Lines of cleaned text. Reads no further than the last line, so a very long cell costs no more than a short one. */
function wrap(raw: string, box: TextStyle & { width: number; maxLines?: number }): Line[] {
  const bold = box.bold ?? false;
  const room = (box.width * UNITS) / box.size;
  const max = box.maxLines ?? Infinity;
  const words = pdfClean(raw).trim().match(/[^ ]+ */g) ?? [];
  const lines: string[] = [];
  let current = '';
  let width = 0;
  for (let i = 0; i < words.length; i++) {
    let word = words[i]!;
    let bare = measure(word.trimEnd(), bold).width;
    if (current !== '' && width + bare > room) {
      if (lines.length === max - 1) return [...lines.map((l) => measure(l, bold)), cut(current + word, bold, room)];
      lines.push(current.trimEnd());
      current = '';
      width = 0;
    }
    while (bare > room) {
      // One word wider than the line (a long address or code).
      if (lines.length === max - 1) return [...lines.map((l) => measure(l, bold)), cut(word, bold, room)];
      const start = startThatFits(word, bold, room);
      lines.push(start);
      word = word.slice(start.length);
      bare = measure(word.trimEnd(), bold).width;
    }
    current += word;
    width += measure(word, bold).width;
  }
  if (current !== '') lines.push(current.trimEnd());
  return lines.map((l) => measure(l, bold));
}

/** The longest start of one word that fits: after punctuation where possible, never inside a letter. */
function startThatFits(word: string, bold: boolean, room: number): string {
  let out = '';
  let width = 0;
  let good = 0;
  for (const letter of letters(word)) {
    width += measure(letter, bold).width;
    if (out !== '' && width > room) break;
    out += letter;
    if (/[-/@._]$/.test(letter)) good = out.length;
  }
  return good > out.length / 2 ? out.slice(0, good) : out;
}

/** The start of `text` that fits with "…" after it. */
function cut(text: string, bold: boolean, room: number): Line {
  let out = '';
  let width = measure('…', bold).width;
  for (const letter of letters(text)) {
    width += measure(letter, bold).width;
    if (width > room) break;
    out += letter;
  }
  return measure(`${out.trimEnd()}…`, bold);
}
