import { DEFAULT_ROLE_PERMISSIONS, ROLE_CODES, ROLE_NAMES, TEMPORARY_PASSWORD_HOURS } from '@skillforge/shared';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { generateTemporaryPassword, hashPassword } from '../modules/iam/password.service';
import { clock } from '../common/clock';

export interface FirstAdminInput {
  /** Company name shown in the app. Needed only when the company record does not exist yet. */
  company?: string;
  /** The company's Google Workspace domain, for example yourcompany.com. */
  domain: string;
  email: string;
  fullName?: string;
  /** Issue a new temporary password for an existing user (recovery when no admin can sign in). */
  newPassword?: boolean;
}

export interface FirstAdminResult {
  action: 'created_company_and_admin' | 'created_admin' | 'new_temporary_password';
  tenantId: string;
  userId: string;
  email: string;
  temporaryPassword: string;
  expiresAt: Date;
}

const DOMAIN = /^(?=.{1,190}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Thrown for input problems; the command prints the message without a stack trace. */
export class SetupError extends Error {}

/**
 * Creates the company record and its first Super Admin, or a further Super Admin, from the server console.
 * The admin gets a temporary password so they can sign in even before Google sign-in is set up (ADR-015).
 * With `newPassword`, an existing user gets a fresh temporary password and is unlocked.
 */
export async function setUpFirstAdmin(db: DB, input: FirstAdminInput): Promise<FirstAdminResult> {
  const domain = input.domain.trim().toLowerCase();
  const email = input.email.trim().toLowerCase();
  if (!DOMAIN.test(domain)) throw new SetupError(`"${input.domain}" is not a domain name. Give only the domain, such as yourcompany.com.`);
  if (email.split('@')[1] !== domain || email.split('@')[0] === '') throw new SetupError(`The email must be an address at ${domain}.`);

  const temporaryPassword = generateTemporaryPassword();
  const hash = await hashPassword(temporaryPassword);
  const expiresAt = new Date(clock.ms() + TEMPORARY_PASSWORD_HOURS * 3600 * 1000);
  const password = { password_hash: hash, password_temporary: 1, password_expires_at: expiresAt, failed_sign_ins: 0, locked_until: null };

  return db.transaction().execute(async (tx) => {
    let tenant = await tx.selectFrom('tenants').select(['id']).where('primary_domain', '=', domain).executeTakeFirst();
    let action: FirstAdminResult['action'] = 'created_admin';
    if (!tenant) {
      if (input.newPassword) throw new SetupError(`No company uses ${domain} yet. Run without --new-password to create it.`);
      const company = input.company?.trim();
      if (!company) throw new SetupError('Give the company name with --company for the first setup.');
      tenant = { id: newId() };
      await tx
        .insertInto('tenants')
        .values({ id: tenant.id, name: company, primary_domain: domain, settings: JSON.stringify({ autoProvision: false }) })
        .execute();
      for (const code of ROLE_CODES) {
        await tx
          .insertInto('roles')
          .values({ id: newId(), tenant_id: tenant.id, code, name: ROLE_NAMES[code], permissions: JSON.stringify(DEFAULT_ROLE_PERMISSIONS[code]), is_system: true })
          .execute();
      }
      action = 'created_company_and_admin';
    }

    const existing = await tx
      .selectFrom('users')
      .select(['id', 'full_name'])
      .where('tenant_id', '=', tenant.id)
      .where('email', '=', email)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();

    let userId: string;
    if (existing) {
      if (!input.newPassword) throw new SetupError(`${email} already exists. Add --new-password to give them a new temporary password.`);
      userId = existing.id;
      await tx.updateTable('users').set(password).where('id', '=', userId).execute();
      action = 'new_temporary_password';
    } else {
      if (input.newPassword) throw new SetupError(`${email} does not exist. Run without --new-password to create them as a Super Admin.`);
      const fullName = input.fullName?.trim();
      if (!fullName) throw new SetupError('Give the admin’s full name with --name.');
      const role = await tx
        .selectFrom('roles')
        .select('id')
        .where('tenant_id', '=', tenant.id)
        .where('code', '=', 'SUPER_ADMIN')
        .executeTakeFirstOrThrow();
      userId = newId();
      await tx.insertInto('users').values({ id: userId, tenant_id: tenant.id, email, full_name: fullName, resource_model: 'UNASSIGNED', ...password }).execute();
      await tx.insertInto('user_roles').values({ id: newId(), user_id: userId, role_id: role.id, scope_type: 'TENANT' }).execute();
    }

    // Recorded like any other change, with the server console as the actor. Never the password itself.
    await tx
      .insertInto('audit_logs')
      .values({
        tenant_id: tenant.id,
        actor_id: null,
        actor_email: 'server-console',
        action: action === 'new_temporary_password' ? 'user.password.temporary_set' : 'setup.super_admin_created',
        resource_type: 'user',
        resource_id: userId,
        details: JSON.stringify({ via: 'setup-cli first-admin', action, email, expiresAt: expiresAt.toISOString() }),
        created_at: clock.now(),
      })
      .execute();

    return { action, tenantId: tenant.id, userId, email, temporaryPassword, expiresAt };
  });
}
