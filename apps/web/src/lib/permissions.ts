import { hasPermission, ROLE_CODES, type Permission, type RoleCode } from '@skillforge/shared';
import { useAuthStore } from './authStore';

/** True when the signed-in user holds `permission`. */
export function useCan(permission: Permission): boolean {
  const permissions = useAuthStore((s) => s.user?.permissions);
  return permissions ? hasPermission(permissions, permission) : false;
}

/** Highest-privilege role, in the order of ROLE_CODES. */
export function primaryRole(roles: readonly RoleCode[]): RoleCode | null {
  return ROLE_CODES.find((r) => roles.includes(r)) ?? null;
}

export function roleLabel(role: RoleCode | null): string {
  if (!role) return 'USER';
  return role === 'LND_ADMIN' ? 'L&D ADMIN' : role.replace(/_/g, ' ');
}

const NO_PERMISSIONS: readonly string[] = Object.freeze([]);

/** The signed-in user's permissions (a stable empty array when signed out). */
export function usePermissions(): readonly string[] {
  return useAuthStore((s) => s.user?.permissions ?? NO_PERMISSIONS);
}
