# Permission matrix

Who may do what in SkillForge. The tables under "Generated from the code" come straight from the code:
the role defaults in `packages/shared/src/permissions.ts`, the menu in `apps/web/src/app/navItems.ts` and the
access rule on every API route. Run `pnpm openapi` after changing any of them; a test fails while this file is
out of date.

## The five roles in plain words

- **Super Admin**: everything. The only role that manages API keys, webhooks and email settings, and the only
  role that can purge old data.
- **L&D Admin** (learning and development): builds and publishes courses, bundles and questions in Content
  Studio, assigns training to anyone, manages people and public holidays, reads every report and the audit log,
  and revokes certificates. Decides on flagged exam attempts when a manager has not acted for 3 working days
  or the person has no manager, changes any review decision, and edits the exam integrity policy. Cannot purge
  data or manage integrations.
- **Manager**: sees the Weekly Matrix for their team, assigns bundles to their team, looks at each person's
  attempts and learning records, changes a person's attempt limit, reads reports and downloads them, and sees
  the team's certificates, and decides on their team's flagged exam attempts. Managers also take their own
  training in My Learning.
- **Employee**: takes their own assigned training in My Learning and downloads their own certificates.
- **Auditor**: reads everything (Weekly Matrix, people, bundles, reports, the audit log, the certificate
  register, decided exam reviews) and changes nothing.

Everyone who is signed in can also read the public holiday calendar, change their own password and choose
whether they get training emails.

## Scope: whose records a role can see

A permission says *what* someone may do. The scope says *for whom*.

- **Company-wide roles**: Super Admin, L&D Admin and Auditor granted for the whole company see everyone in the
  company.
- **Managers see their direct reports and themselves.** People who report to one of their reports are not
  included. The team is the people whose manager is set to this manager on the People screen.
- **A role granted for one department** covers that department and every department under it.
- **Everyone sees themselves.**

Outside their scope, a person does not exist for the user: reading or changing their record answers
"not found" (HTTP 404), so a manager cannot even learn whether someone outside the team is in SkillForge.
Assigning a bundle to someone outside the team is refused with "You can only act on members of your own team"
(HTTP 403). Lists and reports simply leave people outside the scope out.

Some routes add a second check: the audit log report, the People screen's changes, the people import and the
Google Directory sync need a company-wide role, not just the permission.

## Who can give which role (ADR-030)

Roles are given on the People screen (or with the `role` column of the people import). Holders of
`role:manage` (Super Admins) give and take away any role. People with `user:manage` but not `role:manage`
(L&D Admins) give and take away only Manager, and cannot change a person who holds a role they cannot give
(a Super Admin, another L&D Admin, an Auditor). Employee is everyone's baseline and is never taken away.
Nobody changes their own roles or deactivates themselves, and the last active Super Admin cannot lose that
role or be deactivated. Super Admin, L&D Admin, Auditor and Manager are given for the whole company (a
Manager still sees only their direct reports); Employee is given for the person themselves.

## Roles are stored per company

When a company is created, each role gets the default permissions below. They are stored with the company, so
a later release that adds a permission adds it to the stored roles with a database migration. There is no
screen to change what a role allows; `role:manage` is about who holds which role.

API keys are not people and have no role. A key carries scopes (`resource-sync:write`, `training-status:read`)
and works only on the integration routes. See the [integration API guide](integration-api-guide.md).

## Generated from the code

<!-- generated:start (pnpm openapi) -->
<!-- Do not edit between these markers: run `pnpm openapi` after changing roles, permissions or routes. -->

### Roles and permissions

| Permission | What it allows | Super Admin | L&D Admin | Manager | Employee | Auditor |
|---|---|:-:|:-:|:-:|:-:|:-:|
| `user:read` | See people and their working hours | yes | yes | yes |  | yes |
| `user:manage` | Use the People screen: add, change, deactivate and reactivate people, give the Manager role, import people from a CSV file or the Google directory, set working hours and temporary passwords, read the API description | yes | yes |  |  |  |
| `department:read` | See departments | yes | yes | yes |  | yes |
| `role:manage` | Give and take away any role on the People screen and in the people CSV import, including Super Admin, L&D Admin and Auditor (without it, user:manage allows only Manager) | yes |  |  |  |  |
| `audit:read` | Read the audit log | yes | yes |  |  | yes |
| `matrix:read` | See the Weekly Matrix | yes | yes | yes |  | yes |
| `allocation:manage` | Change project allocations (reserved; allocations come from the resource system) | yes | yes | yes |  |  |
| `bundle:read` | See bundles | yes | yes | yes |  | yes |
| `bundle:manage` | Create, change, delete and restore bundles | yes | yes |  |  |  |
| `course:read` | See published courses (reserved) | yes | yes | yes | yes | yes |
| `course:publish` | Publish a course draft as a new version | yes | yes |  |  |  |
| `assignment:create` | Assign bundles to people, and cancel, change, reassign or (L&D Admins with company-wide scope only) mark complete their assignments | yes | yes | yes |  |  |
| `assignment:read` | See the Assignments page, and a person’s attempts and learning record on a course | yes | yes | yes |  | yes |
| `learning:self` | Take one’s own assigned courses in My Learning | yes | yes | yes | yes |  |
| `report:read` | Open the Reports page and preview reports | yes | yes | yes |  | yes |
| `report:export` | Download reports and the Weekly Matrix as CSV or Excel | yes | yes | yes |  | yes |
| `certificate:read` | See and download one’s own certificates | yes | yes | yes | yes | yes |
| `certificate:register` | See the certificate register (everyone’s certificates in scope) | yes | yes | yes |  | yes |
| `certificate:revoke` | Revoke a certificate | yes | yes |  |  |  |
| `retention:purge` | Preview and run data purges | yes |  |  |  |  |
| `integration:manage` | Manage API keys, webhooks and email settings | yes |  |  |  |  |
| `integration:resource-sync` | Send project allocations and bench time | yes | yes |  |  |  |
| `holiday:manage` | Add and remove public holidays | yes | yes |  |  |  |
| `content:manage` | Use Content Studio: files, courses, drafts, the question bank | yes | yes |  |  |  |
| `attempt:limit` | Change one person’s attempt limit on a course | yes | yes | yes |  |  |
| `review:read` | See the review queue of flagged exam attempts (read only for Auditors) | yes | yes | yes |  | yes |
| `review:decide` | Decide on flagged exam attempts: managers for their own team; L&D after 3 working days or for people without a manager | yes | yes | yes |  |  |
| `review:override` | Change a decision on a flagged exam attempt (L&D), with a note | yes | yes |  |  |  |
| `integrity:configure` | Change the company’s exam integrity rules and the minimum time for a SCORM pass (Settings → Exam integrity) | yes | yes |  |  |  |

Roles that see the whole company when granted company-wide: Super Admin, L&D Admin, Auditor.

### Pages in the menu

| Page | Address | Permission |
|---|---|---|
| Weekly Matrix Grid | `/matrix` | `matrix:read` |
| My Learning | `/my-learning` | `learning:self` |
| Assignments & Bundles | `/assignments` | `assignment:read` |
| Review | `/reviews` | `review:read` |
| Content Studio | `/content` | `content:manage` |
| Reports & Exports | `/reports` | `report:read` |
| Certificates | `/certificates` | `certificate:register` |
| Public Holidays | `/holidays` | `holiday:manage` |
| People | `/people` | `user:manage` |
| Audit Log | `/audit` | `audit:read` |
| Integrations & Retention | `/integrations` | `integration:manage` |
| Company Settings | `/settings/exam-integrity` | `integrity:configure` |

### API routes by access rule

Every route of the API, grouped by what it needs. Paths start with `/api/v1` except `/health`. Details are in [openapi.yaml](openapi.yaml).

**Public (no sign-in)**

- `GET /api/v1/auth/config`
- `POST /api/v1/auth/dev-login`
- `GET /api/v1/auth/google`
- `GET /api/v1/auth/google/callback`
- `POST /api/v1/auth/logout`
- `POST /api/v1/auth/password-login`
- `POST /api/v1/auth/password/first`
- `POST /api/v1/auth/refresh`
- `GET /api/v1/public/certificates/{uuid}`
- `GET /api/v1/scorm/play/{token}/{path}`
- `GET /health`

**Any signed-in user**

- `POST /api/v1/assets/file-session`
- `GET /api/v1/assets/{id}/file`
- `GET /api/v1/auth/me`
- `POST /api/v1/auth/password`
- `GET /api/v1/holidays`
- `GET /api/v1/holidays/source`
- `GET /api/v1/my/notification-settings`
- `PUT /api/v1/my/notification-settings`
- `GET /api/v1/settings/company`

**`assignment:create`**

- `POST /api/v1/assignments`
- `POST /api/v1/assignments/preview`
- `POST /api/v1/assignments/{id}/cancel`
- `POST /api/v1/assignments/{id}/change`
- `POST /api/v1/assignments/{id}/complete`
- `POST /api/v1/assignments/{id}/reassign`

**`assignment:read`**

- `GET /api/v1/assignments`
- `GET /api/v1/assignments/filter-options`
- `GET /api/v1/enrollments/{id}/attempts`
- `GET /api/v1/enrollments/{id}/learning-record`

**`attempt:limit`**

- `PUT /api/v1/enrollments/{id}/attempt-limit`

**`audit:read`**

- `GET /api/v1/audit-logs`

**`bundle:manage`**

- `POST /api/v1/bundles`
- `GET /api/v1/bundles/deleted`
- `PUT /api/v1/bundles/{id}`
- `DELETE /api/v1/bundles/{id}`
- `POST /api/v1/bundles/{id}/restore`

**`bundle:read`**

- `GET /api/v1/bundles`
- `GET /api/v1/bundles/{id}`

**`certificate:read`**

- `GET /api/v1/certificates/{id}/pdf`
- `GET /api/v1/my/certificates`

**`certificate:register`**

- `GET /api/v1/certificates`

**`certificate:revoke`**

- `POST /api/v1/certificates/{id}/revoke`

**`content:manage`**

- `GET /api/v1/assets`
- `POST /api/v1/assets`
- `GET /api/v1/assets/storage`
- `GET /api/v1/assets/{id}`
- `DELETE /api/v1/assets/{id}`
- `GET /api/v1/courses`
- `POST /api/v1/courses`
- `GET /api/v1/courses/deleted`
- `GET /api/v1/courses/{id}`
- `PUT /api/v1/courses/{id}`
- `DELETE /api/v1/courses/{id}`
- `PUT /api/v1/courses/{id}/draft`
- `POST /api/v1/courses/{id}/draft/discard`
- `POST /api/v1/courses/{id}/restore`
- `POST /api/v1/courses/{id}/scorm-package`
- `POST /api/v1/courses/{id}/scorm-preview`
- `GET /api/v1/courses/{id}/versions`
- `GET /api/v1/courses/{id}/versions/{n}`
- `GET /api/v1/questions`
- `POST /api/v1/questions`
- `GET /api/v1/questions/{id}`
- `PUT /api/v1/questions/{id}`
- `DELETE /api/v1/questions/{id}`

**`course:publish`**

- `POST /api/v1/courses/{id}/publish`

**`department:read`**

- `GET /api/v1/departments`

**`holiday:manage`**

- `POST /api/v1/holidays`
- `DELETE /api/v1/holidays/{id}`

**`integration:manage`**

- `GET /api/v1/admin/api-keys`
- `POST /api/v1/admin/api-keys`
- `POST /api/v1/admin/api-keys/{id}/revoke`
- `GET /api/v1/admin/email`
- `POST /api/v1/admin/email/test`
- `GET /api/v1/admin/webhooks`
- `POST /api/v1/admin/webhooks`
- `PATCH /api/v1/admin/webhooks/{id}`
- `DELETE /api/v1/admin/webhooks/{id}`
- `GET /api/v1/admin/webhooks/{id}/deliveries`
- `POST /api/v1/admin/webhooks/{id}/rotate-secret`
- `POST /api/v1/admin/webhooks/{id}/test`
- `GET /api/v1/tracker-sync`
- `POST /api/v1/tracker-sync/adopt-holidays`
- `POST /api/v1/tracker-sync/apply-braked`
- `POST /api/v1/tracker-sync/backfill`
- `POST /api/v1/tracker-sync/confirm-link`
- `PUT /api/v1/tracker-sync/local-accounts`
- `POST /api/v1/tracker-sync/pause`
- `POST /api/v1/tracker-sync/resume`
- `POST /api/v1/tracker-sync/sync-now`

**`integrity:configure`**

- `PUT /api/v1/settings/company`
- `GET /api/v1/settings/integrity-policy`
- `PUT /api/v1/settings/integrity-policy`
- `POST /api/v1/settings/integrity-policy/reset`
- `GET /api/v1/settings/scorm`
- `PUT /api/v1/settings/scorm`

**`learning:self`**

- `GET /api/v1/me/assignments`
- `GET /api/v1/my/attempts/{id}`
- `PUT /api/v1/my/attempts/{id}/answers/{questionKey}`
- `POST /api/v1/my/attempts/{id}/events`
- `GET /api/v1/my/attempts/{id}/files`
- `POST /api/v1/my/attempts/{id}/files`
- `GET /api/v1/my/attempts/{id}/files/{fileId}`
- `DELETE /api/v1/my/attempts/{id}/files/{fileId}`
- `POST /api/v1/my/attempts/{id}/heartbeat`
- `GET /api/v1/my/attempts/{id}/pdf`
- `POST /api/v1/my/attempts/{id}/submit`
- `POST /api/v1/my/attempts/{id}/take-over`
- `GET /api/v1/my/enrollments/{id}`
- `POST /api/v1/my/enrollments/{id}/attempts`
- `POST /api/v1/my/enrollments/{id}/flashcards/answers`
- `POST /api/v1/my/enrollments/{id}/flashcards/session`
- `POST /api/v1/my/enrollments/{id}/progress`
- `POST /api/v1/my/enrollments/{id}/scorm/launch`
- `GET /api/v1/my/enrollments/{id}/steps/{key}`
- `POST /api/v1/my/enrollments/{id}/steps/{key}/checkpoint`
- `POST /api/v1/my/enrollments/{id}/steps/{key}/done`
- `POST /api/v1/my/enrollments/{id}/steps/{key}/reflection`
- `POST /api/v1/my/scorm-attempts/{id}/commit`
- `GET /api/v1/my/transcript/pdf`

**`matrix:read`**

- `GET /api/v1/matrix/filter-options`
- `GET /api/v1/matrix/monthly`
- `GET /api/v1/matrix/people/{userId}/overview`
- `GET /api/v1/matrix/weekly`

**`report:export`**

- `GET /api/v1/people/{id}/transcript/pdf`
- `GET /api/v1/reports/{report}/export`

**`report:read`**

- `GET /api/v1/reports/{report}`

**`retention:purge`**

- `GET /api/v1/retention`
- `GET /api/v1/retention/jobs/{id}/archive`
- `GET /api/v1/retention/jobs/{id}/receipt`
- `POST /api/v1/retention/preview`
- `POST /api/v1/retention/purge`

**`review:decide`**

- `POST /api/v1/reviews/{attemptId}/decision`
- `POST /api/v1/reviews/{attemptId}/grade`
- `POST /api/v1/reviews/{attemptId}/return`

**`review:read`**

- `GET /api/v1/reviews`
- `GET /api/v1/reviews/summary`
- `GET /api/v1/reviews/{attemptId}`
- `GET /api/v1/reviews/{attemptId}/files/{fileId}`
- `GET /api/v1/reviews/{attemptId}/pdf`

**`user:manage`**

- `GET /api/v1/directory-sync`
- `POST /api/v1/directory-sync/apply`
- `PUT /api/v1/directory-sync/org-units`
- `POST /api/v1/directory-sync/preview`
- `GET /api/v1/openapi.json`
- `GET /api/v1/people`
- `POST /api/v1/people`
- `GET /api/v1/people/{id}`
- `PATCH /api/v1/people/{id}`
- `POST /api/v1/people/{id}/offboard`
- `POST /api/v1/people/{id}/reactivate`
- `PUT /api/v1/people/{id}/roles`
- `POST /api/v1/users/import/apply`
- `POST /api/v1/users/import/preview`
- `POST /api/v1/users/{id}/temporary-password`
- `POST /api/v1/users/{id}/unlock`
- `PUT /api/v1/users/{id}/work-pattern`

**`user:read`**

- `GET /api/v1/users`
- `GET /api/v1/users/{id}/work-patterns`

**API key scope `resource-sync:write` (or a signed-in user with `integration:resource-sync`)**

- `POST /api/v1/integrations/resource-sync`

**API key scope `training-status:read`**

- `GET /api/v1/integrations/users/{email}/training-status`

<!-- generated:end -->
