import { loadConfigForTools } from '../config/tool-config';
import { createDatabase } from '../db/database';
import { SetupError, setUpFirstAdmin } from './first-admin';

const USAGE = `Usage:
  node dist/setup/setup-cli.js first-admin --domain <google domain> --email <address> --name "<full name>" --company "<company name>"
  node dist/setup/setup-cli.js first-admin --domain <google domain> --email <address> --new-password

The first form creates the company record (first run only) and a Super Admin.
The second gives an existing person a new temporary password and unlocks them.
Either way a temporary password is printed once; it works for 72 hours.`;

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith('--')) throw new SetupError(`--${name} needs a value.`);
  return value;
}

/** Server-side setup commands (first Super Admin, recovery). Runs in production on purpose. */
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'first-admin') {
    console.log(USAGE);
    process.exit(command ? 1 : 0);
  }
  const domain = option(args, 'domain');
  const email = option(args, 'email');
  if (!domain || !email) throw new SetupError(`--domain and --email are required.\n\n${USAGE}`);

  const db = createDatabase(loadConfigForTools().DATABASE_URL, 1);
  try {
    const result = await setUpFirstAdmin(db, {
      domain,
      email,
      fullName: option(args, 'name'),
      company: option(args, 'company'),
      newPassword: args.includes('--new-password'),
    });
    const what = {
      created_company_and_admin: 'Company created, and this person is its Super Admin.',
      created_admin: 'Super Admin created.',
      new_temporary_password: 'New temporary password set; the account is unlocked.',
    }[result.action];
    console.log(`${what}

  Email:               ${result.email}
  Temporary password:  ${result.temporaryPassword}
  Valid until:         ${result.expiresAt.toISOString()} (UTC)

Give the password to the person in person or by phone. It is shown only now.
They sign in with "Sign in with a password" and must then choose their own.`);
  } finally {
    await db.destroy();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof SetupError ? err.message : err instanceof Error ? err.message : err);
  process.exit(1);
});
