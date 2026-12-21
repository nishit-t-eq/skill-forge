import { XMLParser } from 'fast-xml-parser';
import { SCORM_LIMITS, type ScormManifest, type ScormManifestItem, type ScormManifestResource, type ScormVersion } from '@skillforge/shared';

/** A package refused for reasons an author can fix. `problems` are plain-English sentences. */
export class ScormPackageError extends Error {
  constructor(
    public readonly problems: string[],
    /** Short reason for the audit log, for example `no_manifest`. */
    public readonly reason: string,
  ) {
    super(problems.join(' '));
  }
}

type Node = Record<string, unknown>;

const asArray = (v: unknown): Node[] => (Array.isArray(v) ? (v as Node[]) : v == null ? [] : [v as Node]);
const text = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim();
  if (typeof v === 'object' && '#text' in (v as Node)) return text((v as Node)['#text']);
  return null;
};
const attr = (n: Node, name: string): string | null => {
  const v = n[`@_${name}`];
  return v == null ? null : String(v).trim();
};
const numberOrNull = (v: string | null): number | null => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Reads imsmanifest.xml (master spec 5.3 step 3). Any DOCTYPE or ENTITY declaration is refused before
 * parsing, so external entities (XXE) and entity expansion ("billion laughs") cannot happen; the parser
 * itself is also told not to expand entities. `files` is every file path in the ZIP, to check the launch page.
 */
export function parseManifest(xml: string, files: ReadonlySet<string>): ScormManifest {
  if (Buffer.byteLength(xml, 'utf8') > SCORM_LIMITS.manifestBytes)
    throw new ScormPackageError(['imsmanifest.xml is larger than 2 MB.'], 'manifest_too_large');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new ScormPackageError(['imsmanifest.xml contains a DOCTYPE or ENTITY declaration, which is not allowed for safety. Export the package again without it.'], 'manifest_doctype');
  let doc: Node;
  try {
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      removeNSPrefix: true,
      processEntities: false,
      htmlEntities: false,
      allowBooleanAttributes: true,
      parseTagValue: false,
      parseAttributeValue: false,
      trimValues: true,
    });
    doc = parser.parse(xml, true) as Node;
  } catch {
    throw new ScormPackageError(['imsmanifest.xml is not valid XML.'], 'manifest_invalid_xml');
  }
  const manifest = doc.manifest as Node | undefined;
  if (!manifest || typeof manifest !== 'object')
    throw new ScormPackageError(['imsmanifest.xml has no <manifest> element.'], 'manifest_invalid');

  const metadata = (manifest.metadata ?? {}) as Node;
  const schema = text(metadata.schema);
  const schemaVersion = text(metadata.schemaversion);
  const version = detectVersion(schemaVersion, xml);
  if (!version) {
    throw new ScormPackageError(
      [`This package is not SCORM 2004 or SCORM 1.2${schemaVersion ? ` (its manifest says version "${schemaVersion}")` : ''}. Export it from your authoring tool as SCORM 2004 4th Edition or SCORM 1.2.`],
      'unsupported_version',
    );
  }
  if (schema && !/ADL SCORM/i.test(schema) && !/^SCORM/i.test(schema)) {
    // Not fatal: some tools write other text here. The version check above is what matters.
  }

  const resources: (ScormManifestResource & { files: string[] })[] = asArray((manifest.resources as Node | undefined)?.resource).map((r) => {
    const type = (attr(r, 'scormType') ?? attr(r, 'scormtype') ?? '').toLowerCase();
    return {
      identifier: attr(r, 'identifier') ?? '',
      scormType: type === 'sco' ? 'sco' : 'asset',
      href: attr(r, 'href'),
      base: attr(r, 'base'),
      fileCount: asArray(r.file).length,
      files: asArray(r.file).map((f) => attr(f, 'href') ?? ''),
    };
  });
  const byId = new Map(resources.map((r) => [r.identifier, r]));

  const orgsNode = (manifest.organizations ?? {}) as Node;
  const defaultOrganization = attr(orgsNode, 'default');
  const item = (n: Node): ScormManifestItem => ({
    identifier: attr(n, 'identifier') ?? '',
    title: text(n.title) ?? '',
    identifierref: attr(n, 'identifierref'),
    parameters: attr(n, 'parameters'),
    dataFromLms: text(n.dataFromLMS) ?? text(n.datafromlms),
    masteryScore: numberOrNull(text(n.masteryscore)),
    completionThreshold: numberOrNull(text(n.completionThreshold)),
    children: asArray(n.item).map(item),
  });
  const organizations = asArray(orgsNode.organization).map((o) => ({
    identifier: attr(o, 'identifier') ?? '',
    title: text(o.title) ?? '',
    items: asArray(o.item).map(item),
  }));
  if (organizations.length === 0)
    throw new ScormPackageError(['imsmanifest.xml has no organization, so there is nothing to launch.'], 'no_organization');
  const org = organizations.find((o) => o.identifier === defaultOrganization) ?? organizations[0]!;

  // Every item in the default organization that points at a SCO: the player runs exactly one.
  const launchable: ScormManifestItem[] = [];
  const walk = (items: ScormManifestItem[]) => {
    for (const it of items) {
      const res = it.identifierref ? byId.get(it.identifierref) : undefined;
      if (res && res.scormType === 'sco') launchable.push(it);
      walk(it.children);
    }
  };
  walk(org.items);
  if (launchable.length === 0) {
    throw new ScormPackageError(
      ['This package has no lesson that reports progress (no resource marked as a SCO). Export it again with tracking turned on.'],
      'no_sco',
    );
  }
  if (launchable.length > 1) {
    throw new ScormPackageError(
      [`This package has ${launchable.length} separate lessons (SCOs). Skill Forge plays packages with one lesson: export the course as a single SCO, or upload each lesson as its own course.`],
      'multiple_scos',
    );
  }
  const launchItem = launchable[0]!;
  const res = byId.get(launchItem.identifierref!)!;
  if (!res.href) throw new ScormPackageError([`The lesson "${launchItem.title || launchItem.identifier}" has no start page (href) in imsmanifest.xml.`], 'no_href');
  if (/^[a-z][a-z0-9+.-]*:/i.test(res.href) || res.href.startsWith('//'))
    throw new ScormPackageError(['The start page points to another website. A package must contain its own start page.'], 'external_href');
  const base = (res.base ?? '').replace(/^\.\//, '');
  const [path, query] = splitQuery(base + res.href);
  const cleanPath = decodeSafe(path.replace(/^\.\//, ''));
  if (!files.has(cleanPath))
    throw new ScormPackageError([`The start page "${cleanPath}" named in imsmanifest.xml is not in the ZIP.`], 'launch_missing');
  let href = cleanPath;
  const params = [query, (launchItem.parameters ?? '').replace(/^[?&]/, '')].filter(Boolean).join('&');
  if (params) href += `?${params}`;

  const title = org.title || launchItem.title || 'SCORM package';
  return {
    version,
    schemaVersion,
    title: title.slice(0, 255),
    defaultOrganization,
    organizations,
    resources: resources.map(({ files: _files, ...r }) => r),
    launch: {
      itemIdentifier: launchItem.identifier,
      resourceIdentifier: res.identifier,
      href: href.slice(0, 1000),
      dataFromLms: launchItem.dataFromLms,
      masteryScore: launchItem.masteryScore,
      completionThreshold: launchItem.completionThreshold,
    },
  };
}

function detectVersion(schemaVersion: string | null, xml: string): ScormVersion | null {
  const v = (schemaVersion ?? '').toLowerCase();
  if (v.includes('2004') || v.includes('cam 1.3')) return '2004';
  if (v === '1.2') return '1.2';
  if (!v) {
    if (/adlcp_v1p3|imsss|adlseq_v1p3/i.test(xml)) return '2004';
    if (/adlcp_rootv1p2/i.test(xml)) return '1.2';
  }
  return null;
}

function splitQuery(href: string): [string, string] {
  const i = href.search(/[?#]/);
  if (i < 0) return [href, ''];
  const q = href.slice(i).replace(/#.*$/, '').replace(/^\?/, '');
  return [href.slice(0, i), q];
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
