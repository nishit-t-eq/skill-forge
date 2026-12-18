# SkillForge

Internal skill-up, training and assessment platform: managers see their team's week in the **Weekly Matrix Grid**, spot bench hours, and assign learning bundles; employees follow their assignments in **My Learning**.

This repository contains the **foundations** (sign-in, roles, audit log, event outbox), the **Weekly Matrix Grid**, **Content Studio** (quizzes, practice tests, flashcards, guided learning), **My Learning** and **certificates**. Later phases (SCORM, exam integrity engine, reports, retention) follow the roadmap in the master spec.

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
   In `apps/api/.env`, set `JWT_SECRET` to a long random value (`openssl rand -base64 48`) and `AUTH_DEV_LOGIN=true` for local sign-in. The example's fixed `CERT_SIGNING_SECRET` is fine for development; production needs its own. If MySQL uses its default `caching_sha2_password` login without TLS, add `?allowPublicKeyRetrieval=true` to `DATABASE_URL` for local use.
3. Build, migrate and load demo data:
   ```bash
   pnpm build
   ```
   ```bash
   cd apps/api && set -a && . ./.env && set +a && pnpm migrate && pnpm seed:demo --reset
   ```
   The demo data includes a Security Awareness quiz (a three-page handbook PDF and five questions drawn
   from eight) and a CRM Scenarios practice test (ten questions with hints, no attempt limit). The seed
   writes the handbook to `FILE_STORAGE_DIR` from `.env`, the same folder the API reads files from.
   It also adds Sales Objection Terms (flashcards, 20 cards) and Product Pitch Mastery (guided learning:
   a reading, the pitch guide PDF, a checkpoint and a reflection), assigned to `sofia@`.
   Three courses were already passed before the demo week, with certificates: `liam@` (Security Awareness,
   valid for a year, passed on the second attempt), `kiran@` (Responsible AI Tool Usage, does not expire) and
   `priya@` (the same course, revoked by L&D). Their quiz attempts are in the demo data, so the reports show
   scores and pass rates; on **Reports & Exports**, pick Dec 14–18, 2026 for the demo week's bench utilization.
4. Run the API and the web app (two terminals):
   ```bash
   pnpm dev:api
   ```
   ```bash
   pnpm dev:web
   ```
   Open http://localhost:5173 and use **Development login**. Demo accounts (domain `skillforge.test`): `admin@`, `lnd@`, `auditor@`, `manager.eng@`, `manager.sales@`, `ravi@`, `omar@`. The demo week is Dec 14–18, 2026: open `/matrix?week=2026-12-14`.

## Features: Content Studio module types
L&D Admins build courses in **Content Studio**, publish them as frozen versions and put them in bundles that
managers assign on the Weekly Matrix. Each course has one module type:

| Type | Learner does | Course passes when |
|---|---|---|
| Quiz | Views the files and takes the test | A test score reaches the passing score; 3 attempts by default, and a manager or admin can change one person's limit |
| Practice Test | Takes the test, with hints if L&D turns them on | A test score reaches the passing score; no attempt limit by default |
| Flashcards | Views any main files, then runs flashcard sessions | The mastery share of cards is learned |
| Guided Learning | Works through the steps in order | Every step is done |

**Flashcards** (ADR-017). On the **Cards** tab, add cards one by one (front, back, an optional hint and an
optional picture) or choose **Paste many** and paste one card per line: front, a tab, back, and optionally a
tab and a hint. Set the cards per session (5–50) and the mastery share (50–100%). The learner flips each card
(Space or Enter) and answers **Knew it** (key 1) or **Not yet** (key 2). Two "Knew it" answers in a row mark
a card as learned; a "Not yet" sends it back to the start. Sessions show cards not yet learned first. If the
course also has files, the learner views them first; files then count for 20% of the progress and cards for 80%.

**Guided learning** (ADR-017). On the **Steps** tab, add steps of three kinds, each with a title:
- **Reading or file**: Markdown text, or one file (video, PDF, Word or Markdown) with a required viewing percent.
- **Checkpoint questions**: questions chosen from the question bank and a pass mark. Learners can try again as
  often as they need; they see their score and which questions were not right, never the right answers.
- **Reflection**: a prompt and a minimum length. The answer is saved once and cannot be changed.

Steps open one at a time: a step opens only when the one before it is done.

**Manager view**: on the Weekly Matrix, the course details drawer shows the flashcard record (cards learned,
sessions, answers, last activity) or each guided step with its checkpoint tries and the reflection text.

**File storage limits** (ADR-011 addendum). The asset library shows how much space the company's files take,
for example "12.4 GB of 50 GB used". Uploads are refused when the company reaches its quota
(`STORAGE_QUOTA_GB`, default 50 GB, 0 for none) or when the server's disk runs low (`STORAGE_MIN_FREE_MB`,
default 2048). The library sends three files at a time and queues the rest; the server allows
`UPLOAD_MAX_CONCURRENT_PER_USER` (default 3) per person. Deleted files still count toward the quota until the
worker removes them from disk, `STORAGE_PURGE_AFTER_DAYS` (default 30) after deletion. Files that a published
course version uses are never removed. Details: [runbook section 13](docs/operations-runbook.md#13-file-storage-limits-and-purge).

## Features: Certificates
Passing a course can give the employee a certificate (ADR-018).

- **Setting per course.** On the course editor's **Details** tab, **Issue a certificate when passed** is on for a
  new Quiz and off for the other types. A Practice Test cannot give one. **Valid for (months)** is 1 to 120, or
  empty for a certificate that never expires. The setting is saved with each published version, and the
  version's change summary names a change to it.
- **Issued once, when the course is passed.** The certificate is created in the same step that marks the course
  passed, at most once per course enrollment. It holds the person's name, the course and version, the dates,
  the score and the company name, signed with `CERT_SIGNING_SECRET`. The email address is not in it.
- **My Learning** has a **My certificates** section: each certificate with its status, **Download PDF** (A4, with a
  QR code) and a link to its verification page.
- **Certificates** page (L&D Admin, Super Admin, Auditor; managers see their own team): every certificate, with
  filters for status, course and person, and **Download PDF**. L&D Admins and Super Admins can **Revoke** one:
  they give a reason and type `REVOKE` to confirm. The reason goes to the audit log.
- **Manager view**: the course details drawer on the Weekly Matrix shows the certificate of a passed course.
- **Public check**: `https://<SERVER_NAME>/verify/<certificate number>` works without signing in. It shows the
  name, course and version, issue date, expiry date, status (Valid, Expired or Revoked, with the revoke date),
  the company name and whether the signature checks out. It never shows the email, employee code or score.

New setting: `CERT_SIGNING_SECRET` (at least 32 characters, `openssl rand -base64 48`). The API and worker do not
start in production without it. Do not change it later: certificates signed with the old value then show "The
signature cannot be checked". Details: [runbook section 14](docs/operations-runbook.md#14-certificates).

## Features: Reports and exports
The **Reports & Exports** page (ADR-019) is for L&D Admins, Super Admins, Auditors and managers. Managers see their
own team only, as on the Weekly Matrix; people outside their team do not appear. Employees have no Reports page.

Each report is a tab with filters, a preview of the first 50 rows, **How the numbers are worked out**, and
**Download CSV** / **Download Excel**. Downloads hold every matching row, up to 50,000; above that the page asks
you to narrow the dates or filters.

| Report | One row per | Filters |
|---|---|---|
| Employee progress | employee and course: bundle, status, progress, best score, attempts used and allowed, due date, days overdue | due date range, tech stack, department, manager, status (including Overdue) |
| Bench utilization | employee: working hours, project hours, bench hours available, training hours scheduled and completed, unused bench hours, utilization %; plus the list of people with bench time and nothing assigned | date range (this week by default), tech stack, department, manager, only people with nothing assigned |
| Course effectiveness | course: enrollments, started, completed, completion rate, average attempts, first-attempt pass rate, average best score | assignment start range, tech stack, department, manager, course |
| Certificate register | certificate: person, course, issue and expiry dates, status, revoke date and reason, verification link (same list as the Certificates page) | person, course, status (Valid, Expiring soon within N days, Expired, Revoked) |
| Audit log | audit entry (L&D Admins, Super Admins and Auditors only) | dates, action, record type |

The **Weekly Matrix** toolbar has an **Export** button: the week and filters on screen, as a CSV or Excel file.

- **CSV** files are UTF-8 with a byte order mark, so Excel opens names correctly. **Excel** files have a
  **Summary** sheet (report, time, who made it, filters, row count, how the numbers are worked out) and a data sheet.
- File names say what is inside, for example `employee-progress-2026-12-14-to-2026-12-18.csv`.
- Text that starts with `=`, `+`, `-` or `@` gets a leading `'` in downloads, so a spreadsheet never runs it as a
  formula.
- Every download is recorded in the audit log (`report.export`) with the report, format, filters and row count.
  Looking at a preview is not recorded.
- Not built yet: the integrity report and activity over time. They need the exam integrity engine and activity
  tracking. Numbers come straight from the live data; see [runbook section 15](docs/operations-runbook.md#15-reports-and-exports).

## Features: People import from a CSV file
On **Users & Roles**, **Import from CSV** adds new people and updates people already in SkillForge from a CSV
file (ADR-020). It is for Super Admins and L&D Admins with company-wide access. It is the fallback until the
Google directory sync is built, and works on its own.

- **The file.** Download the template from the import screen. The first row names the columns, in any order and
  any letter case: `email,full_name,employee_code,job_title,tech_stack,department,manager_email,weekly_capacity_hours`.
  `email` is always needed and `full_name` for new people; the rest are optional. A blank cell keeps what is there
  now, so the import never clears a value. Unknown columns are ignored with a note. Save from Excel as
  **CSV UTF-8**. Up to 2,000 people and 1 MB per file. A sample is in
  [docs/samples/people-import-sample.csv](docs/samples/people-import-sample.csv).
- **Matching.** People are matched by email only, ignoring letter case. Emails must be on the company's own domain.
  Employee codes must stay unique.
- **Departments and tech stacks** must already exist, so spelling mistakes show up as errors. Tick **Create
  missing departments and stacks** to create the new ones instead (new departments are top-level).
- **Managers** must be in the same file or already in SkillForge, not offboarded, and the chain of managers must
  not loop back.
- **Weekly hours** are spread evenly over Monday to Friday from today: 40 becomes 8 hours a day, 30 becomes 6.
  A total that does not split into quarter hours (for example 39) keeps the current hours, with a warning. If the
  weekly total matches the current one, a flexible week such as "Friday off" is kept.
- **Preview first.** Nothing is saved until you press **Apply**. Each row shows New, Update (with the changed
  fields), No change, or Error with the reason. Filter by All, New, Updates, Errors or No change. **Apply** stays
  off while any row has an error: fix the file and upload it again.
- **Apply** saves every row in one go, or nothing. If someone changed a person, a department or a manager since the
  preview, the screen shows a fresh preview to check before applying again.
- **What it never does**: delete or offboard anyone, change roles, passwords or Google accounts. New people get the
  Employee role and can sign in with Google using their work email; for password sign-in, set a temporary password
  on their row.
- The audit log gets one `user.import` summary entry (file name and counts), a `user.create` entry for each new
  person and a `user.update` entry (old and new value of each changed field) for each changed person, all linked by
  the same import ID, plus the usual `work_pattern.set` entry for each person whose hours changed. Details: [runbook section 16](docs/operations-runbook.md#16-people-import-from-a-csv-file).

## Features: Email notifications
SkillForge can email people about their training over SMTP (ADR-021), for example through the Google Workspace
SMTP relay or the company mail server. **Email is off until `SMTP_HOST` is set**: nothing is sent, the app works as
usual, and each email is recorded as **Skipped (email is off)**.

| Email | Goes to | When |
|---|---|---|
| New training assigned | the learner | when a manager or admin assigns a bundle: what was assigned, the courses, start and due date, a link to My Learning |
| Training due soon | the learner | once, 1 to 3 days before the due date, if courses are still unfinished (not for training assigned the same day) |
| Training overdue | the learner, and a separate copy to their manager | once, the day after the due date (caught up for up to 7 days if the worker was stopped) |
| Certificate issued | the learner | when a certificate is issued, with the link anyone can use to check it |

- Emails are short plain text with a simple HTML version. Links use the server's address (`SERVER_NAME`). There are
  no images and no tracking.
- **Who gets email**: only active people with an email address. Offboarded and suspended people never get one.
- **Turning emails off**: everyone has **Notifications** at the top of the page, next to **Change password**, with
  **Email me about my training** (on by default). Managers' overdue copies follow the manager's own choice. The
  change is recorded in the audit log (`user.notification_settings`).
- **Email panel** (Super Admin, on **Integrations & Retention**): email on or off, the mail server, sender and limit
  (never the user name or password), counts for the last 7 days, the last 50 emails with their status (Waiting,
  Sent, Failed, Skipped and why) and **Send test email to me** (audited as `email.test`).
- **Delivery**: the worker sends the emails, at most `MAIL_MAX_PER_MINUTE` a minute (20 by default). A failed email
  is tried again after 1, 5, 15 and 40 minutes, then marked Failed. Each email is queued once, even if the worker
  restarts. Sending an email is not written to the audit log; the email list is the record.
- Not built yet: emails for exam review, finished exports and finished data purges.

Settings (all optional; empty `SMTP_HOST` = email off):

| Setting | Default | Meaning |
|---|---|---|
| `SMTP_HOST` | empty | mail server or relay, for example `smtp-relay.gmail.com` |
| `SMTP_PORT` | `587` | `587` (STARTTLS), `465` (with `SMTP_SECURE=true`) or `25` |
| `SMTP_SECURE` | `false` | `true` = TLS from the start (port 465); `false` = STARTTLS |
| `SMTP_USER`, `SMTP_PASSWORD` | empty | sign-in for the mail server; leave empty when the relay allows the server by IP address |
| `MAIL_FROM` | empty | sender, needed when `SMTP_HOST` is set, for example `"SkillForge <skillforge@your-company.example>"` (keep the double quotes in the settings file) |
| `MAIL_MAX_PER_MINUTE` | `20` | most emails tried per minute |

Details: [runbook section 17](docs/operations-runbook.md#17-email-notifications) and the
[admin guide](docs/admin-deployment-guide.md#turn-email-on).

## Features: Data retention and restore
SkillForge **keeps everything forever**. Nothing is removed on a schedule (ADR-022).

**Archived / Deleted** (Content Studio tab, L&D Admin and Super Admin): deleted courses and bundles with **Restore**.
A restored course comes back as it was, but not into the bundles it was taken out of when it was deleted. A course
whose draft uses a file that was removed for good (the storage purge, runbook section 13) cannot be restored; a file
that is only deleted does not block it, and publishing then asks for it to be replaced. Restores are in the audit log
(`course.restore`, `bundle.restore`).

**Data retention** (Super Admin only, on **Integrations & Retention**): permanently remove old records of one kind.
1. Choose the records and an age (older than 5 years, 3 years, 1 year, 6 months or 3 months) and press **Preview**.
   Nothing is deleted: the preview shows the exact number of rows, the oldest and newest, the people and courses
   they belong to and a rough size, with a red warning.
2. **Purge these rows…** opens the confirmation: type `PURGE <RECORDS> BEFORE <YYYY-MM-DD>` exactly, tick
   "I have kept an archive or no archive is needed", and enter **your own password**. A wrong password counts toward
   the usual lock. If you have never had a password, set one first (ask another Super Admin for a temporary password,
   then **Change password**); confirming with Google comes later.
3. The purge runs in the background, one at a time per company. By default it first keeps an **archive** (a
   compressed file of every deleted row with its SHA-256 checksum) in the files folder. The **Purges** list shows each
   one with its status, a **Receipt** (who, when, what, the cutoff, the counts and the archive checksum) and the
   **Archive** to download.

| Records | What goes | What always stays |
|---|---|---|
| Test attempt history | the step-by-step history of finished attempts, all of an attempt at once | the attempt, its score and result |
| Audit log | entries older than the age chosen | the last year, whatever is chosen, and the record of every purge |
| System event log | internal messages already handled | messages not yet handled |
| Email history | sent, failed and skipped emails | emails still waiting |
| Flashcard sessions | one row per session started | cards learned and progress |
| Guided Learning checkpoint tries | each try with its answers | step progress and best scores |
| Webhook delivery history | delivered and failed webhook messages | messages still being tried |

People, courses, versions, enrollments, results, certificates and files are never removed here. Details:
[runbook section 18](docs/operations-runbook.md#18-data-retention-and-purge).

## Features: Integration API and webhooks
Other company systems can talk to SkillForge (ADR-023, master spec section 13). Full details, examples and a
signature check in Node.js: [Integration API guide](docs/integration-api-guide.md).

- **API keys** (Super Admin, **Integrations & Retention → API keys**): a name, what the key may do (send allocations
  and bench time, read training status) and an optional last day. The full key (`sfk_...`) is shown once; only a hash
  is stored. Keys work only on the integration routes, for one company, at most 120 requests a minute. **Revoke**
  stops a key at once. The page shows when each key was last used. Audited: `api_key.create`, `api_key.revoke`.
- **Allocation sync** (`POST /api/v1/integrations/resource-sync`): the resource system sends up to 500 person-weeks
  per call (resource model and project hours per day). The Weekly Matrix shows them straight away; bench time is
  worked out from working hours minus allocations. Sending a week again replaces it. Each record gets its own result:
  `updated`, `unknown_employee` or `invalid` with the reasons.
- **Training status** (`GET /api/v1/integrations/users/{email}/training-status`): a person's active assignments with
  progress, training hours planned today and certificates with their verification links. Flagged exams come with the
  exam integrity engine later.
- **Webhooks** (Super Admin, **Integrations & Retention → Webhooks**): SkillForge sends `assignment.created`,
  `assignment.completed` and `certificate.issued` to `https://` addresses, signed with a secret per endpoint
  (`X-SkillForge-Signature`). Failed messages are tried again after 1 minute, 5 minutes, 30 minutes, 2 hours and 6
  hours. After 50 failed tries in a row the endpoint is turned off and the page says so. **Send test event**,
  **Deliveries** (the last 50), **Turn off/on**, **New secret** and **Delete** are on each endpoint. Exam submitted,
  exam flagged and person offboarded events come later.
- Webhooks are never sent to private, loopback, link-local or cloud metadata addresses, unless the server
  administrator lists a company system in `WEBHOOK_ALLOW_PRIVATE_HOSTS`. Old delivery records can be removed with the
  retention console (**Webhook delivery history**).

New setting (optional): `WEBHOOK_ALLOW_PRIVATE_HOSTS`, empty by default: comma-separated host names, IP addresses or
ranges of company systems with private addresses that may receive webhooks, for example
`hr.internal.example,10.20.0.0/16`. Details: [runbook section 19](docs/operations-runbook.md#19-integration-api-and-webhooks)
and the [admin guide](docs/admin-deployment-guide.md#let-webhooks-reach-other-company-systems).

## Tests
```bash
pnpm lint && pnpm typecheck && pnpm test
```
API integration tests use the `skillforge_test` database and Redis database 1 (override with `TEST_DATABASE_URL` / `TEST_REDIS_URL`). They drop and recreate all tables in the test database.

## Sign-in
- **Google** (production): set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_HOSTED_DOMAIN`, and register `https://<SERVER_NAME>/api/v1/auth/google/callback` as a redirect address in the Google client. The redirect address is worked out from `SERVER_NAME`; set `GOOGLE_REDIRECT_URI` only to override it. Only accounts from the tenant's primary domain can sign in.
- **Password** (fallback, ADR-015): on by default (`AUTH_PASSWORD_LOGIN=true`), so sign-in still works on a day Google is unavailable. Anyone can use it once an admin (Super Admin or L&D Admin) sets a temporary password for them on **Users & Roles**; it is shown once, works for 72 hours, and must be replaced at the first sign-in. Passwords need at least 12 characters. Five wrong passwords in a row lock the account for 15 minutes; an admin can unlock it sooner. Everyone can change their own password from the header. Every step is in the audit log; passwords never are. Set `AUTH_PASSWORD_LOGIN=false` to allow Google only.
- **Development login**: `AUTH_DEV_LOGIN=true`, accepted only when `NODE_ENV` is explicitly `development` or `test`. `NODE_ENV` defaults to `production`, so a missing setting fails closed.

## Deployment
SkillForge can run on company servers in two ways. Both use the same build, the same nginx settings
(`deploy/nginx/default.conf.template`) and the same database migrations, so a server can move from one
way to the other.

| | With Docker | Without Docker |
|---|---|---|
| What runs | Docker Compose: nginx, API, worker, MySQL, Redis containers | nginx, MySQL and Redis from the operating system; API and worker as systemd services |
| Server needs | Docker Engine with the Compose plugin | Node.js 22, MySQL 8, Redis 7, nginx 1.18 or later |
| Settings file | `deploy/.env.prod` | `/etc/skillforge/skillforge.env` |
| Uploaded course files | `/var/lib/skillforge/files` on the server, mounted into the API and worker | `/var/lib/skillforge/files` |
| Updates | new images built with `deploy/docker/build-images.sh` (no registry) | new release archive (`deploy/without-docker/build-release.sh`) |
| Rollback | previous image tag | `activate-release.sh --rollback` |

Uploaded course files are kept in the same server folder both ways, so moving a server to Docker leaves them where they are.
**Step-by-step guide for the Linux admin:** [docs/admin-deployment-guide.md](docs/admin-deployment-guide.md) (first installation, updates, rollback, server name, first Super Admin, Google sign-in).
Day-to-day operations (monitoring, backups, incidents) and the steps to move a server from the setup without Docker to Docker
are in [docs/operations-runbook.md](docs/operations-runbook.md).

### Deploy with Docker
No registry is used (ADR-016): the server builds its own images, or loads them from a file built elsewhere.
1. Install Docker Engine with the Compose plugin and copy the `deploy/` folder to `/opt/skillforge/deploy`. Run the commands below from `/opt/skillforge`.
2. `cp deploy/.env.prod.example deploy/.env.prod`, fill in every value (secrets: `openssl rand -base64 48`) and `chmod 600` it.
   Create the folder for uploaded files, owned by the user the API runs as (`SKILLFORGE_UID`/`SKILLFORGE_GID`, 1000 by default):
   `install -d -o 1000 -g 1000 -m 750 /var/lib/skillforge/files`
3. Put the TLS certificate and key at `TLS_CERT_DIR/fullchain.pem` and `privkey.pem`.
4. Build the images from the source code of the version to run, unpacked in its own folder (for example `/opt/skillforge/build/<version>`), then set `IMAGE_TAG` in `/opt/skillforge/deploy/.env.prod` to the version the script prints. A server without internet access loads them from a file built elsewhere instead (see the comments at the top of the script).
   ```bash
   cd /opt/skillforge/build/<version> && deploy/docker/build-images.sh
   ```
   Then run migrations and start:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d
   ```
5. Create the first Super Admin (see the admin guide, step 6), then check that `https://<host>/health` returns `"status":"ok"` with MySQL, Redis and files `up`.

### Deploy without Docker
Tested on Ubuntu 24.04 with the distribution's MySQL 8, Redis 7 and nginx 1.24 packages, and Node.js 22 from NodeSource.
Commands run as root (or with `sudo`) on the server unless the step says otherwise.

**1. Install the server software**
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs mysql-server redis-server nginx gettext-base curl rsync
```
`node` must be at `/usr/bin/node` (the systemd units use that path). Do not install Node.js from Snap.

**2. Create the service user and folders**
```bash
useradd --system --home /opt/skillforge --shell /usr/sbin/nologin skillforge
mkdir -p /opt/skillforge/releases /etc/skillforge/certs
install -d -o skillforge -g skillforge -m 750 /var/lib/skillforge/files   # uploaded course files
usermod -aG skillforge www-data   # lets nginx read the built web app
```

**3. Prepare MySQL and Redis**
```sql
CREATE DATABASE skillforge CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'skillforge'@'127.0.0.1' IDENTIFIED BY '<openssl rand -hex 32>';
GRANT ALL PRIVILEGES ON skillforge.* TO 'skillforge'@'127.0.0.1';
```
In `/etc/mysql/mysql.conf.d/mysqld.cnf` keep binary logs for point-in-time recovery (`binlog_expire_logs_seconds = 1209600`).
In `/etc/redis/redis.conf` set `requirepass <openssl rand -hex 32>` and keep `bind 127.0.0.1 -::1`, then `systemctl restart mysql redis-server`.

**4. Write the settings file**
```bash
cp skillforge.env.example /etc/skillforge/skillforge.env   # from deploy/without-docker/ or the release's deploy/ folder
chown root:skillforge /etc/skillforge/skillforge.env && chmod 640 /etc/skillforge/skillforge.env
```
Fill in `SERVER_NAME`, `DATABASE_URL` (keep `?allowPublicKeyRetrieval=true` for MySQL on the same server; use `?ssl=true` for MySQL on another host), `REDIS_URL` (`redis://:<password>@127.0.0.1:6379`), `JWT_SECRET`, `CERT_SIGNING_SECRET` (`openssl rand -base64 48`; signs certificates, never change it afterwards) and the `GOOGLE_*` values.
Keep `FILE_STORAGE_DIR=/var/lib/skillforge/files`; if you choose another folder (for example on a larger disk), change
`ReadWritePaths` in both systemd units to match, or uploads fail (the services may write only there).
The storage limits (`STORAGE_MIN_FREE_MB`, `STORAGE_QUOTA_GB`, `STORAGE_PURGE_AFTER_DAYS`, `UPLOAD_MAX_CONCURRENT_PER_USER`)
are optional; the example file lists their defaults.
Keep `NODE_ENV=production` and `HOST=127.0.0.1`: only nginx is reachable from the network.

**5. Build a release** (on a build machine, or on the server itself if it has internet access: Linux, same CPU type as the server, Node.js 22, pnpm 10)
```bash
deploy/without-docker/build-release.sh            # version defaults to the short commit id
```
This writes `release/skillforge-<version>.tar.gz` and a `.sha256` file. The archive holds `api/` (compiled API and worker,
production dependencies, migrations), `web/` (built web app) and `deploy/` (nginx template, systemd units, settings example,
`activate-release.sh`, `backup.sh`). Copy the archive and its `.sha256` file to the server and check it: `sha256sum -c skillforge-<version>.tar.gz.sha256`.

**6. Install the systemd services** (once; take the files from the release's `deploy/` folder)
```bash
cp skillforge-api.service skillforge-worker.service /etc/systemd/system/
cp activate-release.sh /usr/local/sbin/ && chmod 755 /usr/local/sbin/activate-release.sh
systemctl daemon-reload && systemctl enable skillforge-api skillforge-worker
```

**7. Activate the release**
```bash
activate-release.sh /root/skillforge-<version>.tar.gz
```
It unpacks the release to `/opt/skillforge/releases/<name>`, checks the settings file with the new release (a missing
or wrong setting stops it here, before anything changes), runs the database migrations as the `skillforge` user,
points `/opt/skillforge/current` at the new release (keeping the old one as `/opt/skillforge/previous`),
restarts both services and waits until `/health` answers.

**8. Configure nginx**
Put the certificate and key at `/etc/skillforge/certs/fullchain.pem` and `privkey.pem` (`chmod 640`, group `root`), then remove the default site:
```bash
rm -f /etc/nginx/sites-enabled/default
```
Set the server name. The script writes `SERVER_NAME` to the settings file, renders the nginx site, checks it, reloads nginx and restarts SkillForge:
```bash
sudo /opt/skillforge/current/deploy/set-server-name.sh skillforge.equest.solutions
```
Run the same command again whenever the name changes (runbook: "Change the server name").

**9. Check it**
- `curl -s https://<host>/health` returns `"status":"ok"` with MySQL, Redis and files `up`.
- `https://<host>/` opens the sign-in page; `http://` redirects to `https://`.
- Logs: `journalctl -u skillforge-api -f` and `journalctl -u skillforge-worker -f`.
- Then create the first Super Admin with the setup command ([admin guide, step 6](docs/admin-deployment-guide.md#6-create-the-first-super-admin)).

**Updates and rollback**
- Update: build a new release, copy it over, run `activate-release.sh <new archive>`. The settings are checked and migrations run before the switch; if a setting is missing, nothing changes and the running release keeps working.
- Roll back the code: `activate-release.sh --rollback` (swaps `current` and `previous`). Migrations are additive, so the previous release still works with the newer schema.
- Old releases stay in `/opt/skillforge/releases/`; delete all but the last three from time to time.

**Backups**: add to root's crontab (`/etc/skillforge/mysql-backup.cnf`, mode 600, holds a `[client]` user and password).
The script dumps the database and copies the uploaded files to `/var/backups/skillforge/files/`:
```
15 1 * * *  BACKUP_MODE=host /opt/skillforge/current/deploy/backup.sh
```

## Architecture decisions
Recorded as ADRs in the project's 10x-Team state (`.10x/adrs/`, kept in the team's Google Drive folder). Key choices: modular monolith, MySQL with raw SQL migrations, Google OIDC with rotating refresh tokens, deny-by-default permissions with team scoping, transactional outbox, deployment with Docker Compose or as systemd services without Docker.
