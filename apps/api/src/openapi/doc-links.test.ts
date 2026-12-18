import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './permission-matrix';

/** Markdown without fenced code blocks, so example text is not read as links or headings. */
const prose = (text: string) => text.replace(/^(```|~~~)[\s\S]*?^\1/gm, '');

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, repeats numbered. */
export function anchorsOf(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  for (const m of prose(markdown).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const text = m[1]!.replace(/`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  for (const m of markdown.matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) anchors.add(m[1]!);
  return anchors;
}

function markdownFiles(): string[] {
  const docs = join(REPO_ROOT, 'docs');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : name.endsWith('.md') ? [full] : [];
    });
  return [join(REPO_ROOT, 'README.md'), ...walk(docs)];
}

describe('links in README.md and docs/', () => {
  const files = markdownFiles();

  it('works out heading anchors as GitHub does', () => {
    const anchors = anchorsOf(
      '# 13. File storage limits and purge\n## Turn `email` on\n## A & B\n## A & B\n```\n# not a heading\n```',
    );
    expect([...anchors]).toEqual([
      '13-file-storage-limits-and-purge',
      'turn-email-on',
      'a--b',
      'a--b-1',
    ]);
  });

  it('finds the documents', () => {
    expect(files.map((f) => relative(REPO_ROOT, f))).toEqual(
      expect.arrayContaining([
        'README.md',
        'docs/operations-runbook.md',
        'docs/permission-matrix.md',
      ]),
    );
  });

  it.each(files.map((f) => [relative(REPO_ROOT, f), f]))(
    'every relative link in %s points to a file and heading that exist',
    (_name, file) => {
      const text = readFileSync(file, 'utf8');
      const broken: string[] = [];
      for (const m of prose(text).matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
        const target = m[1]!;
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // https:, mailto: and other schemes
        const [pathPart, anchor] = target.split('#') as [string, string | undefined];
        const resolved = pathPart ? join(dirname(file), decodeURIComponent(pathPart)) : file;
        if (!existsSync(resolved)) {
          broken.push(`${target}: no such file`);
          continue;
        }
        if (
          anchor &&
          resolved.endsWith('.md') &&
          !anchorsOf(readFileSync(resolved, 'utf8')).has(anchor)
        )
          broken.push(`${target}: no such heading`);
      }
      expect(broken).toEqual([]);
    },
  );
});
