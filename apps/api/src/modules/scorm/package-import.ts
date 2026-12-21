import { SCORM_LIMITS, type ScormManifest } from '@skillforge/shared';
import type { FileStorage } from '../content/storage/file-storage';
import { parseManifest, ScormPackageError } from './manifest';
import { extractZip, listZip, readZipFile, type ZipLimits } from './zip-reader';

export interface ImportedPackage {
  manifest: ScormManifest;
  fileCount: number;
  unpackedBytes: number;
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

/** True when the first bytes are a ZIP local file header (master spec 5.3 step 1). */
export const looksLikeZip = (head: Buffer) => ZIP_MAGIC.every((b, i) => head[i] === b);

/**
 * Checks a SCORM ZIP and unpacks it into the package folder (master spec 5.3 steps 2 and 3):
 * directory checks first (safe paths, no links, file count, total size), then the manifest, then the
 * files. Nothing is written until the archive and manifest have passed. On any failure the package
 * folder is removed again. Throws ScormPackageError with plain-English problems.
 */
export async function importScormZip(storage: FileStorage, zipPath: string, tenantId: string, packageId: string, limits: ZipLimits): Promise<ImportedPackage> {
  const entries = await listZip(zipPath, limits);
  const paths = new Set(entries.map((e) => e.path));
  if (!paths.has('imsmanifest.xml')) {
    const nested = entries.find((e) => e.path.endsWith('/imsmanifest.xml'));
    throw new ScormPackageError(
      [
        nested
          ? `imsmanifest.xml is inside the folder “${nested.path.slice(0, -'/imsmanifest.xml'.length)}”. It must be at the top level of the ZIP: zip the contents of that folder, not the folder itself.`
          : 'The ZIP has no imsmanifest.xml, so it is not a SCORM package. Export the course from your authoring tool as SCORM 2004 or SCORM 1.2.',
      ],
      nested ? 'manifest_nested' : 'no_manifest',
    );
  }
  const xml = await readZipFile(zipPath, 'imsmanifest.xml', SCORM_LIMITS.manifestBytes);
  if (!xml) throw new ScormPackageError(['imsmanifest.xml could not be read.'], 'no_manifest');
  const manifest = parseManifest(xml.toString('utf8').replace(/^\uFEFF/, ''), paths);
  try {
    const result = await extractZip(zipPath, limits, (entry, stream) =>
      storage.writePackageFile(tenantId, packageId, entry.path, stream, Math.max(entry.size, 0)),
    );
    return { manifest, fileCount: result.files, unpackedBytes: result.bytes };
  } catch (err) {
    await storage.removePackage(tenantId, packageId).catch(() => undefined);
    if (err instanceof ScormPackageError) throw err;
    throw new ScormPackageError(['The ZIP archive is damaged and cannot be read.'], 'damaged_zip');
  }
}
