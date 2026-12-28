import { z } from 'zod';
import type { PasswordStatus } from './passwords';
import { ROLE_CODES, ROLE_NAMES, type RoleCode } from './permissions';

/**
 * The People screen (ADR-030): list, add, edit, roles, deactivate (leavers) and reactivate.
 * Pure rules shared by the API (which decides) and the web app (which explains).
 */

export type PersonStatus = 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED';

/**
 * The scope a role is granted with (ADR-004): Super Admin, L&D Admin and Auditor for the whole company;
 * Manager the same way as the demo data and first-admin setup (its reach is still the person's direct
 * reports); Employee for the person themselves.
 */
export function roleScope(role: RoleCode): 'TENANT' | 'SELF' {
  return role === 'EMPLOYEE' ? 'SELF' : 'TENANT';
}

/** Everyone keeps the Employee role: it is the baseline and is never taken away. */
export const BASELINE_ROLE: RoleCode = 'EMPLOYEE';

/** Roles an L&D Admin (user:manage without role:manage) may grant and take away. */
export const LND_GRANTABLE_ROLES: readonly RoleCode[] = ['MANAGER', 'EMPLOYEE'];

/** Cancel reason written on a leaver's open assignments. */
export const PERSON_LEFT_REASON = 'Person left';

/**
 * Which roles someone with these permissions may grant or take away. Holders of `role:manage` (Super
 * Admins) may change any role; holders of `user:manage` only (L&D Admins) only Manager and Employee.
 */
export function grantableRoles(permissions: readonly string[]): RoleCode[] {
  if (permissions.includes('role:manage')) return [...ROLE_CODES];
  if (permissions.includes('user:manage')) return [...LND_GRANTABLE_ROLES];
  return [];
}

/** Roles the person holds that the actor may not change, which protects the person from the actor's edits. */
export function protectedRolesFor(targetRoles: readonly RoleCode[], permissions: readonly string[]): RoleCode[] {
  const mine = grantableRoles(permissions);
  return targetRoles.filter((r) => !mine.includes(r));
}

/** Plain-English reason why the actor cannot change this person, or null when they can. */
export function protectedReason(targetRoles: readonly RoleCode[], permissions: readonly string[]): string | null {
  return protectedReasonForGrantable(targetRoles, grantableRoles(permissions));
}

/** The same rule, from the roles the actor may grant (the CSV import's context carries those). */
export function protectedReasonForGrantable(targetRoles: readonly RoleCode[], grantable: readonly RoleCode[]): string | null {
  const locked = targetRoles.filter((r) => !grantable.includes(r));
  if (locked.length === 0) return null;
  return `Only a Super Admin can change a person who is ${locked.map((r) => ROLE_NAMES[r]).join(' and ')}.`;
}

/** Reads a role from a CSV cell: the code (LND_ADMIN) or the name (L&D Admin), any case. */
export function readRoleName(value: string): RoleCode | null {
  const key = value.trim().toUpperCase().replace(/&/g, 'N').replace(/[\s-]+/g, '_');
  if ((ROLE_CODES as readonly string[]).includes(key)) return key as RoleCode;
  return null;
}

export const PERSON_STATUS_FILTERS = ['ACTIVE', 'OFFBOARDED', 'ALL'] as const;

export const listPeopleQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  departmentId: z.string().uuid().optional(),
  managerId: z.string().uuid().optional(),
  role: z.enum(ROLE_CODES).optional(),
  status: z.enum(PERSON_STATUS_FILTERS).default('ACTIVE'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type ListPeopleQuery = z.infer<typeof listPeopleQuerySchema>;

const email = z.string().trim().toLowerCase().email('Enter a valid email address').max(190);
const fullName = z.string().trim().min(1, 'Enter a name').max(150);
const jobTitle = z.string().trim().max(120);

export const createPersonSchema = z.object({
  email,
  fullName,
  jobTitle: jobTitle.nullable().optional(),
  departmentId: z.string().uuid().nullable().optional(),
  managerId: z.string().uuid().nullable().optional(),
  /** Roles besides Employee, which everyone gets. */
  roles: z.array(z.enum(ROLE_CODES)).max(ROLE_CODES.length).default([]),
});
export type CreatePersonInput = z.infer<typeof createPersonSchema>;

/** Only the fields sent change; null clears a field that may be empty. */
export const updatePersonSchema = z
  .object({
    email: email.optional(),
    fullName: fullName.optional(),
    jobTitle: jobTitle.nullable().optional(),
    departmentId: z.string().uuid().nullable().optional(),
    managerId: z.string().uuid().nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });
export type UpdatePersonInput = z.infer<typeof updatePersonSchema>;

/** The complete set of roles the person should hold; Employee is always kept. */
export const setPersonRolesSchema = z.object({
  roles: z.array(z.enum(ROLE_CODES)).max(ROLE_CODES.length),
});
export type SetPersonRolesInput = z.infer<typeof setPersonRolesSchema>;

export interface PersonListItem {
  id: string;
  email: string;
  fullName: string;
  jobTitle: string | null;
  department: { id: string; name: string } | null;
  manager: { id: string; fullName: string } | null;
  roles: RoleCode[];
  status: PersonStatus;
  passwordStatus: PasswordStatus;
  lastLoginAt: string | null;
  /** Working hours in force today, Monday to Friday. */
  workHours: number[];
}

export interface PeoplePage {
  items: PersonListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PersonDetail extends PersonListItem {
  employeeCode: string | null;
  techStack: string | null;
  googleLinked: boolean;
  offboardedAt: string | null;
  createdAt: string;
  /** Active direct reports; they move to this person's manager when this person is deactivated. */
  directReports: { id: string; fullName: string }[];
  /** Assignments still open; they are cancelled with the reason "Person left" when this person is deactivated. */
  openAssignments: number;
  /** What the viewer may do with this person, and why not. */
  canEdit: boolean;
  notEditableReason: string | null;
  /** Roles the viewer may tick or untick for this person (empty when they cannot change roles). */
  grantableRoles: RoleCode[];
  /** Why some or all roles cannot be changed here, in plain words; null when every role can. */
  rolesNote: string | null;
}

/**
 * Answer to creating or reactivating a person: the temporary password is shown once. Null while tracker sign-in
 * governs the company and the person signs in with their resource tracker password (ADR-034).
 */
export interface PersonWithPassword {
  person: PersonDetail;
  temporaryPassword: string | null;
  expiresAt: string | null;
}

export interface OffboardResult {
  person: PersonDetail;
  cancelledAssignments: number;
  movedReports: number;
  /** Who the direct reports now report to, or null when the leaver had no active manager. */
  newManager: { id: string; fullName: string } | null;
}
