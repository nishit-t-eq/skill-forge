# Resource tracker contract (what SkillForge expects)

SkillForge reads project bookings, leave and public holidays from the company resource tracker
(`https://resources.equest.solutions/`), and can ask the tracker to check a person's password at sign-in. The tracker
does not have these endpoints yet. This document is the exact contract SkillForge is built and tested against, and
the precise list of tracker changes needed (section 6). Decisions: ADR-033 (sync) and ADR-034 (password check at
sign-in). How to turn it on: [optional integrations, Resource tracker](optional-integrations.md#resource-tracker-sync-and-sign-in).

Contract version: **1**. All examples use made-up people.

## 1. Connection
- Both systems run on the same server. In production SkillForge talks to the tracker over a **Unix socket** that only
  the tracker can create, for example `TRACKER_SOCKET_PATH=/run/resource-tracker/integration.sock` (security review
  M8). A TCP port on the loopback address does not prove who answers: if the tracker is down or restarting, any local
  program could listen on its port and collect the passwords SkillForge sends to the password check. A socket file in
  a folder only the tracker can write cannot be taken over that way.
  - The tracker runs under pm2 as the user `nodejs`, so systemd-tmpfiles creates its socket folder at every boot
    (tracker `system_documentation.md` section 7): `/etc/tmpfiles.d/resource-tracker.conf` holds
    `d /run/resource-tracker 2750 nodejs skillforge -`. The setgid bit (`2`) gives the socket the group `skillforge`;
    the tracker makes the socket `0660`. So SkillForge's user (in group `skillforge`) can connect and no one else can.
    Alternative, if the tracker gets its own systemd service: `RuntimeDirectory=resource-tracker`,
    `RuntimeDirectoryMode=0750`, `Group=skillforge` (add `RuntimeDirectoryPreserve=yes` when SkillForge runs in
    Docker, so a tracker restart does not replace the folder under the containers' mount).
  - SkillForge refuses the socket (treats the tracker as unavailable) when the path is not a socket, or when the
    socket or its folder can be written by every user. Mode `2750` on the folder and `0660` on the socket pass.
  - SkillForge in Docker reaches the socket through a bind mount of the folder (not of the socket file, which is
    replaced at each tracker restart) and the host's `skillforge` group id added to the API and worker containers:
    `deploy/docker-compose.tracker.yml` and the admin deployment guide.
  - The integration routes are served **only** on the socket, never on the tracker's public TCP port, so they are not
    reachable through nginx or from the network at all.
- Outside production (development, staging tests) `TRACKER_BASE_URL=http://127.0.0.1:<port>/api` on the loopback
  address is allowed. SkillForge refuses plain `http://` for any other host, and in production refuses plain
  `http://` altogether (tracker sign-in then fails closed). If SkillForge ever moves to another server, use
  `https://resources.equest.solutions/api` with the same key; the tracker would then need a separate, authenticated
  HTTPS listener for the integration routes (not part of this change).
- SkillForge never follows redirects: any 3xx answer is treated as "tracker unavailable".
- SkillForge sends no `Origin` and no cookies; requests are JSON (`Accept: application/json`). Over the socket the
  request line is `GET /api/integration/v1/plan?...` with `Host: localhost`.
- Timeouts: export 15 seconds (`TRACKER_TIMEOUT_MS`), password check 5 seconds (`TRACKER_SIGN_IN_TIMEOUT_MS`).
- Size caps: SkillForge stops reading an export answer above 10 MB (`TRACKER_MAX_RESPONSE_MB`) and a password-check
  answer above 16 KB, and treats it as invalid.

## 2. Authentication: the integration key
Every request carries one header:
```
X-Integration-Key: rtk_1a2b3c4d_<43 random base64url characters>
```
- The key is **read-only for data**: it allows exactly the two endpoints below and nothing else. A tracker sign-in
  token is never accepted on these endpoints, and the key is accepted nowhere else.
- The tracker stores only `name:sha256hex` pairs in `INTEGRATION_KEYS` (comma separated, two at a time while a key is
  changed) and compares with `crypto.timingSafeEqual`.
- Missing or wrong key: `401` with
  ```json
  { "success": false, "code": "INTEGRATION_KEY", "message": "Integration key missing or not valid." }
  ```
  SkillForge then stops scheduled runs until a Super Admin presses **Resume** (and treats sign-in as "tracker
  unavailable").

## 3. `GET /api/integration/v1/plan?from=YYYY-MM-DD&to=YYYY-MM-DD`
Everything SkillForge needs for a date range, in one answer. `from` ≤ `to`, at most **120 days** inclusive.
SkillForge asks for whole weeks (Monday to Sunday): this week and next every 5 minutes, one week back to eight weeks
ahead every 60 minutes, and 4-week pieces for the one-off backfill from 2026-01-01.

**Answer `200`** (`Content-Type: application/json`, `Cache-Control: no-store`):
```json
{
  "contract_version": 1,
  "generated_at": "2027-01-25T04:35:00.000Z",
  "timezone": "Asia/Kolkata",
  "range": { "from": "2027-01-25", "to": "2027-02-07" },
  "change_marker": { "audit_max_id": 18234, "holidays_count": 14 },
  "people": [
    { "id": 12, "email": "asha.rao@equestsolutions.net", "employee_id": "EQ-0042", "full_name": "Asha Rao",
      "employment_model": "Dedicated", "daily_capacity_hours": 8, "is_active": true,
      "reporting_manager_email": "meera.iyer@equestsolutions.net" },
    { "id": 31, "email": "bilal.khan@equestsolutions.net", "employee_id": null, "full_name": "Bilal Khan",
      "employment_model": "Floating", "daily_capacity_hours": 8, "is_active": false, "reporting_manager_email": null }
  ],
  "projects": [
    { "id": 7, "name": "Atlas", "client_name": "Northwind", "status": "Active", "billing_type": "BILLABLE" },
    { "id": 9, "name": "Delta", "client_name": null, "status": "Pipeline", "billing_type": "INTERNAL" }
  ],
  "allocations": [
    { "id": 901, "resource_id": 12, "project_id": 7, "start_date": "2027-01-25", "end_date": "2027-01-29",
      "allocated_hours": 4, "allocation_percentage": 50, "booking_status": "CONFIRMED", "hold_until": null,
      "is_billable": true },
    { "id": 944, "resource_id": 12, "project_id": 9, "start_date": "2027-01-27", "end_date": "2027-02-05",
      "allocated_hours": null, "allocation_percentage": 50, "booking_status": "TENTATIVE",
      "hold_until": "2027-02-05", "is_billable": false }
  ],
  "leaves": [
    { "id": 55, "resource_id": 31, "date": "2027-01-27", "leave_type": "HALF_DAY", "status": "APPROVED" },
    { "id": 56, "resource_id": 12, "date": "2027-02-01", "leave_type": "FULL_DAY", "status": "PENDING" }
  ],
  "holidays": [
    { "id": 3, "date": "2027-01-26", "name": "Republic Day" }
  ]
}
```

| Field | Rules SkillForge checks (zod, strictly typed; unknown extra fields are ignored so additive tracker changes do not break it) |
|---|---|
| `contract_version` | the number `1`; any other value fails the run ("tracker answers a different contract version") |
| `generated_at` | ISO 8601 date and time |
| `timezone` | IANA zone; must equal SkillForge's company time zone (default `Asia/Kolkata`), otherwise the run fails |
| `range` | must equal the `from` and `to` asked for |
| `change_marker` | `audit_max_id` integer or null, `holidays_count` integer ≥ 0; logged only, never relied on |
| `people[]` | every person **with a usable email**, **active and inactive** (so leavers can be listed). People without a usable email are left out together with their bookings and leave, and so is the older record when two people share one email; the tracker's log line for the call lists their ids. SkillForge refuses an answer with one email twice. A linked person who is left out because their email became empty or unusable is treated like a deleted one: marked inactive and signed out (they could not pass the password check either, and SkillForge cannot tell whether they still work there) until the email is fixed; rows soft-deleted with the legacy `is_deleted = 1` are sent with `is_active: false`. People hard-deleted from `resources` are simply absent: SkillForge treats a linked person who is missing from the answer as inactive (security review H2), so deleting someone in the tracker never leaves them signed in to SkillForge. `id` positive integer; `email` lower case, valid; `employee_id` string ≤ 64 or null; `full_name` ≤ 255; `employment_model` ≤ 64 or null; `daily_capacity_hours` 0–24; `is_active` boolean; `reporting_manager_email` valid email or null. No passwords, roles, phone numbers, photos or addresses |
| `projects[]` | only projects booked in the range. `status` is the tracker's text (`Active`, `Pipeline`, `On Hold`, `Completed`, `InActive`, `Deleted`), ≤ 40; `billing_type` `BILLABLE` or `INTERNAL`; `client_name` ≤ 255 or null |
| `allocations[]` | every booking that overlaps the range (dates may reach outside it). `start_date` ≤ `end_date`; `allocated_hours` number or null, **not used** (it is often filled assuming 8 h; see section 7); `allocation_percentage` 0–1000 or null, the share of the person's tracker day as saved: above 100 is real over-booking (10 h for an 8 h person is 125), and empty or 0 counts as 100, as on the tracker's Bench Board; `booking_status` `CONFIRMED` or `TENTATIVE`; `hold_until` date or null; `is_billable` the effective flag (override, else the project's billing type) |
| `leaves[]` | **only `APPROVED` and `PENDING`**, in the range. The tracker's database does not stop two rows for one person and date; SkillForge adds them up as the tracker does (half = 50%, full = 100%, at most a full day) and reports it. `leave_type` `FULL_DAY` or `HALF_DAY`. Comp off taken is a leave row like any other (pay type is not sent). No reason, no pay type |
| `holidays[]` | every holiday in the range; two rows on one date are allowed (SkillForge merges them and reports it) |
| arrays | each at most 20,000 entries; above that the tracker answers `400 BAD_RANGE` instead of a partial list |

**What is all or nothing, and what is per row.** The envelope, `people`, `projects` and `holidays` must match
exactly, with no person id, email or project id twice; otherwise the whole answer is refused and nothing is applied.
A single `allocations` or `leaves` row that breaks the rules above (a bad value, or a `resource_id` or `project_id`
not in the answer) is set aside and reported (`REJECTED_ROW`), and the rest is applied; the weeks that row touches
for its person keep what SkillForge has stored (every week of the run when its dates are unreadable), so a row
SkillForge cannot read never deletes stored bookings. More than 10 such rows that are also more than 5% of the
booking and leave rows refuse the whole answer, so a broken tracker cannot empty SkillForge row by row, and the
safety brake compares stored rows without the kept weeks.

**Errors**
| Status | Body `code` | When | SkillForge does |
|---|---|---|---|
| 400 | `BAD_RANGE` | missing or bad dates, `to` before `from`, more than 120 days, or more than 20,000 rows in a list | run fails, reason shown (a SkillForge bug or setting; lower the window) |
| 401 | `INTEGRATION_KEY` | key missing or wrong | stops scheduled runs; panel shows "key refused" |
| 429 | `RATE_LIMITED` | more than the per-key limit (section 5); `Retry-After` in seconds | waits that long (at most 1 hour), then resumes |
| 5xx | any | tracker error | retried twice with backoff (1 s, then 3 s), then the run fails; next run as scheduled |

## 4. `POST /api/integration/v1/password-check`
Checks one person's tracker password. No token is issued and nothing changes in the tracker except its failed
sign-in counter (shared with its own sign-in page) and the hash upgrade it already does at sign-in.

Request (`Content-Type: application/json`, body at most 4 KB):
```json
{ "email": "asha.rao@equestsolutions.net", "password": "<the password the person typed>" }
```

**Answer `200`**:
```json
{ "result": "OK", "person_id": 12 }
```
| `result` | Meaning | When |
|---|---|---|
| `OK` | the password matches an active account | `person_id` is the `resources.id` whose password matched (the same `id` as in the plan's `people`). SkillForge refuses the sign-in when it differs from the person the account is linked to (an email given to someone new) until a Super Admin confirms (security review M2) |
| `WRONG` | no account with this email, wrong password, or no password set yet (invite not accepted) | the tracker counts a failure for the email |
| `INACTIVE` | password matched, but the account is deactivated or deleted | only after the password matched |
| `MUST_CHANGE` | password matched, but the person must choose a new password first (`must_change_password`, or a known default password) | only after the password matched |

Nothing else is in the answer: no name, role or token. `person_id` is only in an `OK` answer, never in the others.

**Errors**
| Status | Body `code` | When | SkillForge does |
|---|---|---|---|
| 400 | `BAD_REQUEST` | body larger than 4 KB, not JSON, or not `{ email, password }` non-empty strings | "The email or password is wrong." and an error in SkillForge's log (a SkillForge bug); never break-glass |
| 401 | `INTEGRATION_KEY` | key missing or wrong | tracker unavailable (503 to the person; Super Admin break-glass allowed) |
| 429 | `TOO_MANY_ATTEMPTS` | **only** the per-email failed sign-in limit (10 in 15 minutes, the same counter as the tracker's sign-in page); `Retry-After` in seconds | "Too many sign-in attempts. Try again in N minutes." No fallback |
| 429 | `RATE_LIMITED` | the per-key limit (section 5) | tracker unavailable (503; Super Admin break-glass allowed): one person's sign-in must not lock out everyone (security review M6) |
| 5xx or no answer | any | | tracker unavailable |

The two 429 codes must stay distinct: SkillForge reads the body's `code` to tell them apart.

SkillForge never retries a password check, never logs, stores or caches the email-and-password pair, and counts a
`WRONG` toward its own lockout (5 in a row locks the SkillForge account for 15 minutes).

## 5. Rate and load
- Sync: about 288 near calls and 24 full calls a day, plus backfill pieces once a minute while a backfill runs.
- Sign-in: one call per SkillForge password sign-in of a tracker person. SkillForge's own limits come first: 20 a
  minute per address by default, its lockout after 5 wrong passwords, and the same lockout for addresses it has no
  account for (so a guesser cannot use up the tracker's per-key allowance through unknown addresses).
- Tracker limits on the integration routes: per key, 120 password checks a minute (`PASSWORD_CHECK_PER_MINUTE`) and
  60 plan calls a minute (`PLAN_PER_MINUTE`), answered `429 RATE_LIMITED`; per email, the shared sign-in limiter,
  answered `429 TOO_MANY_ATTEMPTS`. The general `/api` limiter (600 a minute per person or address) is on the public
  app only and does not apply to the socket.

## 6. Tracker changes needed (for the tracker owner; SkillForge does not change the tracker)
One pull request against `resource_tracker_backend` `staging` (it applies equally to `master` after staging is
merged), titled "Read-only integration key, plan export and password check". Checked against staging `59a6dc3`
(28 December 2026, after the bench-fix merge). Every file named as existing is on that commit.

| File | Change |
|---|---|
| `src/middleware/integrationKey.js` (new, ~50 lines) | `requireIntegrationKey`: reads `X-Integration-Key`; keys look like `rtk_<8 hex id>_<43 base64url>`; `INTEGRATION_KEYS` in `.env` holds `name:sha256hex` pairs, comma separated (two during a change of key); compares SHA-256 digests with `crypto.timingSafeEqual`; sets `req.integration = { name }`; otherwise `401 { code: 'INTEGRATION_KEY' }`. A malformed `INTEGRATION_KEYS` is logged once at start-up and refuses every key. Never reads `Authorization` |
| `src/integrationApp.js` (new, ~40 lines) | a **second, separate** Express app for the integration routes only: `express.json({ limit: '4kb' })`, `security.headersMiddleware()`, `app.use('/api/integration/v1', integrationRoutes)`, `security.notFound`, `security.errorHandler`. No CORS, no cookies, no `trust proxy`, and not the general `/api` limiter (its key uses `req.ip`, which a Unix socket does not have) |
| `src/server.js` (+15 lines) | after the existing `app.listen(PORT, ...)`: when `INTEGRATION_SOCKET` is set, remove a stale socket file, `integrationApp.listen(INTEGRATION_SOCKET)`, then `fs.chmodSync(INTEGRATION_SOCKET, 0o660)`; log the path. The public `app` does **not** mount `/api/integration` (its existing `security.notFound` answers 404 for it, in any letter case) |
| `src/routes/integrationRoutes.js` (new, ~15 lines) | `router.use(requireIntegrationKey)`; `router.get('/plan', planLimiter, integrationController.getPlan)`; `router.post('/password-check', passwordCheckLimiter, integrationController.checkPassword)`; everything else `404` |
| `src/controllers/integrationController.js` (new, ~190 lines) | `getPlan`: validates the range (`BAD_RANGE`, at most 120 days); five read-only queries: all `resources` with `is_active` reported as `is_active AND COALESCE(is_deleted, 0) = 0`, joined to the reporting manager's email; projects booked in the range; allocations overlapping the range with `COALESCE(billable_override, billing_type = 'BILLABLE')`; `resource_leaves` with status `APPROVED` or `PENDING` in the range; `holidays` in the range; plus `MAX(id)` of `audit_log` and the holiday count; answers the JSON of section 3 with `Cache-Control: no-store`; logs one line per call: key name, range, row counts. `checkPassword`: validates the body (`BAD_REQUEST`); per-email limiter shared with `authController.login` (`429 { code: 'TOO_MANY_ATTEMPTS' }` with `Retry-After`); looks up `resources` by lower-cased email; for an unknown email runs one bcrypt compare against a fixed dummy hash (`accounts.passwordMatches` returns at once for a missing hash, which would show whether the email exists); the same order as `authController.login`: no match → `WRONG` (and `loginLimiter.fail`); match → `loginLimiter.clear`; then `INACTIVE` if `is_active` is false or `is_deleted` is 1; then `accounts.upgradeHash`; then `MUST_CHANGE` if `must_change_password` is 1 or `accounts.isDefaultPassword(password)`; else `{ result: 'OK', person_id: <resources.id> }`. Never logs the body, the password or the email; logs `password-check <result>` with the key name only |
| `src/controllers/authController.js` (1 line) | `module.exports.loginLimiter = loginLimiter` (it is `accounts.createLimiter({ max: 10, windowMs: 15 * 60 * 1000 })`, created from `createLimiter` in `src/utils/passwordRules.js`), so the password check and the sign-in page share one failure counter |
| `src/middleware/security.js` (small) | `passwordCheckLimiter` (per key name, 120 a minute, `PASSWORD_CHECK_PER_MINUTE`) and `planLimiter` (per key name, 60 a minute, `PLAN_PER_MINUTE`), both with the existing `limiter()` helper and `keyGenerator: (req) => 'key:' + req.integration.name`, so they answer `429 { code: 'RATE_LIMITED' }` with `Retry-After` |
| `scripts/new-integration-key.js` (new, ~20 lines) | prints a new key (for SkillForge's settings file, `TRACKER_API_KEY`) and the `name:sha256hex` line for the tracker's `.env` |
| `.env.example` (new file; staging has none) | `INTEGRATION_KEYS=`, `INTEGRATION_SOCKET=/run/resource-tracker/integration.sock`, `PASSWORD_CHECK_PER_MINUTE=120`, `PLAN_PER_MINUTE=60`, with comments |
| `test/integrationKey.test.js` (new, `node --test`) | right key, wrong key, missing key, `Authorization` token refused, two keys during a change, malformed `INTEGRATION_KEYS` |
| `test/integrationApp.test.js` (new) | the integration app answers on a socket in a temporary folder, socket mode `0660`; the public app answers 404 for `/api/integration/v1/plan`, `/API/Integration/v1/plan` and `//api/integration/v1/plan` |
| `test/integrationController.test.js` (new) | range rules; plan answer shape from a stubbed database, including a soft-deleted person sent as inactive; password check answers `OK` with `person_id`, `WRONG` (unknown email and wrong password give the same body), `INACTIVE` and `MUST_CHANGE` only after a matching password; per-email limit answers `TOO_MANY_ATTEMPTS` and the per-key limit `RATE_LIMITED`; limiter shared with sign-in; nothing written to the console contains the password |
| `e2e/localintegration.js` (new, like the other `e2e/local*.js`) | against a seeded local tracker over its socket: plan for a small week (holiday, half-day leave, a hold, an inactive person), more than 120 days refused, password check for each result |
| `system_documentation.md` | new section: both endpoints, `INTEGRATION_KEYS`, `INTEGRATION_SOCKET` and its folder (`RuntimeDirectory=resource-tracker`, `RuntimeDirectoryMode=0750`, group `skillforge`), making and changing a key, and that the routes are never on the public port |
| socket folder (server configuration, not the repository) | the tracker runs under pm2 as `nodejs`: `/etc/tmpfiles.d/resource-tracker.conf` with `d /run/resource-tracker 2750 nodejs skillforge -`, then `sudo systemd-tmpfiles --create /etc/tmpfiles.d/resource-tracker.conf`; `INTEGRATION_SOCKET=/run/resource-tracker/integration.sock` in the tracker's `.env`. With its own systemd service instead: `RuntimeDirectory=resource-tracker`, `RuntimeDirectoryMode=0750`, `Group=skillforge` |
| nginx site for `resources.equest.solutions` (server configuration, not the repository) | belt and braces, before the other regex locations: `location ~* ^/+api/+integration(/\|$) { return 404; }` (case-insensitive and tolerant of doubled slashes, matching how Express routes) |

**Security summary for the tracker owner**
- The key is read-only for data (one export, one yes/no check), stored only as a SHA-256 hash, and two keys can be
  valid at once so a key can be changed without downtime.
- The password check is reachable only through a socket file in a folder only the tracker and SkillForge can open,
  never over the network or nginx, **and** only with the key. It is rate limited per email (shared with the sign-in
  page) and per key, answers one word plus the matching person's id, and never logs the body. Unknown emails and
  wrong passwords get the same answer and similar timing.
- No passwords, hashes, tokens, roles or personal details beyond name, email, employee ID and manager email leave
  the tracker.

**Optional, separate pull requests**
- **T4 Holiday safeguards** (recommended, because SkillForge follows the tracker's list):
  `src/migrations/035_holidays_unique_date.sql` (merge rows that share a date, then
  `UNIQUE KEY uq_holiday_date (holiday_date)`; numbered after the two `034_*` migrations on staging),
  `src/controllers/holidayController.js` refuses weekend dates and a date already present (409) and calls
  `audit.record`; `src/utils/audit.js` adds `holiday: { table: 'holidays' }`. SkillForge also holds back a run that
  would remove holidays it adopted (security review M4), so this is a second safeguard, not the only one.
- **End tracker sessions on a password change** (security review I1, optional): staging already has
  `resources.sessions_valid_from` (migration `025`). If the password check also refused tokens older than it, a
  tracker password change could end SkillForge sessions too; today it does not (see ADR-034).
- The bench fixes (no duplicate project booking per day, half-day leave = half, holidays and weekends skipped) are
  merged into staging. SkillForge applies the same rules on its side.

## 7. How SkillForge maps the answer
| Tracker | SkillForge |
|---|---|
| person `email` at `TRACKER_EMAIL_DOMAIN` | matched first, for everyone, to the SkillForge person with that email; only then, for people still unmatched, by `employee_id` = employee code, and only when the tracker record is active and the code is unique on both sides (reported; security review M3). The answer's order never changes the result. Else listed as unmatched |
| the link | the tracker `id` is stored on the SkillForge account. A later sync or `OK` answer naming a different tracker person is held for a Super Admin to confirm on the Integrations page; until then the person cannot sign in with the tracker password |
| person inactive, soft-deleted, or linked but missing from the answer | marked inactive in SkillForge: while tracker sign-in is on (and they are not a local account), their sessions end and they cannot sign in or renew a session in any way. Sessions are ended before the mark is saved; if that fails the person is listed and retried on the next run. Listed as a leaver; never offboarded automatically |
| local accounts | people a Super Admin marks local sign in with their SkillForge password, and the tracker's view of them is ignored for sign-in. They are for admins with no tracker account; at least one Super Admin always stays local, as the way in during a tracker outage |
| `daily_capacity_hours` | compared with the SkillForge work pattern; differences listed (SkillForge stays the master) |
| `reporting_manager_email` | compared with the SkillForge manager; differences listed (SkillForge stays the master) |
| `employment_model` | current week only: Dedicated → DEDICATED; Floating, Buffer, Contract → FLOATING; no counted booking all week (with working time that week) → BENCH; other text reported, model unchanged; people set to UNASSIGNED in SkillForge are left alone |
| booking | one row per working day: weekends, holidays and approved full-day leave skipped. Hours follow the tracker's own rule (`dayBench`, `src/utils/benchRules.js`) so both systems show the same numbers: percentage (empty or 0 = 100) × the person's tracker `daily_capacity_hours` (8 when 0), never `allocated_hours`. On an approved half-day leave the counted work is capped at the half day left (the tracker's "worked" hours); otherwise nothing is capped, so over-booking above 100% is stored as it is, shows in the Weekly Matrix and is reported. SkillForge's work pattern stays the capacity: if it differs from the tracker day, the booked hours are still the tracker's, the difference shows as free or over-booked time, and `CAPACITY_DIFFERENCE` is listed; a booking on a day the work pattern has no hours is kept, not dropped; counted only if `CONFIRMED` and the project status is in `TRACKER_COUNTED_PROJECT_STATUSES` (default Active, Pipeline); holds and other statuses are kept as markers that leave the time free; the same project twice on one day is added up and reported |
| leave | rows on one date added up (two half days are a full day); approved full day: no free hours; approved half day: half; pending: shown, not counted |
| holiday | compared first; after a Super Admin adopts the tracker's list, it is written for the sync window and the holiday screen is read-only. Before adoption, SkillForge's own list decides which days are skipped |
| safety brake | a run is held back when it would drop far fewer people, matched people or counted booking days for the same dates than are stored, or remove adopted holidays. Leavers are still handled. A Super Admin can review and apply it once with the next Sync now within 30 minutes |
