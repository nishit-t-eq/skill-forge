# SkillForge

Internal skill-up, training and assessment platform: managers see their team's week in the **Weekly Matrix Grid**, spot bench hours, and assign learning bundles; employees follow their assignments in **My Learning**.

This repository currently contains the **foundations** (sign-in, roles, audit log, event outbox) and the **Weekly Matrix Grid** slice. Later phases (content studio, SCORM, exam runner and integrity engine, reports, certificates, retention) follow the roadmap in the master spec.

## Stack
pnpm monorepo · Node 22 · TypeScript · NestJS + Kysely (API) · React 18 + Vite + Tailwind (web) · MySQL 8 · Redis 7.

```
apps/api         NestJS API and background worker
apps/api/migrations  SQL migrations (append-only)
apps/web         React single-page app
packages/shared  Permissions, capacity math, request schemas, API types
deploy/          Docker Compose for company servers, nginx, backup script
docs/            Operations runbook
```

## Local development

Prerequisites: Node 22, pnpm 10, MySQL 8.0+ and Redis 7 running locally.

1. Create the databases (once):
   ```sql
   CREATE DATABASE skillforge CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
   CREATE DATABASE skillforge_test CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
   CREATE USER 'skillforge'@'%' IDENTIFIED BY 'skillforge';
   GRANT ALL ON skillforge.* TO 'skillforge'@'%';
   GRANT ALL ON skillforge_test.* TO 'skillforge'@'%';
   ```
2. Install and configure:
   ```bash
   pnpm install
   ```
   ```bash
   cp apps/api/.env.example apps/api/.env
   ```
   In `apps/api/.env`, set `JWT_SECRET` to a long random value (`openssl rand -base64 48`) and `AUTH_DEV_LOGIN=true` for local sign-in. If MySQL uses its default `caching_sha2_password` login without TLS, add `?allowPublicKeyRetrieval=true` to `DATABASE_URL` for local use.
3. Build, migrate and load demo data:
   ```bash
   pnpm build
   ```
   ```bash
   cd apps/api && set -a && . ./.env && set +a && pnpm migrate && pnpm seed:demo --reset
   ```
4. Run the API and the web app (two terminals):
   ```bash
   pnpm dev:api
   ```
   ```bash
   pnpm dev:web
   ```
   Open http://localhost:5173 and use **Development login**. Demo accounts (domain `skillforge.test`): `admin@`, `lnd@`, `auditor@`, `manager.eng@`, `manager.sales@`, `ravi@`, `omar@`. The demo week is Dec 14–18, 2026: open `/matrix?week=2026-12-14`.

## Tests
```bash
pnpm lint && pnpm typecheck && pnpm test
```
API integration tests use the `skillforge_test` database and Redis database 1 (override with `TEST_DATABASE_URL` / `TEST_REDIS_URL`). They drop and recreate all tables in the test database.

## Sign-in
- **Google** (production): set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` (`https://<host>/api/v1/auth/google/callback`) and `GOOGLE_HOSTED_DOMAIN`. Only accounts from the tenant's primary domain can sign in.
- **Development login**: `AUTH_DEV_LOGIN=true`, accepted only when `NODE_ENV` is explicitly `development` or `test`. `NODE_ENV` defaults to `production`, so a missing setting fails closed.

## Deployment
See [docs/operations-runbook.md](docs/operations-runbook.md). Production runs as Docker Compose on company servers (`deploy/docker-compose.prod.yml`).

## Architecture decisions
Recorded as ADRs in the project's 10x-Team state (`.10x/adrs/`, kept in the team's Google Drive folder). Key choices: modular monolith, MySQL with raw SQL migrations, Google OIDC with rotating refresh tokens, deny-by-default permissions with team scoping, transactional outbox, Docker Compose deployment.
