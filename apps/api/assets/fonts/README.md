# Fonts for PDF files

Noto Sans (Latin, Greek, Cyrillic), Noto Sans Devanagari and Noto Sans Gujarati, regular and bold: the unhinted
static TrueType files from https://github.com/notofonts/notofonts.github.io (versions 2.015, 2.007 and 2.106),
unchanged. Licence: SIL Open Font License 1.1, one `*-OFL.txt` file per family; keep it next to the fonts.

`src/common/pdf/pdf-fonts.ts` loads them. PDFs embed only the letters they use.
