import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScormBoot } from '@skillforge/shared';
import { LocalDiskStorage } from '../content/storage/local-disk.storage';
import { parseManifest, ScormPackageError } from './manifest';
import { injectRuntime, mimeFor, packageHeaders } from './package-files';
import { importScormZip, looksLikeZip } from './package-import';
import { extractZip, listZip } from './zip-reader';
import { buildZip, type ZipInput } from './zip-writer';

const TENANT = '0190f5c2-7d7a-7c3e-8a4b-1234567890ab';
const PACKAGE = '0190f5c2-7d7a-7c3e-8a4b-0000000000aa';
const LIMITS = { maxFiles: 50, maxUnpackedBytes: 1024 * 1024 };

const manifest2004 = (resources: string, organizations?: string) => `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="m1" version="1"
  xmlns="http://www.imsglobal.org/xsd/imscp_v1p1"
  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_v1p3"
  xmlns:imsss="http://www.imsglobal.org/xsd/imsss">
  <metadata><schema>ADL SCORM</schema><schemaversion>2004 4th Edition</schemaversion></metadata>
  <organizations default="org1">
    ${
      organizations ??
      `<organization identifier="org1"><title>Sample course</title>
      <item identifier="i1" identifierref="r1" parameters="?lang=en"><title>Lesson</title>
        <imsss:sequencing><imsss:objectives><imsss:primaryObjective objectiveID="p" satisfiedByMeasure="true">
          <imsss:minNormalizedMeasure>0.8</imsss:minNormalizedMeasure></imsss:primaryObjective></imsss:objectives></imsss:sequencing>
      </item></organization>`
    }
  </organizations>
  <resources>${resources}</resources>
</manifest>`;
const sco = (id = 'r1', href = 'index.html', base = '') =>
  `<resource identifier="${id}" type="webcontent" adlcp:scormType="sco" href="${href}"${base ? ` xml:base="${base}"` : ''}><file href="${href}"/></resource>`;

const problemsOf = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (err) {
    if (err instanceof ScormPackageError) return err.problems;
    throw err;
  }
  throw new Error('expected a ScormPackageError');
};

describe('SCORM manifest parsing', () => {
  it('reads a SCORM 2004 manifest: version, title, launch page with parameters and mastery', () => {
    const m = parseManifest(manifest2004(sco()), new Set(['imsmanifest.xml', 'index.html']));
    expect(m.version).toBe('2004');
    expect(m.schemaVersion).toBe('2004 4th Edition');
    expect(m.title).toBe('Sample course');
    expect(m.launch.href).toBe('index.html?lang=en');
    expect(m.resources).toHaveLength(1);
    expect(m.organizations[0]!.items[0]!.title).toBe('Lesson');
  });

  it('resolves xml:base for the launch file', () => {
    const m = parseManifest(manifest2004(sco('r1', 'start.html', 'content/')), new Set(['content/start.html']));
    expect(m.launch.href.startsWith('content/start.html')).toBe(true);
  });

  it('reads a SCORM 1.2 manifest', () => {
    const xml = `<?xml version="1.0"?>
<manifest identifier="m" xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2" xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2">
  <metadata><schema>ADL SCORM</schema><schemaversion>1.2</schemaversion></metadata>
  <organizations default="o"><organization identifier="o"><title>Old course</title>
    <item identifier="i" identifierref="r"><title>One</title><adlcp:masteryscore>75</adlcp:masteryscore></item>
  </organization></organizations>
  <resources><resource identifier="r" type="webcontent" adlcp:scormtype="sco" href="a.htm"/></resources>
</manifest>`;
    const m = parseManifest(xml, new Set(['a.htm']));
    expect(m.version).toBe('1.2');
    expect(m.launch.href).toBe('a.htm');
  });

  it('refuses DOCTYPE and entity declarations (XXE and entity expansion)', () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE m [<!ENTITY x SYSTEM "file:///etc/passwd">]><manifest>&x;</manifest>`;
    expect(problemsOf(() => parseManifest(xxe, new Set()))[0]).toMatch(/DOCTYPE|entit/i);
  });

  it('refuses packages with several SCOs, no SCO, an external launch address or a missing launch file', () => {
    const two = manifest2004(
      sco('r1') + sco('r2', 'b.html'),
      `<organization identifier="org1"><title>T</title><item identifier="a" identifierref="r1"><title>A</title></item><item identifier="b" identifierref="r2"><title>B</title></item></organization>`,
    );
    expect(problemsOf(() => parseManifest(two, new Set(['index.html', 'b.html']))).join(' ')).toMatch(/2 separate lessons/);
    const asset = manifest2004(`<resource identifier="r1" type="webcontent" adlcp:scormType="asset" href="index.html"/>`);
    expect(problemsOf(() => parseManifest(asset, new Set(['index.html']))).join(' ')).toMatch(/SCO/);
    expect(problemsOf(() => parseManifest(manifest2004(sco('r1', 'https://evil.example/x.html')), new Set())).join(' ')).toMatch(/another website/);
    expect(problemsOf(() => parseManifest(manifest2004(sco()), new Set(['other.html']))).join(' ')).toMatch(/index\.html/);
  });

  it('refuses a manifest with no organization', () => {
    const xml = manifest2004(sco(), '');
    expect(problemsOf(() => parseManifest(xml, new Set(['index.html']))).length).toBeGreaterThan(0);
  });
});

describe('SCORM ZIP safety', () => {
  let dir: string;
  let storage: LocalDiskStorage;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-scorm-'));
    storage = new LocalDiskStorage(join(dir, 'store'));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  let n = 0;
  const zipFile = async (files: ZipInput[]) => {
    const p = join(dir, `z${n++}.zip`);
    await writeFile(p, buildZip(files));
    return p;
  };
  const refusal = async (files: ZipInput[], limits = LIMITS): Promise<ScormPackageError> => {
    try {
      await listZip(await zipFile(files), limits);
    } catch (err) {
      if (err instanceof ScormPackageError) return err;
      throw err;
    }
    throw new Error('expected a refusal');
  };
  const good: ZipInput[] = [
    { name: 'imsmanifest.xml', data: manifest2004(sco()) },
    { name: 'index.html', data: '<!doctype html><html><head><title>x</title></head><body>Hi</body></html>' },
    { name: 'css/site.css', data: 'body{}' },
  ];

  it('checks the ZIP signature', () => {
    expect(looksLikeZip(buildZip(good))).toBe(true);
    expect(looksLikeZip(Buffer.from('%PDF-1.7'))).toBe(false);
  });

  it('lists a normal package', async () => {
    const entries = await listZip(await zipFile(good), LIMITS);
    expect(entries.map((e) => e.path).sort()).toEqual(['css/site.css', 'imsmanifest.xml', 'index.html']);
  });

  it('refuses parent-folder paths and absolute paths (zip-slip)', async () => {
    expect((await refusal([...good, { name: '../evil.html', data: 'x' }])).problems.join(' ')).toMatch(/path|folder|unsafe/i);
    expect((await refusal([...good, { name: 'a/../../evil.html', data: 'x' }])).problems.length).toBeGreaterThan(0);
    expect((await refusal([...good, { name: '/etc/evil', data: 'x' }])).problems.length).toBeGreaterThan(0);
    expect((await refusal([...good, { name: 'C:/evil', data: 'x' }])).problems.length).toBeGreaterThan(0);
  });

  it('refuses symbolic links', async () => {
    const err = await refusal([...good, { name: 'link', data: '/etc/passwd', mode: 0o120777 }]);
    expect(err.problems.join(' ')).toMatch(/link/i);
  });

  it('refuses too many files and too much unpacked data (zip bomb)', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, data: 'x' }));
    expect((await refusal([...good, ...many], { maxFiles: 5, maxUnpackedBytes: 1e9 })).problems.join(' ')).toMatch(/files/i);
    const bomb = { name: 'big.bin', data: Buffer.alloc(200_000) }; // compresses to a few hundred bytes
    expect((await refusal([...good, bomb], { maxFiles: 50, maxUnpackedBytes: 100_000 })).problems.join(' ')).toMatch(/MB|large|size|unpack/i);
  });

  it('refuses an entry whose real size is larger than its header claims', async () => {
    const p = await zipFile([...good, { name: 'liar.bin', data: Buffer.alloc(50_000), claimedSize: 10 }]);
    await expect(importScormZip(storage, p, TENANT, PACKAGE, LIMITS)).rejects.toBeInstanceOf(ScormPackageError);
  });

  it('refuses it also when the disk is slow to open the file, without an error nobody handles', async () => {
    const slow = async (_entry: unknown, stream: NodeJS.ReadableStream) => {
      await sleep(50);
      return (await text(stream)).length;
    };
    const liar = await zipFile([{ name: 'liar.bin', data: Buffer.alloc(50_000), claimedSize: 10 }]);
    await expect(extractZip(liar, LIMITS, slow)).rejects.toMatchObject({ problems: [expect.stringMatching(/damaged/)] });
    await expect(extractZip(await zipFile([{ name: 'a.txt', data: 'hello' }]), LIMITS, slow)).resolves.toEqual({ files: 1, bytes: 5 });
  });

  it('explains a manifest inside a folder, and a ZIP with no manifest', async () => {
    const nested = good.map((f) => ({ ...f, name: `course/${f.name}` }));
    await expect(importScormZip(storage, await zipFile(nested), TENANT, PACKAGE, LIMITS)).rejects.toMatchObject({
      problems: [expect.stringMatching(/inside the folder “course”/)],
    });
    await expect(importScormZip(storage, await zipFile([{ name: 'a.txt', data: 'x' }]), TENANT, PACKAGE, LIMITS)).rejects.toMatchObject({
      problems: [expect.stringMatching(/no imsmanifest\.xml/)],
    });
  });

  it('refuses a file that is not a ZIP', async () => {
    const p = join(dir, 'not.zip');
    await writeFile(p, 'not a zip at all');
    await expect(listZip(p, LIMITS)).rejects.toBeInstanceOf(ScormPackageError);
  });

  it('unpacks a good package into the package folder', async () => {
    const result = await importScormZip(storage, await zipFile(good), TENANT, PACKAGE, LIMITS);
    expect(result.fileCount).toBe(3);
    expect(result.manifest.launch.href).toBe('index.html?lang=en');
    const key = storage.packageFileKey(TENANT, PACKAGE, 'css/site.css');
    expect((await readFile(storage.localPath(key))).toString()).toBe('body{}');
    await storage.removePackage(TENANT, PACKAGE);
  });
});

describe('SCORM package files', () => {
  const boot: ScormBoot = {
    version: '2004',
    mode: 'normal',
    sessionId: '0190f5c2-7d7a-7c3e-8a4b-0000000000bb',
    model: [],
    ro: { 'cmi.learner_name': 'Doe, </script><script>alert(1)</script>' },
    values: {},
    debounceMs: 5000,
    parentOrigin: 'https://sf.example',
  };

  it('adds the runtime at the top of <head>, before the package scripts, and escapes the boot data', () => {
    const html = '<!DOCTYPE html><html><head><script src="x.js"></script></head><body></body></html>';
    const out = injectRuntime(html, boot);
    expect(out.indexOf('API_1484_11')).toBeGreaterThan(0);
    expect(out.indexOf('API_1484_11')).toBeLessThan(out.indexOf('x.js'));
    expect(out).not.toContain('</script><script>alert(1)');
    // A page with no <head> or <html> still gets the runtime.
    expect(injectRuntime('<p>Hello</p>', boot)).toContain('API_1484_11');
  });

  it('sends a sandbox policy without allow-same-origin, nosniff, and correct types', () => {
    const h = packageHeaders('https://sf.example');
    const csp = h['Content-Security-Policy']!;
    expect(csp).toMatch(/sandbox allow-scripts allow-forms;/);
    expect(csp).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups/);
    expect(csp).toMatch(/object-src 'none'/);
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(mimeFor('a/b.HTML')).toMatch(/^text\/html/);
    expect(mimeFor('x.js')).toMatch(/javascript/);
    expect(mimeFor('x.svg')).toBe('image/svg+xml');
    expect(mimeFor('x.unknown')).toBe('application/octet-stream');
  });
});
