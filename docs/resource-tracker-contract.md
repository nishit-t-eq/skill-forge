# Resource tracker contract (what SkillForge expects)

SkillForge reads project bookings, leave and public holidays from the company resource tracker
(`https://resources.equest.solutions/`), and can ask the tracker to check a person's password at sign-in. The tracker
does not have these endpoints yet. This document is the exact contract SkillForge is built and tested against, and
the precise list of tracker changes needed (section 6). Decisions: ADR-033 (sync) and ADR-034 (password check at
sign-in). How to turn it on: [optional integrations, Resource tracker](optional-integrations.md#resource-tracker-sync-and-sign-in).

Contract version: **1**. All examples use made-up people.

## 1. Connection
- Both systems run on the same server. SkillForge calls the tracker's backend directly on the loopback address,
  for example `TRACKER_BASE_URL=http://127.0.0.1:5000/api` (the production backend's `PORT`; never the staging
  instance's port). Calls never leave the machine and never pass through nginx.
- SkillForge refuses plain `http://` for any host other than `127.0.0.1`, `::1` or `localhost`. If SkillForge moves
  to another server, use `https://resources.equest.solutions/api` with the same key.
- SkillForge never follows redirects: any 3xx answer is treated as "tracker unavailable".
- SkillForge sends no `Origin` and no cookies; requests are JSON (`Accept: application/json`).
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
| `people[]` | every person not deleted, **active and inactive** (so leavers can be listed). `id` positive integer; `email` lower case, valid; `employee_id` string ≤ 64 or null; `full_name` ≤ 255; `employment_model` ≤ 64 or null; `daily_capacity_hours` 0–24; `is_active` boolean; `reporting_manager_email` valid email or null. No passwords, roles, phone numbers, photos or addresses |
| `projects[]` | only projects booked in the range. `status` is the tracker's text (`Active`, `Pipeline`, `On Hold`, `Completed`, `InActive`, `Deleted`), ≤ 40; `billing_type` `BILLABLE` or `INTERNAL`; `client_name` ≤ 255 or null |
| `allocations[]` | every booking that overlaps the range (dates may reach outside it). `start_date` ≤ `end_date`; `allocated_hours` 0–24 or null; `allocation_percentage` 0–100; `booking_status` `CONFIRMED` or `TENTATIVE`; `hold_until` date or null; `is_billable` the effective flag (override, else the project's billing type) |
| `leaves[]` | one row per person per date, **only `APPROVED` and `PENDING`**, in the range. `leave_type` `FULL_DAY` or `HALF_DAY`. Comp off taken is a leave row like any other (pay type is not sent). No reason, no pay type |
| `holidays[]` | every holiday in the range; two rows on one date are allowed (SkillForge merges them and reports it) |
| arrays | each at most 20,000 entries |

Every `resource_id` and `project_id` in `allocations` and `leaves` must refer to an entry in `people` and `projects`;
otherwise the whole answer is refused as invalid and nothing is applied.

**Errors**
| Status | Body `code` | When | SkillForge does |
|---|---|---|---|
| 400 | `BAD_RANGE` | missing or bad dates, `to` before `from`, more than 120 days | run fails, reason shown (a SkillForge bug or setting) |
| 401 | `INTEGRATION_KEY` | key missing or wrong | stops scheduled runs; panel shows "key refused" |
| 429 | `RATE_LIMITED` | more than the tracker's limit; `Retry-After` in seconds | waits that long (at most 1 hour), then resumes |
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
{ "result": "OK" }
```
| `result` | Meaning | When |
|---|---|---|
| `OK` | the password matches an active account | |
| `WRONG` | no account with this email, wrong password, or no password set yet (invite not accepted) | the tracker counts a failure for the email |
| `INACTIVE` | password matched, but the account is deactivated or deleted | only after the password matched |
| `MUST_CHANGE` | password matched, but the person must choose a new password first (`must_change_password`, or a known default password) | only after the password matched |

Nothing else is in the answer: no name, role, id or token.

**Errors**
| Status | Body `code` | When | SkillForge does |
|---|---|---|---|
| 400 | `BAD_REQUEST` | body not `{ email, password }` strings | "The email or password is wrong." |
| 401 | `INTEGRATION_KEY` | key missing or wrong | tracker unavailable (503 to the person; Super Admin break-glass allowed) |
| 403 | `ADDRESS_NOT_ALLOWED` | not called from an allowed address (section 6) | same as 401 |
| 429 | `TOO_MANY_ATTEMPTS` | the tracker's per-email failed sign-in limit (10 in 15 minutes, the same counter as its sign-in page), or the per-key limit; `Retry-After` in seconds | "Too many sign-in attempts. Try again in N minutes." No fallback |
| 5xx or no answer | any | | tracker unavailable |

SkillForge never retries a password check, never logs, stores or caches the email-and-password pair, and counts a
`WRONG` toward its own lockout (5 in a row locks the SkillForge account for 15 minutes).

## 5. Rate and load
- Sync: about 288 near calls and 24 full calls a day, plus backfill pieces once a minute while a backfill runs.
- Sign-in: one call per SkillForge password sign-in of a tracker person (SkillForge's own limit: 20 a minute per
  address by default, then its lockout).
- The tracker's general limit (600 requests a minute per address) counts direct calls as `127.0.0.1`.

## 6. Tracker changes needed (for the tracker owner; SkillForge does not change the tracker)
One pull request against `resource_tracker_backend` `staging` (it applies equally to `master` after staging is
merged), titled "Read-only integration key, plan export and password check". Every file below is on the staging
branch (`a19f052`, with the open bench-fix branch `fix/bench-rules-and-duplicate-bookings-staging` `f909e06`).

| File | Change |
|---|---|
| `src/middleware/integrationKey.js` (new, ~50 lines) | `requireIntegrationKey`: reads `X-Integration-Key`; keys look like `rtk_<8 hex id>_<43 base64url>`; `INTEGRATION_KEYS` in `.env` holds `name:sha256hex` pairs, comma separated (two during a change of key); compares SHA-256 digests with `crypto.timingSafeEqual`; sets `req.integration = { name }`; otherwise `401 { code: 'INTEGRATION_KEY' }`. A malformed `INTEGRATION_KEYS` is logged once at start-up and refuses every key. Never reads `Authorization` |
| `src/middleware/integrationAddress.js` (new, ~30 lines) | `localOnly`: allows the request only when `req.socket.remoteAddress` is loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) **and** the request carries no `X-Forwarded-For`, `X-Real-IP` or `Forwarded` header (nginx on the same server is also loopback, so a proxied request must not pass). `INTEGRATION_ALLOWED_ADDRESSES` (comma separated, empty by default) may add exact addresses if SkillForge ever moves. Otherwise `403 { code: 'ADDRESS_NOT_ALLOWED' }`. Used on both endpoints |
| `src/routes/integrationRoutes.js` (new, ~15 lines) | `router.use(localOnly, requireIntegrationKey)`; `router.get('/plan', integrationController.getPlan)`; `router.post('/password-check', express.json({ limit: '4kb' }), passwordCheckLimit, integrationController.checkPassword)`; everything else `404` |
| `src/controllers/integrationController.js` (new, ~180 lines) | `getPlan`: validates the range (`BAD_RANGE`, at most 120 days); five read-only queries (people with `COALESCE(is_deleted,0)=0` joined to their reporting manager's email; projects booked in the range; allocations overlapping the range with `COALESCE(billable_override, billing_type='BILLABLE')`; `resource_leaves` with status `APPROVED` or `PENDING` in the range; `holidays` in the range) plus `MAX(id)` of `audit_log` and the holiday count; answers the JSON of section 3 with `Cache-Control: no-store`; logs one line per call: key name, range, row counts. `checkPassword`: validates the body (`BAD_REQUEST`); uses the same per-email limiter as `authController.login` (`TOO_MANY_ATTEMPTS` with `Retry-After`); looks up `resources` by lower-cased email; `accounts.passwordMatches` (bcrypt, runs a dummy compare for unknown emails so timing does not show whether the email exists); `WRONG` on no match (and counts the failure); then `INACTIVE` if `is_active` is false or `is_deleted` is 1; then `MUST_CHANGE` if `must_change_password` is 1 or `accounts.isDefaultPassword(password)`; else clears the limiter, calls `accounts.upgradeHash` and answers `OK`. Never logs the body, the password or the email; logs `password-check <result>` with the key name only |
| `src/controllers/authController.js` (small) | export the per-email `loginLimiter` (or move it to `src/utils/accounts.js`) so the password check and the sign-in page share one failure counter |
| `src/middleware/security.js` (small) | `passwordCheckLimiter`: per key, 120 a minute by default (`PASSWORD_CHECK_PER_MINUTE`); the general `/api` limit still applies |
| `src/server.js` (+2 lines) | `const integrationRoutes = require('./routes/integrationRoutes');` and `app.use('/api/integration/v1', integrationRoutes);` after the general limiter |
| `scripts/new-integration-key.js` (new, ~20 lines) | prints a new key (for SkillForge's settings file, `TRACKER_API_KEY`) and the `name:sha256hex` line for the tracker's `.env` |
| `.env.example` | `INTEGRATION_KEYS=`, `INTEGRATION_ALLOWED_ADDRESSES=`, `PASSWORD_CHECK_PER_MINUTE=120` with comments |
| `test/integrationKey.test.js` (new, `node --test`) | right key, wrong key, missing key, `Authorization` token refused, two keys during a change, malformed `INTEGRATION_KEYS` |
| `test/integrationAddress.test.js` (new) | loopback allowed; loopback with `X-Forwarded-For` refused; other address refused; allow-list |
| `test/integrationController.test.js` (new) | range rules; plan answer shape from a stubbed database; password-check answers `OK`, `WRONG` (unknown email and wrong password give the same body), `INACTIVE` and `MUST_CHANGE` only after a matching password; limiter shared with sign-in; nothing written to the console contains the password |
| `e2e/localintegration.js` (new, like the other `e2e/local*.js`) | against a seeded local tracker: plan for a small week (holiday, half-day leave, a hold, an inactive person), more than 120 days refused, password check for each result |
| `system_documentation.md` | new section: both endpoints, `INTEGRATION_KEYS`, `INTEGRATION_ALLOWED_ADDRESSES`, making and changing a key, and that nginx must not expose `/api/integration/` |
| nginx site for `resources.equest.solutions` (server configuration, not the repository) | `location /api/integration/ { return 404; }` so the endpoints are never reachable from outside, even if the address check were wrong |

**Security summary for the tracker owner**
- The key is read-only for data (one export, one yes/no check), stored only as a SHA-256 hash, and two keys can be
  valid at once so a key can be changed without downtime.
- The password check is reachable only from the server itself (loopback, not through nginx) **and** with the key,
  is rate limited per email (shared with the sign-in page) and per key, answers only one word, and never logs the
  body. Unknown emails and wrong passwords get the same answer and similar timing.
- No passwords, hashes, tokens, roles or personal details beyond name, email, employee ID and manager email leave
  the tracker.

**Optional, separate pull requests**
- **T4 Holiday safeguards** (recommended, because SkillForge follows the tracker's list):
  `src/migrations/035_holidays_unique_date.sql` (merge rows that share a date, then
  `UNIQUE KEY uq_holiday_date (holiday_date)`; numbered after the bench-fix branch's `034`),
  `src/controllers/holidayController.js` refuses weekend dates and a date already present (409) and calls
  `audit.record`; `src/utils/audit.js` adds `holiday: { table: 'holidays' }`.
- **Bench fixes** are already open as `fix/bench-rules-and-duplicate-bookings-staging` (no duplicate project booking
  per day, half-day leave = half, holidays and weekends skipped). SkillForge applies the same rules on its side.

## 7. How SkillForge maps the answer
| Tracker | SkillForge |
|---|---|
| person `email` at `TRACKER_EMAIL_DOMAIN` | matched to the SkillForge person with that email; else by `employee_id` = employee code (reported); else listed as unmatched |
| person inactive | listed as a leaver; while tracker sign-in is on, their SkillForge sessions end once; never offboarded automatically |
| `daily_capacity_hours` | compared with the SkillForge work pattern; differences listed (SkillForge stays the master) |
| `reporting_manager_email` | compared with the SkillForge manager; differences listed (SkillForge stays the master) |
| `employment_model` | current week only: Dedicated → DEDICATED; Floating, Buffer, Contract → FLOATING; no counted booking all week → BENCH; other text reported, model unchanged; people set to UNASSIGNED in SkillForge are left alone |
| booking | one row per working day: weekends, tracker holidays and approved full-day leave skipped; hours = `allocated_hours` if above 0, else percentage × the SkillForge day; approved half-day leave caps the day at half; counted only if `CONFIRMED` and the project status is in `TRACKER_COUNTED_PROJECT_STATUSES` (default Active, Pipeline); holds and other statuses are kept as markers that leave the time free; the same project twice on one day is added up and reported; more than the day is reported |
| leave | approved full day: no free hours; approved half day: half; pending: shown, not counted |
| holiday | compared first; after a Super Admin adopts the tracker's list, it is written for the sync window and the holiday screen is read-only |
