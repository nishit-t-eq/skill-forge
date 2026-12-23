/** Role codes from spec Section 8.1. */
export const ROLE_CODES = ['SUPER_ADMIN', 'LND_ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR'] as const;
export type RoleCode = (typeof ROLE_CODES)[number];

/** Display names stored on the system roles when a company is created. */
export const ROLE_NAMES: Record<RoleCode, string> = {
  SUPER_ADMIN: 'Super Admin',
  LND_ADMIN: 'L&D Admin',
  MANAGER: 'Manager',
  EMPLOYEE: 'Employee',
  AUDITOR: 'Auditor',
};

/** Permission strings formatted as `resource:action` (spec Section 8.2). */
export const PERMISSIONS = [
  'user:read',
  'user:manage',
  'department:read',
  'role:manage',
  'audit:read',
  'matrix:read',
  'allocation:manage',
  'bundle:read',
  'bundle:manage',
  'course:read',
  'course:publish',
  'assignment:create',
  'assignment:read',
  'learning:self',
  'report:read',
  'report:export',
  'certificate:read',
  /** The certificate register: everyone's certificates in the viewer's scope (ADR-018). */
  'certificate:register',
  'certificate:revoke',
  'retention:purge',
  'integration:manage',
  'integration:resource-sync',
  'holiday:manage',
  'content:manage',
  'attempt:limit',
  /** Exam integrity and the review queue (Content Studio Part 4a, ADR-024). */
  'review:read',
  'review:decide',
  'review:override',
  'integrity:configure',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** What each permission allows, in plain words (docs/permission-matrix.md is generated from this). */
export const PERMISSION_DESCRIPTIONS: Record<Permission, string> = {
  'user:read': 'See people and their working hours',
  'user:manage': 'Use the People screen: add, change, deactivate and reactivate people, give the Manager role, import people from a CSV file or the Google directory, set working hours and temporary passwords, read the API description',
  'department:read': 'See departments',
  'role:manage': 'Give and take away any role on the People screen and in the people CSV import, including Super Admin, L&D Admin and Auditor (without it, user:manage allows only Manager)',
  'audit:read': 'Read the audit log',
  'matrix:read': 'See the Weekly Matrix',
  'allocation:manage': 'Change project allocations (reserved; allocations come from the resource system)',
  'bundle:read': 'See bundles',
  'bundle:manage': 'Create, change, delete and restore bundles',
  'course:read': 'See published courses (reserved)',
  'course:publish': 'Publish a course draft as a new version',
  'assignment:create': 'Assign bundles to people, and cancel, change, reassign or (L&D Admins with company-wide scope only) mark complete their assignments',
  'assignment:read': 'See the Assignments page, and a person’s attempts and learning record on a course',
  'learning:self': 'Take one’s own assigned courses in My Learning',
  'report:read': 'Open the Reports page and preview reports',
  'report:export': 'Download reports and the Weekly Matrix as CSV or Excel',
  'certificate:read': 'See and download one’s own certificates',
  'certificate:register': 'See the certificate register (everyone’s certificates in scope)',
  'certificate:revoke': 'Revoke a certificate',
  'retention:purge': 'Preview and run data purges',
  'integration:manage': 'Manage API keys, webhooks and email settings',
  'integration:resource-sync': 'Send project allocations and bench time',
  'holiday:manage': 'Add and remove public holidays',
  'content:manage': 'Use Content Studio: files, courses, drafts, the question bank',
  'attempt:limit': 'Change one person’s attempt limit on a course',
  'review:read': 'See the review queue of flagged exam attempts (read only for Auditors)',
  'review:decide': 'Decide on flagged exam attempts: managers for their own team; L&D after 3 working days or for people without a manager',
  'review:override': 'Change a decision on a flagged exam attempt (L&D), with a note',
  'integrity:configure': 'Change the company’s exam integrity rules and the minimum time for a SCORM pass (Settings → Exam integrity)',
};

const ALL: Permission[] = [...PERMISSIONS];

/** Default permission set seeded into `roles.permissions` for each system role. */
export const DEFAULT_ROLE_PERMISSIONS: Record<RoleCode, Permission[]> = {
  SUPER_ADMIN: ALL,
  LND_ADMIN: ALL.filter((p) => !['role:manage', 'retention:purge', 'integration:manage'].includes(p)),
  MANAGER: [
    'user:read',
    'department:read',
    'matrix:read',
    'allocation:manage',
    'bundle:read',
    'course:read',
    'assignment:create',
    'assignment:read',
    'learning:self',
    'attempt:limit',
    'report:read',
    'report:export',
    'certificate:read',
    'certificate:register',
    'review:read',
    'review:decide',
  ],
  EMPLOYEE: ['learning:self', 'course:read', 'certificate:read'],
  AUDITOR: [
    'user:read',
    'department:read',
    'audit:read',
    'matrix:read',
    'bundle:read',
    'course:read',
    'assignment:read',
    'report:read',
    'report:export',
    'certificate:read',
    'certificate:register',
    'review:read',
  ],
};

/** Roles whose scope covers the whole tenant when granted with scope TENANT. */
export const TENANT_WIDE_ROLES: RoleCode[] = ['SUPER_ADMIN', 'LND_ADMIN', 'AUDITOR'];

export function hasPermission(granted: readonly string[], required: Permission): boolean {
  return granted.includes(required);
}
