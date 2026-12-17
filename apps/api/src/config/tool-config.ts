/** Minimal configuration for command-line tools (migrate, seed) that do not need auth secrets. */
export function loadConfigForTools(env: NodeJS.ProcessEnv = process.env) {
  return {
    DATABASE_URL: env.DATABASE_URL ?? 'mysql://skillforge:skillforge@127.0.0.1:3306/skillforge',
    NODE_ENV: env.NODE_ENV ?? 'development',
    FILE_STORAGE_DIR: env.FILE_STORAGE_DIR ?? '/var/lib/skillforge/files',
  };
}
