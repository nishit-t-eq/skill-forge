import { DEFAULT_WORK_WEEK, describeWeek, MAX_DAY_HOURS, roundHours, WORKING_DAYS } from './matrix';
import { protectedReasonForGrantable, readRoleName } from './people';
import { ROLE_CODES, ROLE_NAMES, type RoleCode } from './permissions';

/**
 * People import from a CSV file (ADR-020, spec 9.2 fallback and 20.4). Pure rules shared by the
 * API (which decides) and the web app (template and labels).
 */

export const PEOPLE_IMPORT_COLUMNS = [
  'email',
  'full_name',
  'employee_code',
  'job_title',
  'tech_stack',
  'department',
  'manager_email',
  'weekly_capacity_hours',
  /** Optional (ADR-030): EMPLOYEE when blank; MANAGER, LND_ADMIN, AUDITOR or SUPER_ADMIN is added to the person's roles. */
  'role',
] as const;
export type PeopleImportColumn = (typeof PEOPLE_IMPORT_COLUMNS)[number];

export const PEOPLE_IMPORT_MAX_ROWS = 2000;
export const PEOPLE_IMPORT_MAX_BYTES = 1024 * 1024;

/** Longest value each column may hold (the database column sizes). */
const MAX_LENGTH: Record<Exclude<PeopleImportColumn, 'weekly_capacity_hours' | 'role'>, number> = {
  email: 190,
  full_name: 150,
  employee_code: 50,
  job_title: 120,
  tech_stack: 120,
  department: 150,
  manager_email: 190,
};

export type PeopleImportField = 'fullName' | 'employeeCode' | 'jobTitle' | 'techStack' | 'department' | 'manager' | 'workHours' | 'role';

export const PEOPLE_IMPORT_FIELD_LABELS: Record<PeopleImportField, string> = {
  fullName: 'Name',
  employeeCode: 'Employee code',
  jobTitle: 'Job title',
  techStack: 'Tech stack',
  department: 'Department',
  manager: 'Manager',
  workHours: 'Working hours',
  role: 'Roles',
};

const COLUMN_LABELS: Record<PeopleImportColumn, string> = {
  email: 'Email',
  full_name: 'Full name',
  employee_code: 'Employee code',
  job_title: 'Job title',
  tech_stack: 'Tech stack',
  department: 'Department',
  manager_email: 'Manager email',
  weekly_capacity_hours: 'Weekly hours',
  role: 'Role',
};

// ---------------------------------------------------------------------------------------------
// CSV reading
// ---------------------------------------------------------------------------------------------

/** A problem with the file as a whole; nothing in it can be previewed. */
export class PeopleImportFileError extends Error {}

export interface CsvRecord {
  /** Line in the file where the record starts (1-based). */
  line: number;
  cells: string[];
}

/**
 * RFC 4180 CSV: comma separated, fields may be quoted, `""` is a quote inside a quoted field, and
 * quoted fields may hold commas and line breaks. Accepts a UTF-8 byte order mark and Windows, Unix
 * or old Mac line endings. Throws PeopleImportFileError for a quote that is never closed.
 */
export function parseCsv(text: string): CsvRecord[] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let inQuotes = false;
  let quoteLine = 0;
  let line = 1;
  let recordLine = 1;
  let recordHasContent = false;

  const endCell = () => {
    cells.push(cell);
    cell = '';
  };
  const endRecord = () => {
    endCell();
    if (recordHasContent || cells.length > 1 || cells[0] !== '') records.push({ line: recordLine, cells });
    cells = [];
    recordHasContent = false;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n' || (ch === '\r' && src[i + 1] !== '\n')) line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      // A quote opens a quoted field only at its start (spaces before it are dropped).
      cell = '';
      inQuotes = true;
      quoteLine = line;
      recordHasContent = true;
    } else if (ch === ',') {
      endCell();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRecord();
      line++;
      recordLine = line;
    } else {
      cell += ch;
    }
  }
  if (inQuotes) throw new PeopleImportFileError(`A quote opened on line ${quoteLine} is never closed. Check that line in the file.`);
  if (cell !== '' || cells.length > 0) endRecord();
  return records;
}

/** One data row of the file, values trimmed; a column that is absent or blank is missing. */
export interface PeopleImportInputRow {
  line: number;
  values: Partial<Record<PeopleImportColumn, string>>;
  /** Problems found while reading the row (for example too many values). */
  errors: string[];
}

export interface PeopleImportFile {
  rows: PeopleImportInputRow[];
  /** Columns the import does not use. */
  unknownColumns: string[];
}

function normalizeHeader(name: string): string {
  return name.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/** Reads the header and data rows. Throws PeopleImportFileError when the file cannot be used at all. */
export function readPeopleImportFile(text: string): PeopleImportFile {
  const records = parseCsv(text);
  if (records.length === 0) throw new PeopleImportFileError('The file is empty. Start from the template.');
  const [header, ...data] = records;
  const columns: (PeopleImportColumn | null)[] = [];
  const unknownColumns: string[] = [];
  const seen = new Set<string>();
  for (const raw of header!.cells) {
    const name = normalizeHeader(raw);
    if (name === '') {
      columns.push(null);
      continue;
    }
    if (seen.has(name)) throw new PeopleImportFileError(`The column "${raw.trim()}" appears twice in the first row.`);
    seen.add(name);
    if ((PEOPLE_IMPORT_COLUMNS as readonly string[]).includes(name)) {
      columns.push(name as PeopleImportColumn);
    } else {
      columns.push(null);
      unknownColumns.push(raw.trim());
    }
  }
  if (!columns.includes('email')) {
    throw new PeopleImportFileError('The first row must name the columns, and one of them must be "email". Start from the template.');
  }
  const rows: PeopleImportInputRow[] = [];
  for (const rec of data) {
    if (rec.cells.every((c) => c.trim() === '')) continue;
    const values: Partial<Record<PeopleImportColumn, string>> = {};
    const errors: string[] = [];
    rec.cells.forEach((cell, i) => {
      const value = cell.trim();
      if (i >= columns.length) {
        if (value !== '' && errors.length === 0) errors.push('This row has more values than the first row has column names. Check for a stray comma.');
        return;
      }
      const col = columns[i];
      if (col && value !== '') values[col] = value;
    });
    rows.push({ line: rec.line, values, errors });
  }
  if (rows.length === 0) throw new PeopleImportFileError('The file has no people in it, only the first row.');
  if (rows.length > PEOPLE_IMPORT_MAX_ROWS) {
    throw new PeopleImportFileError(`The file has ${rows.length} people. Import at most ${PEOPLE_IMPORT_MAX_ROWS} at a time: split it into smaller files.`);
  }
  return { rows, unknownColumns };
}

/** Quotes a value for a CSV file when needed. */
function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** The template offered for download: every column and one made-up example row. */
export function peopleImportTemplateCsv(domain = 'yourcompany.com'): string {
  const example = [
    `jane.doe@${domain}`,
    'JANE DOE',
    'E1001',
    'Software Engineer',
    'Engineering',
    'Engineering',
    `team.lead@${domain}`,
    '40',
    'EMPLOYEE',
  ];
  return `${PEOPLE_IMPORT_COLUMNS.join(',')}\r\n${example.map(csvCell).join(',')}\r\n`;
}

// ---------------------------------------------------------------------------------------------
// Working hours (ADR-009)
// ---------------------------------------------------------------------------------------------

export type WeeklyHoursReading =
  | { kind: 'ok'; week: number[] }
  /** A valid number that cannot be split evenly over Monday to Friday in quarter hours. */
  | { kind: 'uneven'; total: number }
  | { kind: 'invalid'; message: string };

/**
 * Maps a weekly total onto the per-day work pattern: the same hours every weekday (40 → 8 × 5).
 * Only totals that split into quarter hours are accepted; others keep the current pattern.
 */
export function weeklyHoursToWeek(value: string): WeeklyHoursReading {
  const text = value.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return { kind: 'invalid', message: `Weekly hours "${value}" is not a number. Use a number like 40.` };
  const total = Number(text);
  const max = MAX_DAY_HOURS * WORKING_DAYS;
  if (total <= 0 || total > max) return { kind: 'invalid', message: `Weekly hours must be more than 0 and at most ${max}.` };
  const perDay = total / WORKING_DAYS;
  if (!Number.isInteger(Math.round(perDay * 4 * 1e6) / 1e6)) return { kind: 'uneven', total };
  return { kind: 'ok', week: Array.from({ length: WORKING_DAYS }, () => roundHours(perDay)) };
}

const weekTotal = (week: readonly number[]) => roundHours(week.reduce((a, b) => a + b, 0));

// ---------------------------------------------------------------------------------------------
// Planning: what the import would do, row by row
// ---------------------------------------------------------------------------------------------

export interface PeopleImportExistingUser {
  id: string;
  email: string;
  fullName: string;
  employeeCode: string | null;
  jobTitle: string | null;
  techStack: string | null;
  /** Department name. */
  department: string | null;
  managerEmail: string | null;
  status: 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED';
  /** Hours in force today, Monday to Friday. */
  week: number[];
  deleted: boolean;
  /** Roles held now (for the optional role column). */
  roles?: RoleCode[];
}

export interface PeopleImportContext {
  primaryDomain: string;
  createMissing: boolean;
  users: PeopleImportExistingUser[];
  departments: { id: string; name: string }[];
  /** Tech stacks already in use. */
  stacks: string[];
  /** Roles the importer may grant (ADR-030); without it the role column may only say EMPLOYEE. */
  grantableRoles?: readonly RoleCode[];
  /** The importer's own email: nobody changes their own roles. */
  actorEmail?: string;
}

export type PeopleImportAction = 'NEW' | 'UPDATE' | 'UNCHANGED' | 'ERROR';

export interface PeopleImportChange {
  field: PeopleImportField;
  label: string;
  from: string | null;
  to: string | null;
}

export interface PeopleImportRowResult {
  line: number;
  email: string;
  fullName: string | null;
  action: PeopleImportAction;
  changes: PeopleImportChange[];
  errors: string[];
  warnings: string[];
}

/** What to write for one row. Values are only present when they change. */
export interface PeopleImportWrite {
  userId: string | null;
  email: string;
  fullName?: string;
  employeeCode?: string;
  jobTitle?: string;
  techStack?: string;
  department?: string;
  managerEmail?: string;
  week?: number[];
  /** A role to add (never Employee, which everyone has; never a removal). */
  role?: RoleCode;
}

export interface PeopleImportRowPlan extends PeopleImportRowResult {
  write: PeopleImportWrite | null;
}

export interface PeopleImportPlan {
  rows: PeopleImportRowPlan[];
  newDepartments: string[];
  newStacks: string[];
}

export interface PeopleImportCounts {
  total: number;
  new: number;
  update: number;
  unchanged: number;
  error: number;
}

export interface PeopleImportPreview {
  fileName: string;
  createMissing: boolean;
  /** Send back with the same file to apply; apply refuses if anything changed since. */
  previewToken: string;
  counts: PeopleImportCounts;
  /** Notes about the file as a whole, such as ignored columns. */
  fileWarnings: string[];
  newDepartments: string[];
  newStacks: string[];
  rows: PeopleImportRowResult[];
}

export interface PeopleImportApplyResult {
  fileName: string;
  created: number;
  updated: number;
  unchanged: number;
  departmentsCreated: string[];
  stacksCreated: string[];
}

const EMAIL_PATTERN = /^[^\s@,;"<>]+@[^\s@,;"<>]+\.[^\s@,;"<>]+$/;

export function countPeopleImport(rows: readonly { action: PeopleImportAction }[]): PeopleImportCounts {
  const c: PeopleImportCounts = { total: rows.length, new: 0, update: 0, unchanged: 0, error: 0 };
  for (const r of rows) {
    if (r.action === 'NEW') c.new++;
    else if (r.action === 'UPDATE') c.update++;
    else if (r.action === 'UNCHANGED') c.unchanged++;
    else c.error++;
  }
  return c;
}

const lower = (s: string) => s.toLowerCase();
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Works out, for every row, whether the person is new, updated, unchanged or in error, and what
 * would be written. Never deletes, offboards, or changes roles, passwords or Google accounts.
 * Matching is by email only (case-insensitive). A blank cell keeps the current value.
 */
export function planPeopleImport(file: PeopleImportFile, ctx: PeopleImportContext): PeopleImportPlan {
  const domain = lower(ctx.primaryDomain);
  const byEmail = new Map<string, PeopleImportExistingUser>();
  for (const u of ctx.users) {
    const key = lower(u.email);
    // A live account wins over a deleted one with the same email.
    if (!byEmail.has(key) || byEmail.get(key)!.deleted) byEmail.set(key, u);
  }
  const deptsByName = new Map<string, { id: string; name: string }[]>();
  for (const d of ctx.departments) deptsByName.set(lower(d.name), [...(deptsByName.get(lower(d.name)) ?? []), d]);
  const stacksByName = new Map<string, string>();
  for (const s of ctx.stacks) if (!stacksByName.has(lower(s))) stacksByName.set(lower(s), s);

  const emailOf = (r: PeopleImportInputRow) => lower(r.values.email ?? '');

  // Lines per email, to find duplicates in the file.
  const linesByEmail = new Map<string, number[]>();
  for (const r of file.rows) {
    const e = emailOf(r);
    if (e) linesByEmail.set(e, [...(linesByEmail.get(e) ?? []), r.line]);
  }

  // Final employee code per person (file value, else current), to find clashes after the import.
  const finalCode = new Map<string, { code: string; line: number | null }>();
  for (const u of ctx.users) if (!u.deleted && u.employeeCode) finalCode.set(lower(u.email), { code: u.employeeCode, line: null });
  for (const r of file.rows) {
    const e = emailOf(r);
    if (e && r.values.employee_code) finalCode.set(e, { code: r.values.employee_code, line: r.line });
  }
  const holdersByCode = new Map<string, string[]>();
  for (const [email, { code }] of finalCode) holdersByCode.set(lower(code), [...(holdersByCode.get(lower(code)) ?? []), email]);

  // Final manager per person (file value, else current), to find loops after the import.
  const finalManager = new Map<string, string>();
  for (const u of ctx.users) if (!u.deleted && u.managerEmail) finalManager.set(lower(u.email), lower(u.managerEmail));
  for (const r of file.rows) {
    const e = emailOf(r);
    if (e && r.values.manager_email) finalManager.set(e, lower(r.values.manager_email));
  }

  const newDepartments = new Map<string, string>();
  const newStacks = new Map<string, string>();
  const rows: PeopleImportRowPlan[] = [];

  for (const r of file.rows) {
    const v = r.values;
    const errors = [...r.errors];
    const warnings: string[] = [];
    const email = emailOf(r);

    for (const col of Object.keys(MAX_LENGTH) as (keyof typeof MAX_LENGTH)[]) {
      const value = v[col];
      if (value && value.length > MAX_LENGTH[col]) errors.push(`${COLUMN_LABELS[col]} is longer than ${MAX_LENGTH[col]} characters.`);
    }

    let existing: PeopleImportExistingUser | undefined;
    if (!email) {
      errors.push('Email is missing.');
    } else if (!EMAIL_PATTERN.test(email)) {
      errors.push(`"${v.email}" is not a valid email address.`);
    } else if (email.split('@')[1] !== domain) {
      errors.push(`The email must end in @${domain}, the company's own domain.`);
    } else {
      const others = (linesByEmail.get(email) ?? []).filter((l) => l !== r.line);
      if (others.length > 0) errors.push(`This email is in the file more than once (also on line ${others.join(', ')}).`);
      existing = byEmail.get(email);
      if (existing?.deleted) {
        errors.push('This email belongs to a deleted account, so it cannot be imported.');
        existing = undefined;
      }
    }
    if (!existing && !v.full_name && email) errors.push('Full name is needed for a new person.');

    const changes: PeopleImportChange[] = [];
    const write: PeopleImportWrite = { userId: existing?.id ?? null, email };
    const change = (field: PeopleImportField, from: string | null, to: string | null) =>
      changes.push({ field, label: PEOPLE_IMPORT_FIELD_LABELS[field], from, to });

    // Plain text fields.
    const textFields: [PeopleImportColumn, 'fullName' | 'jobTitle', string | null][] = [
      ['full_name', 'fullName', existing?.fullName ?? null],
      ['job_title', 'jobTitle', existing?.jobTitle ?? null],
    ];
    for (const [col, field, current] of textFields) {
      const value = v[col];
      if (value !== undefined && value !== current) {
        write[field] = value;
        change(field, current, value);
      }
    }

    // Employee code: must stay unique.
    const code = v.employee_code;
    if (code) {
      const clash = (holdersByCode.get(lower(code)) ?? []).filter((e) => e !== email);
      if (clash.length > 0) {
        const other = clash[0]!;
        const line = finalCode.get(other)?.line;
        errors.push(line != null ? `Employee code ${code} is also used on line ${line}.` : `Employee code ${code} already belongs to ${other}.`);
      } else if (code !== (existing?.employeeCode ?? null)) {
        write.employeeCode = code;
        change('employeeCode', existing?.employeeCode ?? null, code);
      }
    }

    // Department: must exist unless the importer allows creating it.
    const dept = v.department;
    if (dept) {
      const matches = deptsByName.get(lower(dept)) ?? [];
      let name: string | null = null;
      if (matches.length > 1) {
        errors.push(`More than one department is called "${dept}". Rename one of them first.`);
      } else if (matches.length === 1) {
        name = matches[0]!.name;
      } else if (ctx.createMissing) {
        if (!newDepartments.has(lower(dept))) newDepartments.set(lower(dept), dept);
        name = newDepartments.get(lower(dept))!;
      } else {
        errors.push(`There is no department called "${dept}". Fix the name, or tick "Create missing departments and stacks".`);
      }
      if (name !== null && lower(name) !== lower(existing?.department ?? '')) {
        write.department = name;
        change('department', existing?.department ?? null, matches.length === 0 ? `${name} (new)` : name);
      }
    }

    // Tech stack: must already be in use unless the importer allows a new one.
    const stack = v.tech_stack;
    if (stack) {
      let name: string | null = stacksByName.get(lower(stack)) ?? null;
      const isNew = name === null;
      if (isNew) {
        if (ctx.createMissing) {
          if (!newStacks.has(lower(stack))) newStacks.set(lower(stack), stack);
          name = newStacks.get(lower(stack))!;
        } else {
          errors.push(`No one is in the tech stack "${stack}" yet. Fix the name, or tick "Create missing departments and stacks".`);
        }
      }
      if (name !== null && lower(name) !== lower(existing?.techStack ?? '')) {
        write.techStack = name;
        change('techStack', existing?.techStack ?? null, isNew ? `${name} (new)` : name);
      }
    }

    // Manager: in the file or already in SkillForge, never themselves, no loops.
    const managerEmail = v.manager_email ? lower(v.manager_email) : undefined;
    if (managerEmail) {
      const inFile = linesByEmail.has(managerEmail);
      const known = byEmail.get(managerEmail);
      if (!EMAIL_PATTERN.test(managerEmail)) {
        errors.push(`Manager email "${v.manager_email}" is not a valid email address.`);
      } else if (managerEmail === email) {
        errors.push('A person cannot be their own manager.');
      } else if (!inFile && (!known || known.deleted)) {
        errors.push(`The manager ${managerEmail} is not in the file or in SkillForge.`);
      } else if (!inFile && known?.status === 'OFFBOARDED') {
        errors.push(`The manager ${managerEmail} has left the company (offboarded).`);
      } else {
        const loop = managerLoop(email, finalManager);
        if (loop) errors.push(`The manager chain loops back to this person: ${loop.join(' → ')}.`);
        else if (managerEmail !== lower(existing?.managerEmail ?? '')) {
          write.managerEmail = managerEmail;
          change('manager', existing?.managerEmail ?? null, managerEmail);
        }
      }
    }

    // Weekly hours, mapped onto the per-day work pattern (ADR-009).
    if (v.weekly_capacity_hours) {
      const reading = weeklyHoursToWeek(v.weekly_capacity_hours);
      const currentWeek = existing?.week ?? [...DEFAULT_WORK_WEEK];
      if (reading.kind === 'invalid') {
        errors.push(reading.message);
      } else if (reading.kind === 'uneven') {
        warnings.push(
          `${reading.total} hours a week cannot be split evenly over Monday to Friday, so working hours stay as they are (${describeWeek(currentWeek)}). Set them on the person's row instead.`,
        );
      } else if (weekTotal(reading.week) !== weekTotal(currentWeek)) {
        write.week = reading.week;
        change('workHours', existing ? describeWeek(currentWeek) : null, describeWeek(reading.week));
      }
      // Same weekly total: keep the current pattern, even an uneven one such as Friday off.
    }

    // Role: added to the person's roles, within the importer's rights (ADR-030). Never removes a role.
    if (v.role) {
      const role = readRoleName(v.role);
      const held = existing?.roles ?? [];
      if (!role) {
        errors.push(`Role "${v.role}" is not known. Use ${ROLE_CODES.join(', ')}, or leave it blank for EMPLOYEE.`);
      } else if (role !== 'EMPLOYEE' && !held.includes(role)) {
        if (!(ctx.grantableRoles ?? ['EMPLOYEE']).includes(role)) {
          errors.push(`Only a Super Admin can give the ${ROLE_NAMES[role]} role.`);
        } else if (existing && ctx.actorEmail && lower(existing.email) === lower(ctx.actorEmail)) {
          errors.push('You cannot change your own roles.');
        } else if (existing && existing.status !== 'ACTIVE') {
          errors.push('This person is not active. Reactivate them on the People screen before giving them a role.');
        } else {
          write.role = role;
          // Listed in the usual order; Employee stands for "no other role".
          const names = (list: RoleCode[]) => ROLE_CODES.filter((r) => list.includes(r)).map((r) => ROLE_NAMES[r]).join(', ') || ROLE_NAMES.EMPLOYEE;
          const base: RoleCode[] = held.length ? held : ['EMPLOYEE'];
          change('role', existing ? names(base) : null, names([...base, role]));
        }
      }
    }

    // A person the importer cannot change on the People screen (a Super Admin, L&D Admin or Auditor, for an
    // L&D Admin) cannot be changed through the file either (ADR-030; security review L4).
    if (existing && ctx.grantableRoles && changes.length > 0) {
      const reason = protectedReasonForGrantable(existing.roles ?? [], ctx.grantableRoles);
      if (reason) errors.push(`${reason} Remove this row, or leave it unchanged, or ask a Super Admin to import it.`);
    }

    if (existing && existing.status !== 'ACTIVE' && changes.length > 0) {
      warnings.push(`This person is ${existing.status === 'OFFBOARDED' ? 'offboarded' : 'suspended'}. Their details are updated, but their status does not change.`);
    }

    const action: PeopleImportAction = errors.length > 0 ? 'ERROR' : !existing ? 'NEW' : changes.length > 0 ? 'UPDATE' : 'UNCHANGED';
    rows.push({
      line: r.line,
      email: email || (v.email ?? ''),
      fullName: v.full_name ?? existing?.fullName ?? null,
      action,
      changes: action === 'ERROR' ? [] : changes,
      errors,
      warnings,
      write: action === 'NEW' || action === 'UPDATE' ? write : null,
    });
  }

  // Only report new departments and stacks that a row without errors would create.
  const used = (field: 'department' | 'techStack') =>
    new Set(rows.filter((r) => r.write?.[field]).map((r) => lower(r.write![field]!)));
  const usedDepts = used('department');
  const usedStacks = used('techStack');
  return {
    rows,
    newDepartments: [...newDepartments.values()].filter((d) => usedDepts.has(lower(d))),
    newStacks: [...newStacks.values()].filter((s) => usedStacks.has(lower(s))),
  };
}

/** The loop through `email` in the final manager chain, or null when the chain ends. */
function managerLoop(email: string, managers: Map<string, string>): string[] | null {
  const path = [email];
  const seen = new Set(path);
  let cur = managers.get(email);
  while (cur) {
    path.push(cur);
    if (cur === email) return path;
    // A loop further up that does not include this person is reported on those people's rows.
    if (seen.has(cur)) return null;
    seen.add(cur);
    cur = managers.get(cur);
  }
  return null;
}

/** Plain-English summary of a preview, for screen readers and the success message. */
export function describePeopleImportCounts(c: PeopleImportCounts): string {
  return [plural(c.new, 'new person'), plural(c.update, 'update'), `${c.unchanged} with no change`, plural(c.error, 'error')]
    .join(', ')
    .replace('new persons', 'new people');
}
