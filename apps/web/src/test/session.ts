import { DEFAULT_ROLE_PERMISSIONS, type RoleCode, type SessionUser } from '@skillforge/shared';

export function makeUser(role: RoleCode, overrides: Partial<SessionUser> = {}): SessionUser {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    tenantId: '00000000-0000-4000-8000-0000000000aa',
    email: 'user@skillforge.test',
    fullName: 'Test User',
    roles: [role],
    permissions: [...DEFAULT_ROLE_PERMISSIONS[role]],
    companyTimeZone: 'Asia/Kolkata',
    ...overrides,
  };
}
