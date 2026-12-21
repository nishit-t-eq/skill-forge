import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import type { ScormPackageRef } from '@skillforge/shared';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import type { FileStorage } from '../modules/content/storage/file-storage';
import { importScormZip } from '../modules/scorm/package-import';
import { buildZip } from '../modules/scorm/zip-writer';

/** The starter package folder in the repository (master spec 5.3), or null when it is not shipped (production images). */
export function starterTemplateDir(from = __dirname): string | null {
  let dir = resolve(from);
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'templates', 'scorm2004-starter');
    if (existsSync(join(candidate, 'imsmanifest.xml'))) return candidate;
    const up = resolve(dir, '..');
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** The starter folder as a ZIP, the way an author would upload it. */
export function starterZip(dir: string): Buffer {
  const files: { name: string; data: Buffer }[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name !== 'README.md') files.push({ name: relative(dir, p).split('\\').join('/'), data: readFileSync(p) });
    }
  };
  walk(dir);
  return buildZip(files);
}

/**
 * Stores the starter package for the demo course "Git Fundamentals" (ZIP and unpacked files) and its
 * library row. Returns the package reference and a step that records the package once the course exists.
 */
export async function seedStarterPackage(
  tx: DB,
  storage: FileStorage,
  tenantId: string,
  uploadedBy: string,
): Promise<{ ref: ScormPackageRef; record: (courseId: string) => Promise<void> } | null> {
  const dir = starterTemplateDir();
  if (!dir) return null;
  const zip = starterZip(dir);
  const temp = await storage.receive(Readable.from([zip]), zip.length + 1);
  const packageId = newId();
  const imported = await importScormZip(storage, storage.localPath(temp), tenantId, packageId, { maxFiles: 1000, maxUnpackedBytes: 50 * 1024 * 1024 });
  const key = await storage.commit(temp, tenantId);
  const assetId = newId();
  const m = imported.manifest;
  const sha256 = createHash('sha256').update(zip).digest('hex');
  await tx
    .insertInto('content_assets')
    .values({
      id: assetId,
      tenant_id: tenantId,
      course_version_id: null,
      asset_role: 'SCORM_ZIP',
      original_filename: 'git-fundamentals-scorm2004.zip',
      storage_key: key,
      mime_type: 'application/zip',
      size_bytes: zip.length + imported.unpackedBytes,
      sha256,
      duration_seconds: null,
      page_count: null,
      extracted_text: null,
      uploaded_by: uploadedBy,
    })
    .execute();
  const ref: ScormPackageRef = {
    packageId,
    assetId,
    fileName: 'git-fundamentals-scorm2004.zip',
    version: m.version,
    schemaVersion: m.schemaVersion,
    title: m.title,
    launchHref: m.launch.href,
    sha256,
    fileCount: imported.fileCount,
    unpackedBytes: imported.unpackedBytes,
  };
  return {
    ref,
    record: async (courseId) => {
      await tx
        .insertInto('scorm_packages')
        .values({
          id: packageId,
          tenant_id: tenantId,
          course_id: courseId,
          asset_id: assetId,
          scorm_version: m.version,
          schema_version: m.schemaVersion,
          title: m.title,
          launch_href: m.launch.href,
          manifest: JSON.stringify(m),
          file_count: imported.fileCount,
          unpacked_bytes: imported.unpackedBytes,
          zip_sha256: sha256,
          uploaded_by: uploadedBy,
        })
        .execute();
    },
  };
}
