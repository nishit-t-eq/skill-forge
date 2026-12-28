# SkillForge Integration API guide

For the teams that connect other company systems to SkillForge: the resource or allocation system, the attendance
system, HR tools. It covers API keys, the two integration endpoints (resource sync and training status) and webhooks (ADR-023, master spec section 13).
All examples use made-up people and the `skillforge.test` domain; replace `https://skillforge.example.test` with your
SkillForge address.

## 1. API keys

A Super Admin creates keys on **Integrations & Retention → API keys**: a name (which system uses it), what it may do,
and optionally the last day it works. The full key is shown **once**; SkillForge stores only a SHA-256 hash of it.

| Permission (scope) | Allows |
|---|---|
| `resource-sync:write` | `POST /api/v1/integrations/resource-sync` |
| `training-status:read` | `GET /api/v1/integrations/users/{email}/training-status` |

- A key looks like `sfk_3f9a1c0b7d2e_<43 characters>`. The `sfk_3f9a1c0b7d2e_` part is shown on the page so you can
  tell keys apart; it is not enough to use the key.
- Send it on every request: `Authorization: Bearer sfk_3f9a1c0b7d2e_...`
- A key belongs to one company and acts for it, limited to its scopes. It cannot sign in, open any page or call any
  other route (`403`). A signed-in person cannot call the training-status route (`401 API_KEY_REQUIRED`).
- Unknown, revoked or expired key: `401` with code `INVALID_API_KEY`.
- **Limit**: 120 requests a minute per key. Above that: `429 RATE_LIMITED`; the `RateLimit-Limit` and
  `RateLimit-Remaining` headers show where you are. Wait for the next minute.
- **Wrong keys**: after 30 requests with a wrong, revoked or expired key in one minute from the same address, every
  request with a key from that address gets `429 RATE_LIMITED` (with `Retry-After: 60`) until the minute is over, even
  with a good key. Fix the key rather than retrying.
- Writes made with a key are in the audit log as `api-key:sfk_<id>_ (<name>)` with the key's id and name in the
  details. The Super Admin page shows when each key was last used (updated at most once a minute).
- Keep keys in the other system's secret store, never in code or tickets. To rotate: create a new key, switch the
  other system to it, then **Revoke** the old one (it stops working at once).

Errors always have this shape:
```json
{ "error": { "code": "INVALID_API_KEY", "message": "The API key is not valid, has expired or was revoked." } }
```

## 2. Send allocations and bench time: `POST /api/v1/integrations/resource-sync`

Scope `resource-sync:write`. Up to **500 records** per call. Each record is one person's week. SkillForge updates the
same data the Weekly Matrix uses: the person's resource model and their project allocations for that week.

For the company resource tracker, SkillForge now pulls the data itself instead (the resource tracker sync, off by
default: [Optional integrations](optional-integrations.md#resource-tracker-sync-and-sign-in)). Both write the same
synced rows, so use one or the other, not both.

```bash
curl -s https://skillforge.example.test/api/v1/integrations/resource-sync \
  -H "Authorization: Bearer $SKILLFORGE_KEY" -H "Content-Type: application/json" \
  -d @week.json
```

`week.json`:
```json
{
  "records": [
    {
      "employee_email": "ravi@skillforge.test",
      "week_start": "2026-12-14",
      "model": "FLOATING",
      "deployed_hours": 20,
      "bench_hours": 20,
      "daily_allocations": [
        { "date": "2026-12-14", "project": "Northwind Portal", "hours": 6 },
        { "date": "2026-12-15", "project": "Northwind Portal", "hours": 4 },
        { "date": "2026-12-15", "project": "Harbor Analytics", "hours": 2 },
        { "date": "2026-12-16", "project": "Harbor Analytics", "hours": 8 }
      ]
    },
    { "employee_email": "nobody@skillforge.test", "week_start": "2026-12-14", "model": "BENCH", "daily_allocations": [] },
    { "employee_email": "kiran@skillforge.test", "week_start": "2026-12-15", "model": "BENCH", "daily_allocations": [] }
  ]
}
```

| Field | Rules |
|---|---|
| `employee_email` | The person's email in SkillForge (case does not matter). Matched within your company only |
| `week_start` | The **Monday** of the week, `YYYY-MM-DD` |
| `model` | `DEDICATED`, `FLOATING`, `BENCH` or `UNASSIGNED` (`UNASSIGNED` people are on the Weekly Matrix only in weeks with a project booking or planned training) |
| `daily_allocations` | Up to 100 entries; each `date` inside that week, `project` 1 to 150 characters, `hours` above 0 and at most 24. The same project twice on a day is added up; a day may not add up to more than 24 hours |
| `deployed_hours` | Optional. Checked against the allocations; a mismatch is reported as a note, the allocations are used |
| `bench_hours` | Optional and not stored: SkillForge works out bench time from the person's working hours (work pattern, public holidays) minus allocations and training, exactly as the Weekly Matrix shows it |

No other fields are accepted. Answer (`200`):
```json
{
  "results": [
    { "index": 0, "employee_email": "ravi@skillforge.test", "week_start": "2026-12-14", "status": "updated",
      "reasons": ["bench_hours is not stored: SkillForge works out bench time from working hours minus allocations"] },
    { "index": 1, "employee_email": "nobody@skillforge.test", "week_start": "2026-12-14", "status": "unknown_employee",
      "reasons": ["No person with the email nobody@skillforge.test in this company"] },
    { "index": 2, "employee_email": "kiran@skillforge.test", "week_start": "2026-12-15", "status": "invalid",
      "reasons": ["week_start 2026-12-15 is not a Monday"] }
  ],
  "summary": { "updated": 1, "unknown_employee": 1, "invalid": 1, "failed": 0 }
}
```

- One bad record does not stop the others. `index` is the record's position in your list. Each record is saved on
  its own: a record that is well formed but cannot be saved (an unexpected database error) is reported as `failed`
  with a short reason, nothing of it is kept, and the other records are still saved.
- **Sending the same week again replaces** that person's synced allocations for that week; it never adds to them.
  To clear a week, send the record with `"daily_allocations": []`.
- `model` is applied only from the record whose week contains today (company time zone). Records for other weeks
  update their allocations but leave the model alone, so a call with several weeks does not let the last week win.
- Allocations a manager typed in SkillForge by hand are left alone, except a hand-typed row on the **same day and
  project** as a synced row: your system is the master for project time, so the synced row replaces it. Each
  replaced row is listed in the record's `reasons` ("replaced the hand-typed row on 2026-12-21 for Atlas (3 h)") and
  in the audit entry. Project names are compared as the database compares them: case, accents and trailing spaces
  do not matter.
- The call as a whole is refused with `400` when the body is not `{ "records": [...] }`, is empty, or has more than
  500 records.
- Every call is one audit entry, `integration.resource_sync`, with the counts.
- A Super Admin or L&D Admin signed in to SkillForge can also call this route (with their session); people outside
  their scope are then reported as `unknown_employee`.

## 3. Read a person's training status: `GET /api/v1/integrations/users/{email}/training-status`

Scope `training-status:read`. Unknown email (or a person deleted from SkillForge): `404`.

```bash
curl -s https://skillforge.example.test/api/v1/integrations/users/omar%40skillforge.test/training-status \
  -H "Authorization: Bearer $SKILLFORGE_KEY"
```

```json
{
  "employee": { "email": "omar@skillforge.test", "fullName": "OMAR FARUK", "status": "ACTIVE", "resourceModel": "BENCH" },
  "date": "2026-12-18",
  "activeAssignments": [
    {
      "id": "0193e1a2-7c4f-7d10-9a51-6f3b2c1d0e9f",
      "bundle": { "id": "0193e1a2-7c4f-7d10-9a51-000000000001", "title": "ENG-ONBOARD-01 · Engineering Onboarding" },
      "reason": "BENCH",
      "startDate": "2026-12-14",
      "dueDate": "2026-12-18",
      "status": "ACTIVE",
      "progressPct": 60,
      "courses": [
        { "id": "0193e1a2-7c4f-7d10-9a51-000000000011", "title": "Git Fundamentals", "status": "IN_PROGRESS", "progressPct": 60 }
      ]
    }
  ],
  "scheduledToday": { "hours": 4, "blocks": [ { "course": "Git Fundamentals", "hours": 4, "type": "LEARNING", "status": "PLANNED" } ] },
  "certificates": [
    {
      "number": "6f1c2d3e-4b5a-4c6d-8e7f-1a2b3c4d5e6f",
      "course": { "id": "0193e1a2-7c4f-7d10-9a51-000000000021", "title": "Security Awareness" },
      "issuedAt": "2026-12-04T10:05:00.000Z",
      "expiresAt": "2027-12-04T10:05:00.000Z",
      "status": "VALID",
      "verificationUrl": "https://skillforge.example.test/verify/6f1c2d3e-4b5a-4c6d-8e7f-1a2b3c4d5e6f"
    }
  ],
  "flaggedExams": []
}
```

- `activeAssignments`: assignments not yet completed or cancelled. `status` is `OVERDUE` when the due date has passed
  with courses still unfinished. `progressPct` is the average of the courses.
- `scheduledToday`: training hours planned for today (UTC date in `date`).
- `certificates`: all of the person's certificates, newest first, with `VALID`, `EXPIRED` or `REVOKED`.
- `flaggedExams` is **always empty for now**: the exam integrity engine (master spec section 6) is built later.
- Reading the status is not written to the audit log (it changes nothing); the key's last-used time is updated.

## 4. Webhooks

A Super Admin adds endpoints on **Integrations & Retention → Webhooks**: a name, an `https://` address and the
events to send. Each endpoint gets its own **signing secret** (`whsec_...`), shown once. **New secret** replaces it;
the old one stops working at once.

| Event | When |
|---|---|
| `assignment.created` | Training (a bundle) was assigned to someone |
| `assignment.completed` | Every course of an assignment was passed |
| `attempt.submitted` | A learner handed in a test, exam, written work or SCORM attempt (also when time ran out) |
| `attempt.flagged` | An attempt was held for review, or voided, by the automatic checks |
| `certificate.issued` | A certificate was issued |
| `user.offboarded` | A person was deactivated in SkillForge (by hand or by the directory sync) |
| `webhook.test` | Only from the **Send test event** button |

**Request.** `POST` to your address with `Content-Type: application/json` and these headers:

| Header | Value |
|---|---|
| `X-SkillForge-Event` | the event, e.g. `assignment.created` |
| `X-SkillForge-Delivery` | the delivery number; the same on every retry of one delivery |
| `X-SkillForge-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + raw body)>` |
| `User-Agent` | `SkillForge-Webhooks/1` |

Body (the same bytes on every retry):
```json
{
  "id": "evt_48213",
  "type": "assignment.created",
  "createdAt": "2026-12-18T09:15:02.311Z",
  "data": {
    "assignment": {
      "id": "0193e1a2-7c4f-7d10-9a51-6f3b2c1d0e9f",
      "status": "ACTIVE",
      "reason": "BENCH",
      "startDate": "2026-12-21",
      "dueDate": "2027-01-29",
      "bundle": { "id": "0193e1a2-7c4f-7d10-9a51-000000000002", "title": "AI-TOOL-USAGE · AI Tools at Work" },
      "employee": { "id": "0193e1a2-7c4f-7d10-9a51-000000000031", "email": "kiran@skillforge.test", "fullName": "KIRAN JOSHI" },
      "courses": [ { "id": "0193e1a2-7c4f-7d10-9a51-000000000041", "title": "Responsible AI Tool Usage", "status": "NOT_STARTED", "progressPct": 0 } ]
    }
  }
}
```
`assignment.completed` has the same `data.assignment`. `certificate.issued` has `data.certificate` with `number`,
`course`, `employee`, `issuedAt`, `expiresAt`, `status` and `verificationUrl`.

`attempt.submitted` and `attempt.flagged` have `data.attempt`:
```json
{
  "attempt": {
    "id": "0193e1a2-7c4f-7d10-9a51-000000000051",
    "number": 1,
    "result": "PENDING",
    "submittedAt": "2026-12-18T10:02:44.120Z",
    "course": { "id": "0193e1a2-7c4f-7d10-9a51-000000000041", "title": "Responsible AI Tool Usage" },
    "employee": { "id": "0193e1a2-7c4f-7d10-9a51-000000000031", "email": "kiran@skillforge.test", "fullName": "KIRAN JOSHI" }
  }
}
```
- `attempt.submitted` has `result`: `PASSED`, `FAILED`, or `PENDING` when a person still has to grade or review it.
- `attempt.flagged` has `status` instead: `NEEDS_REVIEW` (on hold) or `VOIDED`. **It is not a verdict**: a reviewer
  still decides, and often clears the attempt. No event is sent for that decision, so do not store the flag as a
  fact about the person; `certificate.issued` and `assignment.completed` tell you about a pass.
- Scores, answers and the reasons for a flag are never sent. Subscribe an endpoint to `attempt.flagged` only when the
  receiving system needs it.

`user.offboarded` has `data.employee` with `id`, `email` and `fullName`. Each training that was still open also ends,
without its own event. A suspended person is not offboarded and sends nothing.

**Verify the signature** (Node.js). Use the raw body exactly as received, before any JSON parsing:
```js
const crypto = require('node:crypto');

function verifySkillForge(rawBody, header, secret, toleranceSeconds = 300) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || !parts.v1 || Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const given = Buffer.from(parts.v1, 'hex');
  return given.length === 32 && crypto.timingSafeEqual(given, Buffer.from(expected, 'hex'));
}

// Express: keep the raw body for this route.
app.post('/hooks/skillforge', express.raw({ type: 'application/json' }), (req, res) => {
  const ok = verifySkillForge(req.body.toString('utf8'), req.get('X-SkillForge-Signature') ?? '', process.env.SKILLFORGE_WEBHOOK_SECRET);
  if (!ok) return res.status(401).end();
  const event = JSON.parse(req.body.toString('utf8'));
  // Use event.id to ignore a message you already handled (deliveries are at least once).
  res.status(204).end();
});
```
The timestamp check (5 minutes here) stops an old message being replayed; keep the receiver's clock right.

**Answer quickly.** Any `2xx` within **10 seconds** counts as delivered. Anything else (another status, a redirect,
no answer in 10 seconds, a connection error) is a failure. Redirects are not followed. For a receiver on a public
address SkillForge keeps the first 500 characters of your answer, for troubleshooting; for one on a private address
(allowed by the server administrator) it keeps only the status code.

**Retries.** A failed delivery is tried again after 1 minute, 5 minutes, 30 minutes, 2 hours and 6 hours (6 tries,
about 9 hours in all), then marked **Failed**. Messages can arrive more than once (for example after a SkillForge
restart) and not always in order; use `id` to skip duplicates and `createdAt` to order them.

**Turned off after failures.** After **50 failed tries in a row** SkillForge turns the endpoint off, writes
`webhook.auto_disabled` in the audit log and shows it on the page. Nothing is sent while it is off, and messages
from that time are not sent later. Fix the receiver, press **Send test event**, then **Turn on**.

**Deliveries.** **Deliveries** on each endpoint lists the last 50 with status, answer code, error and tries.

**Addresses that are refused** (when saving and again on every send):
- anything but `https://` (in development `http://localhost` is allowed);
- addresses with a user name or password in them;
- host names that point to private, loopback, link-local or cloud metadata addresses (for example `10.x`, `192.168.x`,
  `127.0.0.1`, `169.254.169.254`). A company-internal receiver can be allowed by the server administrator with the
  `WEBHOOK_ALLOW_PRIVATE_HOSTS` setting (runbook section 19): either a whole range, or your host name together with
  the range it may point into (a host name on its own only covers the usual company network ranges, never loopback).
  Give the administrator both your host name and its address range. Link-local, metadata and reserved addresses are
  never allowed, also behind NAT64 (`64:ff9b::/96`).

## 5. The full API description

Every route of SkillForge, with its request schema, the permission or API key scope it needs and its answer, is in an
OpenAPI 3.1 document:
- in the repository: [`docs/openapi.yaml`](openapi.yaml);
- on a running server: `GET /api/v1/openapi.json`, for a signed-in Super Admin or L&D Admin. Sign in to SkillForge,
  then fetch it with the access token, or ask one of them for the file. There is no public page and no Swagger UI,
  and an API key cannot fetch it.

Operations marked `x-access: api-key` are the ones an API key can call; `x-api-key-scope` names the scope. The
integration routes above are the only ones. Load the document into any OpenAPI tool (for example a code generator or
an API client) to get typed requests. Response types are named after the TypeScript types in `packages/shared/src`.

## 6. Limits at a glance

| What | Limit |
|---|---|
| Requests per API key | 120 a minute |
| Requests with a wrong key, per client address | 30 a minute |
| Records per resource-sync call | 500; 100 allocations per record |
| Webhook answer time | 10 seconds |
| Webhook answer kept | first 500 characters (public receivers only; private ones: status code only) |
| Webhook tries | 6 (retries after 1m, 5m, 30m, 2h, 6h) |
| Endpoint turned off after | 50 failed tries in a row |
| Test events | 10 a minute per Super Admin address |
