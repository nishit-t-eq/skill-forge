# Architecture overview

One page for engineers joining SkillForge. Setup is in the [README](../README.md); day-to-day running is in the
[operations runbook](operations-runbook.md).

## Shape

SkillForge is a **modular monolith** in one pnpm repository (ADR-001):

```
apps/api         NestJS API (dist/main.js) and background worker (dist/worker.js), one code base
apps/web         React single-page app (Vite, Tailwind, TanStack Query)
packages/shared  zod request schemas, response types, permissions and pure rules used by both
```

- **MySQL 8** holds all data, through Kysely with hand-written SQL migrations (`apps/api/migrations`, append-only,
  ADR-002). **Redis** holds refresh tokens, rate limits, short-lived sign-in state and per-person
  access-token revocation markers (`authrev:`, checked on every signed-in request; deactivation, role changes and
  password resets end tokens already issued at once).
- Uploaded files live on the server disk behind a storage interface (ADR-011).
- Every request goes through three guards: rate limit, sign-in (access token or API key), then the permission rule on
  the route. A route with no rule is refused (ADR-004). Who may call what: [permission matrix](permission-matrix.md).
- Every change is written to the **audit log** in the same transaction; a check fails any write route that forgets to
  (ADR-014). Changes also write **domain events** to an outbox table in the same transaction (ADR-005); the worker
  turns them into emails and webhooks.
- The API is described in [openapi.yaml](openapi.yaml), generated from the code by `pnpm openapi`.

## Module map

**API modules** (`apps/api/src/modules`):

| Module | Does |
|---|---|
| `iam` | Google, password and development sign-in, access and refresh tokens, guards, team scope, API key checks |
| `org` | people list, departments, people import from a CSV file |
| `calendar` | public holidays, each person's working hours |
| `matrix` | Weekly Matrix (computed on the server, ADR-007), allocation sync from the resource system |
| `delivery` | assigning bundles, effort scheduling into bench time (ADR-009, ADR-012), the learner's assignment list |
| `content` | asset library and file storage, courses, drafts and frozen versions, bundles, question bank |
| `learning` | My Learning: viewing progress, test attempts, flashcards, guided steps; attempt limits; the manager's view |
| `certificates` | issuing with the pass, HMAC signature, PDF, revoking, public check (ADR-018) |
| `reports` | report previews and streamed CSV or Excel exports (ADR-019) |
| `notifications` | email over SMTP through the outbox, email settings (ADR-021) |
| `retention` | preview and purge of old records with archive and receipt (ADR-022) |
| `integrations` | API keys, training status, signed webhooks (ADR-023) |
| `scorm` | SCORM package upload and checks, the package files for the sandboxed player frame, launch and commits (ADR-026) |
| `audit` | audit log search |
| `health` | `/health` for monitors |

**Worker jobs** (`apps/api/src/worker.ts`, one process):

| Job | How often |
|---|---|
| Outbox relay: hands domain events to the email and webhook handlers | continuously |
| Submit test attempts whose time is up | every minute |
| Due-date check for "due soon" and "overdue" emails | every hour |
| Send queued emails | every 15 seconds |
| Send due webhook deliveries | every 5 seconds |
| Run a data purge a Super Admin confirmed | every 30 seconds |
| Remove unfinished uploads older than 24 hours | every hour |
| Remove files deleted more than 30 days ago (setting) | every 6 hours |

**Web features** (`apps/web/src/features`): `auth`, `weekly-matrix`, `my-learning`, `content-studio` (courses,
questions, asset library, bundles, archived and deleted), `certificates`, `reports`, `users`, `holidays`,
`audit-log`, `notifications`, `integrations`, `retention`, and `placeholder` for pages not built yet. The menu and the
permission each page needs are in `apps/web/src/app/navItems.ts`.

## Data flow: from assignment to certificate

```
Manager: Assign Bundle
  │  POST /api/v1/assignments
  ▼
delivery: checks team scope, plans hours into bench time (shared planEffortSchedule)
  │  writes assignments, enrollments (one per course, pinned to the current version) and training blocks
  │  audit: assignment.create      outbox: assignment.created
  ▼
Weekly Matrix shows the blocks ──────────────── worker: "New training assigned" email, assignment.created webhook
  │
Learner: My Learning
  │  progress reports, test attempts, flashcard answers, guided steps
  ▼
learning: course passed (score reaches the pass mark, deck mastered, or every step done)
  │  enrollment PASSED; when every course is done, the assignment is COMPLETED
  │  outbox: enrollment.completed, assignment.completed
  │  if the version gives a certificate: certificates issues it in the same transaction
  │  (HMAC-signed payload, public number)      outbox: certificate.issued
  ▼
worker: "Certificate issued" email, assignment.completed and certificate.issued webhooks
Public: /verify/<number> checks the certificate without sign-in
```

## Architecture decision records

The ADRs live in the team's project folder (`.10x/adrs/`, kept in Google Drive), not in this repository.

| ADR | Title |
|---|---|
| 001 | Modular monolith in a pnpm monorepo |
| 002 | MySQL 8 with Kysely and raw SQL migrations |
| 003 | Google OIDC sign-in with a guarded development login |
| 004 | Permission guard and tenant scoping |
| 005 | Transactional outbox and audit log |
| 006 | Deployment with Docker Compose on company servers |
| 007 | Weekly Matrix computed on the server from allocations and learning blocks |
| 008 | Fixed 8-hour working day and a public-holiday calendar |
| 009 | Per-employee working hours and bench-only scheduling |
| 010 | Deployment without Docker, alongside Docker Compose |
| 011 | File storage on the server disk behind a storage interface |
| 012 | Course drafts, frozen versions and effort-based scheduling |
| 013 | Test delivery protection and attempt limits |
| 014 | Every change is audited, and the build enforces it |
| 015 | Password sign-in as a fallback to Google |
| 016 | No image registry; the company's Linux admin deploys |
| 017 | Flashcards and Guided Learning live in the course config; learner state in their own tables |
| 018 | Certificates are issued with the pass, signed with an HMAC secret, and checked on a public page |
| 019 | Reports read live tables; exports stream CSV and Excel with a row limit and an audit entry |
| 020 | People import from a CSV file, preview then apply |
| 021 | Email notifications over SMTP through the outbox |
| 022 | Data retention console, shared danger dialog and restore of deleted items |
| 023 | Integration API: API keys, resource sync, training status and signed webhooks |

## Deployment shapes

Both shapes use the same build, nginx settings and migrations, so a server can move from one to the other
([README, Deployment](../README.md#deployment)).

```
                     ┌──────────── company server ────────────┐
 browser ── HTTPS ──▶│ nginx ──▶ API (Node 22) ──▶ MySQL 8     │
 other systems ─────▶│   │        │      └──────▶ Redis 7     │
                     │   │        └─ files: /var/lib/skillforge/files
                     │   └─ static web app      worker ──▶ same MySQL, Redis, files
                     └─────────────────────────────────────────┘
```

| | With Docker | Without Docker |
|---|---|---|
| Runs as | Docker Compose: nginx, API, worker, MySQL, Redis containers | systemd services `skillforge-api` and `skillforge-worker`; nginx, MySQL, Redis from the operating system |
| Built by | `deploy/docker/build-images.sh` on the server (no image registry) | `deploy/without-docker/build-release.sh`, a release archive |
| Settings | `deploy/.env.prod` | `/etc/skillforge/skillforge.env` |
| Rollback | previous image tag | `activate-release.sh --rollback` |

Step-by-step installation for the Linux admin: [admin deployment guide](admin-deployment-guide.md).
