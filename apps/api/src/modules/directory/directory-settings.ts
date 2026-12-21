import { accessSync, constants, statSync } from 'node:fs';
import { parseOrgUnitList, type DirectorySyncSettingsView, type DirectorySyncState } from '@skillforge/shared';
import type { AppConfig } from '../../config/config';

export const DIRECTORY_SCOPE = 'https://www.googleapis.com/auth/admin.directory.user.readonly';

export interface DirectorySettings {
  state: DirectorySyncState;
  /** Plain reasons when the state is `incomplete`. */
  problems: string[];
  keyFile: string | null;
  adminEmail: string | null;
  domain: string | null;
  orgUnits: string[];
  offboardMissing: boolean;
  autoApply: boolean;
  nightlyHourUtc: number;
}

type DirectoryConfig = Pick<
  AppConfig,
  | 'GOOGLE_DIRECTORY_SYNC'
  | 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE'
  | 'GOOGLE_DIRECTORY_ADMIN_EMAIL'
  | 'GOOGLE_HOSTED_DOMAIN'
  | 'GOOGLE_DIRECTORY_ORG_UNITS'
  | 'GOOGLE_DIRECTORY_OFFBOARD_MISSING'
  | 'GOOGLE_DIRECTORY_AUTO_APPLY'
  | 'GOOGLE_DIRECTORY_SYNC_HOUR_UTC'
>;

/**
 * Why the key file cannot be used, or null when it can: it must exist, be readable by the app, and not
 * be readable or writable by every user on the server (it signs in to the company directory).
 */
export function keyFileProblem(path: string): string | null {
  let mode: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) return `GOOGLE_SERVICE_ACCOUNT_KEY_FILE (${path}) is not a file.`;
    mode = st.mode;
    accessSync(path, constants.R_OK);
  } catch {
    return `The key file ${path} cannot be read by SkillForge. Check the path and that the app's user can read it.`;
  }
  if (process.platform !== 'win32' && (mode & 0o007) !== 0) {
    return `The key file ${path} can be read by every user on the server. Run: chmod 640 ${path}`;
  }
  return null;
}

/**
 * Directory sync settings (ADR-027). `off` unless GOOGLE_DIRECTORY_SYNC=true; `incomplete` when it is
 * on but a needed setting is missing or the key file cannot be used. Nothing runs unless `on`.
 */
export function directorySettings(config: DirectoryConfig, checkKeyFile = keyFileProblem): DirectorySettings {
  const base = {
    keyFile: config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE?.trim() || null,
    adminEmail: config.GOOGLE_DIRECTORY_ADMIN_EMAIL?.toLowerCase() ?? null,
    domain: config.GOOGLE_HOSTED_DOMAIN?.toLowerCase() ?? null,
    orgUnits: parseOrgUnitList(config.GOOGLE_DIRECTORY_ORG_UNITS),
    offboardMissing: config.GOOGLE_DIRECTORY_OFFBOARD_MISSING,
    autoApply: config.GOOGLE_DIRECTORY_AUTO_APPLY,
    nightlyHourUtc: config.GOOGLE_DIRECTORY_SYNC_HOUR_UTC,
  };
  if (!config.GOOGLE_DIRECTORY_SYNC) return { state: 'off', problems: [], ...base };
  const problems: string[] = [];
  if (!base.keyFile) problems.push('GOOGLE_SERVICE_ACCOUNT_KEY_FILE is empty: set the path to the service account key file.');
  if (!base.adminEmail) problems.push('GOOGLE_DIRECTORY_ADMIN_EMAIL is empty: set the email of a Google Workspace admin.');
  if (!base.domain) problems.push('GOOGLE_HOSTED_DOMAIN is empty: set the company Google Workspace domain.');
  if (base.keyFile) {
    const p = checkKeyFile(base.keyFile);
    if (p) problems.push(p);
  }
  return { state: problems.length ? 'incomplete' : 'on', problems, ...base };
}

export function settingsView(s: DirectorySettings): DirectorySyncSettingsView {
  return { domain: s.domain, orgUnits: s.orgUnits, offboardMissing: s.offboardMissing, autoApply: s.autoApply, nightlyHourUtc: s.nightlyHourUtc };
}
