/** The part of fontkit (the font engine inside pdfkit) used here; its own types need a newer module setting. */
declare module 'fontkit' {
  export interface FontLayout {
    glyphs: { id: number }[];
    positions: { xAdvance: number }[];
    advanceWidth: number;
  }
  export interface Font {
    postscriptName: string;
    unitsPerEm: number;
    hasGlyphForCodePoint(codePoint: number): boolean;
    layout(text: string): FontLayout;
  }
  export function openSync(path: string): Font;
}
