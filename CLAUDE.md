# Skill Forge

SkillForge: internal skill-up, training and assessment platform. pnpm monorepo:
`apps/api` (NestJS + Kysely, MySQL 8, Redis), `apps/web` (React + Vite + Tailwind), `packages/shared`.
See `README.md` for setup and `docs/operations-runbook.md` for operations.

Checks before every commit: `pnpm lint && pnpm typecheck && pnpm test` (API tests need MySQL `skillforge_test` and Redis).
Migrations in `apps/api/migrations` are append-only. Demo data uses made-up names only.

## 10x-Team project state: Google Drive is the source of truth

The `.10x/` folder is git-ignored and lives only in the session container. The durable copy
is the Google Drive folder **"Skill Forge"** (My Drive root), accessed through the Google Drive connector.
Drive mirrors the local tree exactly:

```
Skill Forge/            1FOyvNYDArLb2BXtOhNrg3rMjLQjzYOQL   status.md, handoff.md
├── adrs/               1Oowz5rXB7wBXavmI4buzs4XT269FAUT1   NNN-<title>.md
├── decisions/          1oVfgRN0VQLtWw8i17yplAVq3HLMq7OMf   <role>/_index.md, <role>/<feature-slug>.md
├── specs/              1TfDelIRpxcgSK5L0NxsRTzbdO2o4NDx2   source spec and design docs
└── reviews/            1B9ixCiqK3L82GWm93ibvWDyZJuhDRpU2   QA reports, security reviews
```
Role subfolder IDs under `decisions/`: find them by searching `parentId = '<decisions ID>'`.
File IDs change on every sync, so never hard-code them.

### At the start of every session (once, before any 10x-Team role acts)
1. List the Drive tree (`search_files` with `'1FOyvNYDArLb2BXtOhNrg3rMjLQjzYOQL' in ancestors and trashed = false`).
2. Read each file with `read_file_content` (or `download_file_content`) and write it to the matching path
   under `.10x/`. Drive wins over any local copy.
3. If a file name appears twice in one folder, use the newest `modifiedTime` and trash the older one.

### At the end of every session (or when the user says they are done)
The connector cannot overwrite file contents, so each sync replaces files:
1. For every file under `.10x/` (skip `.gitkeep`) that was added or changed this session, upload it with
   `create_file` into the matching Drive folder (create missing folders): same title,
   `contentMimeType: text/markdown`, `disableConversionToGoogleType: true`.
2. Only after every upload succeeds, `trash_file` the previous Drive copies of those files.
3. Tell the user which files were synced.

## Documentation as we go
Every change ships with its documentation in the same commit or the next one, before moving to new work:
- User-facing behaviour: README (features, sign-in, settings) and, for admins, `docs/admin-deployment-guide.md`.
- Operations (new settings, commands, failure modes): `docs/operations-runbook.md`.
- Decisions: an ADR in `.10x/adrs/`, plus the role notes, `status.md` and `handoff.md` under `.10x/`, synced to Drive.
