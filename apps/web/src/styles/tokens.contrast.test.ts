import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * WCAG 2.1 AA contrast for the design tokens, in both themes: 4.5:1 for text, 3:1 for control borders and
 * other meaningful non-text marks. The browser accessibility tests (`pnpm e2e`) check real pages; this
 * test catches a token change that breaks a pair before any page is built.
 */

type Tokens = Record<string, string>;

function readTokens(): { light: Tokens; dark: Tokens } {
  const css = ['./tokens.css', './index.css'].map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
  const light: Tokens = {};
  const dark: Tokens = {};
  const blocks = /(:root|\[data-theme=["']dark["']\])\s*\{([^}]*)\}/g;
  for (const [, selector, body] of css.matchAll(blocks)) {
    const target = selector === ':root' ? light : dark;
    for (const [, name, value] of body!.matchAll(/--([\w-]+):\s*(#[0-9A-Fa-f]{6})\b/g)) target[name!] = value!.toUpperCase();
  }
  return { light, dark: { ...light, ...dark } };
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** `fg` drawn at `alpha` opacity over `bg`, as the browser paints it. */
function over(fg: string, bg: string, alpha: number): string {
  const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map((i) => Math.round(alpha * channel(fg, i) + (1 - alpha) * channel(bg, i)).toString(16).padStart(2, '0')).join('')}`;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const SURFACES = ['bg-app', 'bg-surface', 'bg-surface-subtle', 'bg-surface-hover', 'nav-bg'];
const TEXT = 4.5;
const NON_TEXT = 3;

/**
 * [foreground, backgrounds, minimum, foreground opacity]. Tokens or literal colours (the matrix cells use
 * white text or the completed-cell token, and their hours line is drawn at 90% opacity).
 */
const PAIRS: Array<[string, string[], number, number?]> = [
  ['text-primary', [...SURFACES, 'brand-primary-soft'], TEXT],
  ['text-secondary', [...SURFACES, 'brand-primary-soft', 'pill-review-bg'], TEXT],
  ['text-muted', [...SURFACES, 'brand-primary-soft', 'pill-review-bg'], TEXT],
  ['brand-text', [...SURFACES, 'brand-primary-soft'], TEXT],
  ['brand-text-on-primary', ['brand-primary', 'brand-primary-hover'], TEXT],
  ['nav-icon-active-fg', ['nav-icon-active-bg'], TEXT],
  ['nav-icon-default', ['nav-bg'], TEXT],
  ['pill-dept-fg', ['pill-dept-bg'], TEXT],
  ['pill-floating-fg', ['pill-floating-bg'], TEXT],
  ['pill-dedicated-fg', ['pill-dedicated-bg'], TEXT],
  ['pill-review-fg', ['pill-review-bg', 'bg-surface', 'bg-surface-subtle'], TEXT],
  ['#FFFFFF', ['cell-bg-active', 'cell-bg-active-alt', 'cell-bg-exam', 'cell-bg-warn'], TEXT, 0.9],
  ['cell-fg-completed', ['cell-bg-completed'], TEXT, 0.9],
  ['border-strong', ['bg-app', 'bg-surface', 'bg-surface-subtle', 'bg-surface-hover'], NON_TEXT],
  ['brand-primary', ['bg-app', 'bg-surface', 'bg-surface-subtle'], NON_TEXT],
];

describe('design token contrast (WCAG 2.1 AA)', () => {
  const themes = readTokens();
  for (const [theme, tokens] of Object.entries(themes)) {
    const colour = (name: string) => (name.startsWith('#') ? name : tokens[name]);
    it.each(PAIRS)(`${theme}: %s`, (fg, bgs, min, alpha = 1) => {
      expect(colour(fg), fg).toMatch(/^#/);
      const failing = bgs
        .map((bg) => ({ bg, ratio: contrast(over(colour(fg)!, colour(bg)!, alpha), colour(bg)!) }))
        .filter(({ ratio }) => !(ratio >= min))
        .map(({ bg, ratio }) => `${fg} on ${bg}: ${ratio.toFixed(2)}:1 (needs ${min}:1)`);
      expect(failing).toEqual([]);
    });
  }
});
