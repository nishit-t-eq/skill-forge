import { describe, expect, it } from 'vitest';
import { grantableRoles, protectedReason, readRoleName, roleScope, updatePersonSchema } from './people';
import { DEFAULT_ROLE_PERMISSIONS } from './permissions';

describe('People screen rules (ADR-030)', () => {
  it('lets Super Admins grant any role and L&D Admins only Manager and Employee', () => {
    expect(grantableRoles(DEFAULT_ROLE_PERMISSIONS.SUPER_ADMIN)).toEqual(['SUPER_ADMIN', 'LND_ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR']);
    expect(grantableRoles(DEFAULT_ROLE_PERMISSIONS.LND_ADMIN)).toEqual(['MANAGER', 'EMPLOYEE']);
    expect(grantableRoles(DEFAULT_ROLE_PERMISSIONS.MANAGER)).toEqual([]);
    expect(grantableRoles(DEFAULT_ROLE_PERMISSIONS.AUDITOR)).toEqual([]);
  });

  it('protects people holding roles the actor cannot grant', () => {
    expect(protectedReason(['EMPLOYEE', 'MANAGER'], DEFAULT_ROLE_PERMISSIONS.LND_ADMIN)).toBeNull();
    expect(protectedReason(['LND_ADMIN'], DEFAULT_ROLE_PERMISSIONS.LND_ADMIN)).toBe('Only a Super Admin can change a person who is L&D Admin.');
    expect(protectedReason(['SUPER_ADMIN', 'AUDITOR'], DEFAULT_ROLE_PERMISSIONS.SUPER_ADMIN)).toBeNull();
  });

  it('reads role codes and names', () => {
    expect(readRoleName('l&d admin')).toBe('LND_ADMIN');
    expect(readRoleName(' Super Admin ')).toBe('SUPER_ADMIN');
    expect(readRoleName('MANAGER')).toBe('MANAGER');
    expect(readRoleName('owner')).toBeNull();
  });

  it('grants Employee for the person and every other role for the company', () => {
    expect(roleScope('EMPLOYEE')).toBe('SELF');
    expect(roleScope('MANAGER')).toBe('TENANT');
    expect(roleScope('AUDITOR')).toBe('TENANT');
  });

  it('needs at least one change and lower-cases email', () => {
    expect(updatePersonSchema.safeParse({}).success).toBe(false);
    expect(updatePersonSchema.parse({ email: ' New.One@Skillforge.test ' })).toEqual({ email: 'new.one@skillforge.test' });
  });
});
