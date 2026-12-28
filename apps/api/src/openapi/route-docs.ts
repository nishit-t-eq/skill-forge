/**
 * The hand-written part of the OpenAPI document: a summary for every route and the few facts the
 * code cannot show (file downloads, multipart uploads, untyped responses).
 *
 * Method, path, access rule, path parameters and the zod schemas a controller parses are read from
 * the code (`routes.ts`, `source-scan.ts`). The tests fail when a route is missing here or an entry
 * here no longer matches a route, so this list cannot drift from the controllers.
 */

/** A response the code does not type: a file, a redirect, or a JSON shape written inline. */
export interface RawResponse {
  status?: number;
  /** Omit for a response without a body. */
  contentType?: string;
  description: string;
}

export interface RouteDoc {
  summary: string;
  description?: string;
  /** `multipart`: one file in the form field `file`, plus the fields listed. */
  multipart?: { fields: Record<string, string> };
  /** Name of a zod schema exported by @skillforge/shared, when the controller passes the body to a service unparsed. */
  body?: string;
  /** Name of an exported zod schema for the query string, when the controller does not parse it. */
  query?: string;
  /** Response type name from @skillforge/shared (`Type` or `Type[]`), or a raw response. Overrides the code's return type. */
  response?: string | RawResponse;
}

/** One tag per API module folder. */
export const TAGS: Record<string, { name: string; description: string }> = {
  health: { name: 'Health', description: 'Server health for load balancers and monitoring.' },
  iam: {
    name: 'Sign-in and passwords',
    description: 'Google, password and development sign-in, sessions, temporary passwords.',
  },
  org: {
    name: 'People and departments',
    description: 'People, departments and the people import from a CSV file.',
  },
  calendar: {
    name: 'Calendar and working hours',
    description: 'Public holidays and each person’s working hours.',
  },
  matrix: {
    name: 'Weekly Matrix',
    description: 'The week grid of project, bench and training hours.',
  },
  delivery: {
    name: 'Assignments',
    description: 'Assigning bundles, the Assignments page (list, cancel, change, reassign, mark complete) and the learner’s list of assignments.',
  },
  content: {
    name: 'Content Studio',
    description: 'Files, courses, versions, bundles and the question bank.',
  },
  learning: {
    name: 'Learning',
    description:
      'My Learning (the learner’s own courses) and the manager’s view of one enrollment.',
  },
  certificates: {
    name: 'Certificates',
    description: 'Certificates, PDF downloads, revoking and the public check.',
  },
  reports: {
    name: 'Reports and exports',
    description: 'Report previews and CSV, Excel or PDF downloads.',
  },
  notifications: {
    name: 'Email',
    description: 'Email status, test email and each person’s email choices.',
  },
  retention: {
    name: 'Data retention',
    description: 'Previewing and purging old records, receipts and archives.',
  },
  integrations: {
    name: 'Integrations',
    description:
      'API keys, webhooks, allocation sync and training status for other company systems.',
  },
  integrity: {
    name: 'Exam integrity settings',
    description: 'The company’s versioned exam integrity rules (Settings → Exam integrity).',
  },
  review: {
    name: 'Review queue',
    description: 'Flagged and voided proctored exam attempts, and written work to grade: the queue, the evidence, decisions and grades.',
  },
  homework: {
    name: 'Homework hand-in',
    description: 'Files handed in with a Homework attempt: add, remove and download, before handing in.',
  },
  directory: {
    name: 'Google Directory sync',
    description: 'Optional, off by default: previewing and applying people from the Google directory.',
  },
  scorm: {
    name: 'SCORM',
    description:
      'SCORM package upload and preview, the learner player, and the package files the player frame loads (ADR-026).',
  },
  audit: { name: 'Audit log', description: 'The audit log.' },
  openapi: { name: 'API description', description: 'This document.' },
};

const SESSION: RawResponse = {
  contentType: 'application/json',
  description:
    'Signed in: `{ accessToken, user: SessionUser }`. Also sets the refresh cookie (`sf_rt`, path `/api/v1/auth`).',
};

export const ROUTE_DOCS: Record<string, RouteDoc> = {
  // ---- Health ----
  'GET /health': {
    summary: 'Check the server',
    description:
      'Answers 200 with `status: ok` when MySQL, Redis and the files folder work, otherwise 503 with `status: degraded`. `details` never fails the check: `filesDiskSpace` is `ok`, `low` or `unknown`; `virusScanner` is `up`, `down` or `off` (no `CLAMAV_HOST`).',
    response: {
      contentType: 'application/json',
      description:
        '`{ status, checks: { mysql, redis, files }, details: { filesDiskSpace, virusScanner }, time }`',
    },
  },

  // ---- Sign-in ----
  'GET /api/v1/auth/config': {
    summary: 'Which sign-in methods are on',
    response: {
      contentType: 'application/json',
      description: '`{ devLoginEnabled, googleEnabled, passwordLoginEnabled }`',
    },
  },
  'GET /api/v1/auth/google': {
    summary: 'Start Google sign-in',
    response: { status: 302, description: 'Redirect to Google.' },
  },
  'GET /api/v1/auth/google/callback': {
    summary: 'Finish Google sign-in',
    description:
      'Google sends the browser here. The browser is sent back to the web app’s `/auth/callback`, with `?error=` when sign-in failed.',
    response: { status: 302, description: 'Redirect to the web app.' },
  },
  'POST /api/v1/auth/password-login': {
    summary: 'Sign in with email and password',
    description:
      'With a temporary password the answer is `{ passwordChangeRequired: true, changeToken, email }` instead of a session. While tracker sign-in is on (ADR-034) the password is checked by the resource tracker, except for local accounts: 503 `TRACKER_UNAVAILABLE` when the tracker cannot be reached (or its settings are incomplete), 429 `TOO_MANY_ATTEMPTS` when the tracker limits this address, 401 `TRACKER_PERSON_CHANGED` when the email now belongs to another tracker person (a Super Admin confirms on the Integrations page).',
    response: SESSION,
  },
  'POST /api/v1/auth/password/first': {
    summary: 'Replace a temporary password and sign in',
    response: SESSION,
  },
  'POST /api/v1/auth/password': {
    summary: 'Change my password',
    description: 'Ends my other sessions.',
    response: SESSION,
  },
  'POST /api/v1/auth/dev-login': {
    summary: 'Development sign-in (development and test only)',
    response: SESSION,
  },
  'POST /api/v1/auth/refresh': {
    summary: 'Get a new access token',
    description:
      'Uses the refresh cookie. Answers 409 when another browser tab is refreshing at the same moment.',
    response: SESSION,
  },
  'POST /api/v1/auth/logout': {
    summary: 'Sign out',
    response: { status: 204, description: 'Signed out; the cookies are cleared.' },
  },
  'GET /api/v1/auth/me': { summary: 'Who I am: roles, permissions and team' },
  'POST /api/v1/users/{id}/temporary-password': {
    summary: 'Set a temporary password for a person',
    description:
      'While tracker sign-in is on, only for Super Admins and local accounts: 422 `TRACKER_PASSWORD` for anyone else (make them local on the Integrations page, with a temporary password in the same step).',
  },
  'POST /api/v1/users/{id}/unlock': { summary: 'Unlock a person locked out after wrong passwords' },

  // ---- People and departments ----
  'GET /api/v1/users': {
    summary: 'List people',
    description: 'Managers see their own team only.',
    response: 'UserListItem[]',
  },
  'GET /api/v1/people': {
    summary: 'People screen: list people with filters, one page at a time',
    description: 'Search name, email or employee code; filter by department, manager, role and status (ACTIVE by default). Within the viewer’s scope.',
  },
  'GET /api/v1/people/{id}': { summary: 'One person: details, roles, direct reports and what the viewer may change' },
  'POST /api/v1/people': {
    summary: 'Add a person with a temporary password',
    description:
      'Employee is always granted. Super Admins may add any role; L&D Admins only Manager. The temporary password is in the answer only once; it is null when the person will sign in with the resource tracker password (ADR-034). Answers 409 `EMAIL_TAKEN` when the email is in use.',
  },
  'PATCH /api/v1/people/{id}': {
    summary: 'Change a person’s name, email, job title, department or manager',
    description: 'Only the fields sent change. Answers 422 `MANAGER_LOOP` when the new manager reports to this person.',
  },
  'PUT /api/v1/people/{id}/roles': {
    summary: 'Set a person’s roles',
    description:
      'The complete set; Employee is always kept. Nobody changes their own roles; L&D Admins change only Manager. Answers 409 `LAST_SUPER_ADMIN` for the last active Super Admin.',
  },
  'POST /api/v1/people/{id}/offboard': {
    summary: 'Deactivate a leaver',
    description:
      'Status OFFBOARDED, signed out everywhere, open assignments cancelled ("Person left"), direct reports moved to the leaver’s manager. Certificates, results and audit history are kept.',
  },
  'POST /api/v1/people/{id}/reactivate': {
    summary: 'Reactivate a person with a temporary password',
    description: 'Cancelled assignments stay cancelled. The temporary password is in the answer only once.',
  },
  'GET /api/v1/departments': {
    summary: 'List departments',
    response: {
      contentType: 'application/json',
      description: 'Array of `{ id, name, parentId }`.',
    },
  },
  'POST /api/v1/users/import/preview': {
    summary: 'Check a people CSV file without saving',
    multipart: {
      fields: { createMissing: '"true" to create missing departments and tech stacks' },
    },
  },
  'POST /api/v1/users/import/apply': {
    summary: 'Save a checked people CSV file',
    multipart: {
      fields: {
        createMissing: '"true" to create missing departments and tech stacks',
        previewToken: 'from the preview answer',
      },
    },
  },

  // ---- Google Directory sync (optional, off by default) ----
  'GET /api/v1/directory-sync': { summary: 'Directory sync on or off, recent runs and the preview waiting to be applied' },
  'POST /api/v1/directory-sync/preview': {
    summary: 'Sync now: read the Google directory and preview the changes',
    description: 'Nothing about people changes. Answers 409 `DIRECTORY_SYNC_OFF` while the sync is off or not set up.',
  },
  'POST /api/v1/directory-sync/apply': {
    summary: 'Apply a directory sync preview',
    description: 'Answers 409 `DIRECTORY_SYNC_CHANGED` when anything changed since the preview, or the preview is more than a day old.',
  },
  'PUT /api/v1/directory-sync/org-units': { summary: 'Link a Google org unit to a department', response: 'DirectoryDepartment[]' },

  // ---- Resource tracker sync (ADR-033, ADR-034) ----
  'GET /api/v1/tracker-sync': { summary: 'Resource tracker sync: settings, state, recent runs, problems, holiday comparison and local accounts', response: 'TrackerSyncOverview' },
  'POST /api/v1/tracker-sync/sync-now': {
    summary: 'Sync now: start a run of the full window in the background',
    description: 'Answers 202 with the run id at once; the status page shows the run until it ends. 409 `SYNC_RUNNING` while another run holds the lock, 409 `TRACKER_SYNC_OFF` while the sync is off or not set up.',
  },
  'POST /api/v1/tracker-sync/pause': { summary: 'Pause the scheduled tracker sync runs' },
  'POST /api/v1/tracker-sync/resume': { summary: 'Resume the tracker sync; also clears a refused key and a rate-limit wait' },
  'POST /api/v1/tracker-sync/adopt-holidays': { summary: "Take the tracker's holiday list from the next run on (until then holidays are only compared)" },
  'POST /api/v1/tracker-sync/backfill': {
    summary: 'Start the one-off backfill from TRACKER_BACKFILL_FROM to the start of the regular window',
    description: 'Four weeks a minute in the worker. Weeks synced before are left alone unless `overwrite` is true.',
  },
  'POST /api/v1/tracker-sync/apply-braked': {
    summary: 'Reviewed: let the next Sync now apply the held-back change once',
    description: 'Only for the run held back last and the same kind of brake, and only for 30 minutes. 409 `NOTHING_HELD_BACK` when the last run was not held back.',
  },
  'PUT /api/v1/tracker-sync/local-accounts': {
    summary: 'Mark or unmark a person as a local account (signs in with the SkillForge password)',
    description:
      'Super Admin only; ends the person\'s sessions. With `issueTemporaryPassword` a temporary password is given in the same step and returned once. 422 `NO_LOCAL_PASSWORD` (no SkillForge password and none asked for), `NOT_IN_TRACKER` (no active tracker account with this email seen by the last sync) or `LAST_LOCAL_SUPER_ADMIN`.',
    response: 'TrackerLocalAccountResult',
  },
  'POST /api/v1/tracker-sync/confirm-link': {
    summary: 'Confirm that an account now belongs to a different tracker person',
    description: 'After checking the tracker (for example, an email given to someone new). 409 `LINK_CHANGED` when the pending tracker person is no longer the one sent.',
    response: { status: 204, description: 'Confirmed; they can sign in with the tracker password again.' },
  },

  // ---- Calendar ----
  'GET /api/v1/holidays': { summary: 'List public holidays for a year' },
  'GET /api/v1/holidays/source': { summary: 'Whether holidays come from the resource tracker (the holiday screen is then read-only)', response: 'HolidaySourceResponse' },
  'POST /api/v1/holidays': {
    summary: 'Add a public holiday',
    response: {
      status: 201,
      contentType: 'application/json',
      description:
        '`PublicHoliday` plus `affectedTrainingBlocks`, the number of training blocks on that day.',
    },
  },
  'DELETE /api/v1/holidays/{id}': { summary: 'Remove a public holiday' },
  'GET /api/v1/users/{id}/work-patterns': {
    summary: 'A person’s working hours, past and future',
    response: 'WorkPatternsResponse',
  },
  'PUT /api/v1/users/{id}/work-pattern': {
    summary: 'Set a person’s working hours from a date',
    response: 'WorkPatternsResponse',
  },

  // ---- Weekly Matrix ----
  'GET /api/v1/matrix/weekly': {
    summary: 'The Weekly Matrix for one week',
    description:
      'Managers see their own team only. `status=FLAGGED` (people with an open item in the review queue) needs `review:decide`, else 403. `workMissing` on a row means the resource tracker sync has not loaded that person’s week.',
    response: 'WeeklyMatrixResponse',
  },
  'GET /api/v1/matrix/monthly': {
    summary: 'The matrix for one month, by week',
    description:
      'The same people, filters and hours as the week view, per working week. A week across two months is whole in both. `month` is `YYYY-MM`, default the current month.',
  },
  'GET /api/v1/matrix/filter-options': {
    summary: 'Courses and bundles for the matrix filter',
    description: 'Only those assigned to people the viewer sees on the matrix in the week (`weekStart`, default the current week) or `month` given.',
  },
  'GET /api/v1/matrix/people/{userId}/overview': {
    summary: 'One person’s work and learning together',
    description: 'From this week on, 9 weeks by default (`weeks`, at most 13). Anyone the viewer does not see on the matrix is 404.',
  },

  // ---- Assignments ----
  'POST /api/v1/assignments/preview': { summary: 'Preview finish dates before assigning a bundle' },
  'POST /api/v1/assignments': {
    summary: 'Assign a bundle to people',
    response: 'CreateAssignmentResponse',
  },
  'GET /api/v1/me/assignments': { summary: 'My assignments' },
  'GET /api/v1/assignments': {
    summary: 'List assignments (Assignments page)',
    description:
      'Assignments of people in the viewer’s scope, with progress per row and what the viewer may do. Filters: `q` (name, email or employee code), `personId`, `bundleId`, `courseId`, `status` (`ACTIVE`, `COMPLETED`, `CANCELLED`, `EXPIRED` or `OVERDUE`), `dueFrom`, `dueTo`, `managerId`, `departmentId`. Paged in the database: `page` (from 1) and `pageSize` (1 to 100, default 25). Soonest due first.',
  },
  'GET /api/v1/assignments/filter-options': { summary: 'People, managers, departments, bundles and courses for the assignment filters' },
  'POST /api/v1/assignments/{id}/cancel': {
    summary: 'Cancel an assignment',
    description:
      'Reason required (3 to 500 characters). Planned blocks from today on are removed and courses not yet finished are closed. Only active assignments of people in scope, never one’s own: 404 outside scope, 403 own, 409 `ASSIGNMENT_CLOSED`.',
  },
  'POST /api/v1/assignments/{id}/change': {
    summary: 'Change the due date, the hours per day or the start of an assignment',
    description:
      'New hours or a new start re-plan the hours still to do into bench time with the assignment scheduler. 422 `NOT_ENOUGH_BENCH_TIME` (nothing changed), `ALREADY_STARTED` (the start cannot move), `DUE_DATE_IN_PAST`, `DUE_BEFORE_START`, `START_IN_PAST`, `HOURS_REQUIRED`.',
  },
  'POST /api/v1/assignments/{id}/reassign': {
    summary: 'Reassign to another person',
    description:
      'Creates a new assignment of the same bundle for another person in scope, planned afresh (start defaults to today, due date and hours to the old ones), and cancels the old one with the reason and a link to the new one. 422 `SAME_PERSON`, `NOT_ENOUGH_BENCH_TIME`, `ASSIGNEE_INACTIVE`, `DUE_BEFORE_START`.',
  },
  'POST /api/v1/assignments/{id}/complete': {
    summary: 'Mark an assignment complete by hand (L&D only)',
    description:
      'Note required (3 to 1000 characters). Every course not yet passed is set passed with source `MANUAL`; a certificate is issued only when the course issues one on completion. Super Admins and L&D Admins with company-wide scope only.',
  },

  // ---- Content Studio ----
  'GET /api/v1/assets': { summary: 'List files in the asset library' },
  'POST /api/v1/assets': {
    summary: 'Upload a file',
    description:
      'Refused when the company’s storage quota is reached or the server disk is low (see the operations runbook, section 13).',
    multipart: { fields: {} },
  },
  'GET /api/v1/assets/storage': { summary: 'Space used by the company’s files' },
  'POST /api/v1/assets/file-session': {
    summary: 'Get the file viewing cookie',
    description:
      'Sets `sf_fs` for an hour, so video, image and PDF viewers can load files without the Authorization header.',
  },
  'GET /api/v1/assets/{id}': { summary: 'One file’s details' },
  'DELETE /api/v1/assets/{id}': {
    summary: 'Delete a file',
    response: {
      status: 204,
      description: 'Deleted. The file stays on disk until the storage purge.',
    },
  },
  'GET /api/v1/assets/{id}/file': {
    summary: 'Download or stream a file',
    description: 'Supports byte ranges for video seeking. 409 `STEP_LOCKED` for a learner when the file belongs to a Guided Learning step whose turn has not come.',
    response: {
      contentType: 'application/octet-stream',
      description: 'The file, with the stored content type. 206 for a byte range.',
    },
  },
  'GET /api/v1/courses': { summary: 'List courses' },
  'POST /api/v1/courses': { summary: 'Create a course' },
  'GET /api/v1/courses/deleted': { summary: 'List deleted courses' },
  'GET /api/v1/courses/{id}': { summary: 'One course with its draft' },
  'PUT /api/v1/courses/{id}': {
    summary: 'Change a course’s title, description or certificate setting',
  },
  'DELETE /api/v1/courses/{id}': { summary: 'Delete a course' },
  'POST /api/v1/courses/{id}/restore': { summary: 'Restore a deleted course' },
  'PUT /api/v1/courses/{id}/draft': { summary: 'Save the course draft' },
  'POST /api/v1/courses/{id}/draft/discard': { summary: 'Throw away the draft' },
  'POST /api/v1/courses/{id}/publish': {
    summary: 'Publish the draft as a new version',
    description: 'Needs `content:manage` as well.',
  },
  'GET /api/v1/courses/{id}/versions': { summary: 'List a course’s published versions' },
  'GET /api/v1/courses/{id}/versions/{n}': { summary: 'One published version' },
  'GET /api/v1/bundles': { summary: 'List bundles' },
  'POST /api/v1/bundles': { summary: 'Create a bundle' },
  'GET /api/v1/bundles/deleted': { summary: 'List deleted bundles' },
  'GET /api/v1/bundles/{id}': { summary: 'One bundle with its courses' },
  'PUT /api/v1/bundles/{id}': { summary: 'Change a bundle' },
  'DELETE /api/v1/bundles/{id}': { summary: 'Delete a bundle' },
  'POST /api/v1/bundles/{id}/restore': { summary: 'Restore a deleted bundle' },
  'GET /api/v1/questions': { summary: 'Search the question bank' },
  'POST /api/v1/questions': { summary: 'Add a question' },
  'GET /api/v1/questions/{id}': { summary: 'One question' },
  'PUT /api/v1/questions/{id}': { summary: 'Change a question' },
  'DELETE /api/v1/questions/{id}': { summary: 'Delete a question' },

  // ---- Learning ----
  'GET /api/v1/my/enrollments/{id}': { summary: 'One of my courses' },
  'POST /api/v1/courses/{id}/scorm-package': {
    summary: 'Upload a SCORM package (.zip) to a SCORM course',
    description:
      'Checks the ZIP and its imsmanifest.xml, unpacks it, and puts it on the draft. A package that cannot be used answers 422 `SCORM_INVALID` with `details.problems`, a list of plain-English reasons. Counts toward the storage quota (operations runbook, section 23).',
    multipart: { fields: {} },
  },
  'POST /api/v1/courses/{id}/scorm-preview': {
    summary: 'Preview the draft SCORM package',
    description: 'Opens the package in browse mode. Nothing the package reports is saved.',
  },
  'POST /api/v1/my/enrollments/{id}/scorm/launch': {
    summary: 'Start, resume or review a SCORM course',
    description: 'Returns a signed link to the package, valid for 4 hours, for the sandboxed player frame.',
  },
  'POST /api/v1/my/scorm-attempts/{id}/commit': {
    summary: 'Save what a SCORM package reported',
    description:
      'Sent by the player page when the package commits, terminates or the page closes. A pass reported faster than the company minimum time (Settings, `GET /settings/scorm`), measured on the server, does not pass the course: the attempt waits in the review queue and the answer has `held: true`.',
  },
  'GET /api/v1/scorm/play/{token}/{path}': {
    summary: 'A file from a SCORM package',
    description:
      'The signed link from launch or preview is the key; no cookie or Authorization header is used. HTML pages get the SCORM runtime added. Sent with a sandbox Content-Security-Policy so package scripts cannot reach the app. Supports byte ranges.',
    response: {
      contentType: 'application/octet-stream',
      description: 'The file, with a content type from its extension. 404 when the link or path is not valid.',
    },
  },
  'POST /api/v1/my/enrollments/{id}/progress': { summary: 'Report viewing progress on a file' },
  'POST /api/v1/my/enrollments/{id}/attempts': {
    summary: 'Start a test attempt, or get the open one',
    body: 'startAttemptSchema',
    description:
      'Optional body `{ sessionId, mobile }`. A proctored exam needs `sessionId` (a UUID the exam tab keeps for its life) and a desktop or laptop: a phone or tablet (the `mobile` flag, the `Sec-CH-UA-Mobile` hint or the user agent) gets 422 `DESKTOP_REQUIRED`. Another tab holding the exam gets 409 `DUPLICATE_SESSION` (recorded on the attempt); without Redis the start answers 503 `EXAM_LOCK_UNAVAILABLE`.',
  },
  'GET /api/v1/my/attempts/{id}': { summary: 'One of my test attempts' },
  'GET /api/v1/my/attempts/{id}/pdf': {
    summary: 'Download a summary of my attempt as PDF',
    description:
      'Result, score, points and, for graded written work, the feedback. While the result is held it says so and gives no score. Never holds questions or answers. 409 `ATTEMPT_NOT_FINISHED` before it is handed in. Recorded in the audit log.',
    response: { contentType: 'application/pdf', description: 'The summary, as an attachment.' },
  },
  'PUT /api/v1/my/attempts/{id}/answers/{questionKey}': {
    summary: 'Save an answer',
    description: 'For a proctored attempt, send the tab’s session id in the `X-Exam-Session` header.',
    response: { contentType: 'application/json', description: '`{ savedAt }`' },
  },
  'POST /api/v1/my/attempts/{id}/submit': {
    summary: 'Submit a test attempt for marking',
    description:
      'For a proctored attempt, send the tab’s session id in the `X-Exam-Session` header. A proctored attempt ends PASSED or FAILED when clean, NEEDS_REVIEW (shown as Under review) or VOIDED; the learner sees the status only.',
  },
  'GET /api/v1/my/attempts/{id}/files': { summary: 'My hand-in files on a Homework attempt' },
  'POST /api/v1/my/attempts/{id}/files': {
    summary: 'Add a hand-in file to my open Homework attempt',
    multipart: { fields: {} },
    description:
      'Up to 5 files of 25 MB: PDF, Word, Excel, PowerPoint, PNG, JPEG, text, CSV or ZIP, checked by content. Counts toward the company storage quota. 409 `TOO_MANY_FILES` or `ATTEMPT_CLOSED`; 413 `FILE_TOO_LARGE`; 422 `UNSUPPORTED_FILE`; 409 `QUOTA_EXCEEDED`. When the optional virus scan is on (`CLAMAV_HOST`): 422 `FILE_UNSAFE` for an infected file, 503 `SCAN_UNAVAILABLE` when the scanner cannot be reached (the file is never stored unscanned).',
  },
  'DELETE /api/v1/my/attempts/{id}/files/{fileId}': { summary: 'Remove a hand-in file before handing in', response: { status: 204, description: 'Removed.' } },
  'GET /api/v1/my/attempts/{id}/files/{fileId}': {
    summary: 'Download one of my hand-in files',
    response: { contentType: 'application/octet-stream', description: 'The file, always as a download (never shown in the browser).' },
  },
  'POST /api/v1/my/attempts/{id}/heartbeat': {
    summary: 'Keep this tab’s hold on a proctored exam',
    description:
      'Every 15 seconds. The hold lasts 45 seconds. Another tab holding the exam gets 409 `DUPLICATE_SESSION` and the attempt records it (it can then take the exam over with `take-over`); a tab whose exam was moved to another browser gets 409 `EXAM_MOVED` and should stop; 409 `ATTEMPT_CLOSED` once the attempt has ended; 503 `EXAM_LOCK_UNAVAILABLE` when Redis is down (keep going and try again).',
  },
  'POST /api/v1/my/attempts/{id}/take-over': {
    summary: 'Continue a proctored exam in this tab (“Continue here”)',
    body: 'examTakeoverSchema',
    description:
      'Body `{ sessionId }`: this tab’s exam session. Moves the exam lock to this tab at once (compare and set), instead of waiting up to 45 seconds for the other browser’s hold to lapse. When another browser had the exam, the attempt records `EXAM_TAKEOVER` (a small, counted deduction that replaces this tab’s `DUPLICATE_SESSION`) and the move is audited; the other browser gets 409 `EXAM_MOVED` on its next heartbeat or save. `movedFromAnother` is false when the lock was free or already this tab’s. Own open attempt only: 404 otherwise; 409 `ATTEMPT_CLOSED`; 409 `TAKEOVER_CONFLICT` when another takeover won at the same moment; 409 `EXAM_MOVED` when this tab’s session was itself moved away (reload the page); 429 `RATE_LIMITED` after 5 takeovers in 10 minutes; 503 `EXAM_LOCK_UNAVAILABLE` without Redis.',
  },
  'POST /api/v1/my/attempts/{id}/events': {
    summary: 'Send recorded exam events',
    description:
      'Up to 50 events per batch, 30 batches a minute per attempt. Always 204: events for an attempt that is closed, not proctored or not yours are ignored.',
    response: { status: 204, description: 'Received.' },
  },
  'POST /api/v1/my/enrollments/{id}/flashcards/session': { summary: 'Start a flashcard session' },
  'POST /api/v1/my/enrollments/{id}/flashcards/answers': { summary: 'Answer a flashcard' },
  'GET /api/v1/my/enrollments/{id}/steps/{key}': { summary: 'One guided learning step' },
  'POST /api/v1/my/enrollments/{id}/steps/{key}/done': { summary: 'Mark a reading step done' },
  'POST /api/v1/my/enrollments/{id}/steps/{key}/checkpoint': { summary: 'Try a checkpoint' },
  'POST /api/v1/my/enrollments/{id}/steps/{key}/reflection': { summary: 'Save a reflection' },
  'GET /api/v1/enrollments/{id}/attempts': {
    summary: 'A person’s attempts on one course (manager view)',
  },
  'PUT /api/v1/enrollments/{id}/attempt-limit': { summary: 'Change one person’s attempt limit' },
  'GET /api/v1/enrollments/{id}/learning-record': {
    summary: 'A person’s flashcard or guided learning record (manager view)',
  },

  // ---- Certificates ----
  'GET /api/v1/certificates': {
    summary: 'The certificate register',
    description: 'Managers see their own team only.',
  },
  'GET /api/v1/my/certificates': { summary: 'My certificates' },
  'GET /api/v1/certificates/{id}/pdf': {
    summary: 'Download a certificate as PDF',
    response: {
      contentType: 'application/pdf',
      description: 'The certificate (A4, with a QR code).',
    },
  },
  'POST /api/v1/certificates/{id}/revoke': { summary: 'Revoke a certificate' },
  'GET /api/v1/public/certificates/{uuid}': {
    summary: 'Check a certificate (no sign-in)',
    description: 'Never shows the email, employee code or score.',
  },

  // ---- Reports ----
  'GET /api/v1/reports/{report}': {
    summary: 'Preview a report (first 50 rows)',
    description:
      '`report` is one of `employee-progress`, `bench-utilization`, `course-effectiveness`, `certificate-register`, `audit-log`, `integrity-review`, `activity`. The filters depend on the report: see the `ReportQuery…` schemas. Managers see their own team only.',
  },
  'GET /api/v1/reports/{report}/export': {
    summary: 'Download a report as CSV, Excel or PDF',
    description:
      '`report` is a report name, or `weekly-matrix` for the Weekly Matrix export. Add `format=csv`, `format=xlsx` or `format=pdf` to the report’s filters. At most 50,000 rows; a PDF at most 5,000 (422 `EXPORT_TOO_LARGE`).',
    response: {
      contentType: 'text/csv',
      description: 'The file: `text/csv`, the Excel content type or `application/pdf`, as an attachment.',
    },
  },

  'GET /api/v1/my/transcript/pdf': {
    summary: 'Download my training transcript as PDF',
    description: 'Courses, status, dates in the company time zone, best score, hours and certificate numbers. Recorded in the audit log.',
    response: { contentType: 'application/pdf', description: 'The transcript, as an attachment.' },
  },
  'GET /api/v1/people/{id}/transcript/pdf': {
    summary: 'Download a person’s training transcript as PDF',
    description: 'For people in your scope: managers their direct reports; L&D Admins, Super Admins and Auditors everyone. 404 for anyone else. Recorded in the audit log.',
    response: { contentType: 'application/pdf', description: 'The transcript, as an attachment.' },
  },

  // ---- Email ----
  'GET /api/v1/admin/email': { summary: 'Email status and the last 50 emails' },
  'POST /api/v1/admin/email/test': { summary: 'Send a test email to me' },
  'GET /api/v1/my/notification-settings': { summary: 'My email choices' },
  'PUT /api/v1/my/notification-settings': { summary: 'Change my email choices' },

  // ---- Data retention ----
  'GET /api/v1/retention': { summary: 'Record kinds, ages and past purges' },
  'POST /api/v1/retention/preview': { summary: 'Count the rows a purge would remove' },
  'POST /api/v1/retention/purge': { summary: 'Start a purge (typed phrase and password needed)' },
  'GET /api/v1/retention/jobs/{id}/receipt': {
    summary: 'Download a purge receipt',
    response: {
      contentType: 'application/json',
      description: 'The `PurgeReceipt`, as an attachment.',
    },
  },
  'GET /api/v1/retention/jobs/{id}/archive': {
    summary: 'Download a purge archive',
    response: {
      contentType: 'application/gzip',
      description: 'The compressed archive of the removed rows.',
    },
  },

  // ---- Integrations ----
  'POST /api/v1/integrations/resource-sync': {
    summary: 'Send project allocations and bench time',
    description:
      'Up to 500 person-weeks per call. Sending a week again replaces it. See the integration API guide.',
  },
  'GET /api/v1/integrations/users/{email}/training-status': {
    summary: 'A person’s training status',
  },
  'GET /api/v1/admin/api-keys': { summary: 'List API keys' },
  'POST /api/v1/admin/api-keys': {
    summary: 'Create an API key',
    description: 'The full key is in this answer only.',
  },
  'POST /api/v1/admin/api-keys/{id}/revoke': { summary: 'Revoke an API key' },
  'GET /api/v1/admin/webhooks': { summary: 'List webhook endpoints' },
  'POST /api/v1/admin/webhooks': {
    summary: 'Add a webhook endpoint',
    description: 'The signing secret is in this answer only.',
  },
  'PATCH /api/v1/admin/webhooks/{id}': {
    summary: 'Change a webhook endpoint, or turn it off or on',
  },
  'DELETE /api/v1/admin/webhooks/{id}': { summary: 'Delete a webhook endpoint' },
  'POST /api/v1/admin/webhooks/{id}/rotate-secret': {
    summary: 'Give a webhook endpoint a new secret',
  },
  'POST /api/v1/admin/webhooks/{id}/test': {
    summary: 'Send a test event',
    response: {
      contentType: 'application/json',
      description:
        'What happened: `{ ok, statusCode, error, responseExcerpt, durationMs, deliveryId }`. `responseExcerpt` (the first 500 characters of the answer) is kept for receivers on public addresses only; it is null for private and allow-listed ones.',
    },
  },
  'GET /api/v1/admin/webhooks/{id}/deliveries': {
    summary: 'The last 50 deliveries to an endpoint',
  },

  // ---- Exam integrity and the review queue ----
  'GET /api/v1/settings/integrity-policy': { summary: 'The exam integrity rules, with every version' },
  'PUT /api/v1/settings/integrity-policy': {
    summary: 'Save the exam integrity rules as a new version',
    description: '409 `POLICY_UNCHANGED` when nothing changed. Attempts keep the version they started with.',
  },
  'GET /api/v1/settings/company': {
    summary: 'The company time zone and today’s company date',
    description: 'Any signed-in user. `timeZone` (IANA name, default `Asia/Kolkata`) decides what "today" is for due dates, overdue, the Weekly Matrix week, report ranges, retention cut-offs and emails. Timestamps stay UTC.',
  },
  'PUT /api/v1/settings/company': {
    summary: 'Change the company time zone',
    description: '`timeZone`: an IANA name the server knows (for example `Europe/London`); anything else is 400 `VALIDATION_FAILED`. Audited as `company_settings.update` with the old and new zone.',
  },
  'GET /api/v1/settings/scorm': { summary: 'The company minimum time for a SCORM pass' },
  'PUT /api/v1/settings/scorm': {
    summary: 'Change the company minimum time for a SCORM pass',
    description:
      '`minPassMinutes`: whole minutes from 0 to 240; 0 turns the check off (default 10). A SCORM pass reported faster than this, measured on the server since the attempt started, waits in the review queue. Audited as `scorm_settings.update`.',
  },
  'POST /api/v1/settings/integrity-policy/reset': {
    summary: 'Reset the exam integrity rules to the defaults',
    description: 'A new version with the spec 6.3 rules. 409 `POLICY_UNCHANGED` when they already are.',
  },
  'GET /api/v1/reviews': {
    summary: 'The review queue',
    description:
      '`filter`: `waiting` (default: what the signed-in person should decide), `grade` (written work waiting for a grade), `overdue` (waiting 3+ working days), `decided` or `all`. Auditors see decided items only. Paged in the database: `page` (from 1) and `pageSize` (1 to 100, default 25); the answer has `total`, `page`, `pageSize` and `pageCount`. A page past the last one is empty.',
  },
  'GET /api/v1/reviews/summary': { summary: 'How many items wait for me (menu badge)' },
  'GET /api/v1/reviews/{attemptId}': {
    summary: 'One flagged attempt with its evidence',
    description: 'Events, a summary per rule, the hash chain check, the answers and every decision.',
  },
  'GET /api/v1/reviews/{attemptId}/pdf': {
    summary: 'Download a review as PDF',
    description: 'For anyone who may open the review: result, final points, integrity details and decisions. Never holds questions or answers. Recorded in the audit log.',
    response: { contentType: 'application/pdf', description: 'The summary, as an attachment.' },
  },
  'POST /api/v1/reviews/{attemptId}/decision': {
    summary: 'Decide on a flagged attempt, or add a note',
    description:
      'Actions: `APPROVE_PASS` (only when the score reached the pass mark), `CONFIRM_FAIL`, `VOID` (with `giveBack` to not count it), `NOTE`. A note of at least 10 characters is required. 409 `WAITING_FOR_MANAGER`, `ALREADY_DECIDED` or `DECISION_UNCHANGED`; 422 `BELOW_PASS_MARK`.',
  },

  'POST /api/v1/reviews/{attemptId}/grade': {
    summary: 'Grade written work (Descriptive Exam or Homework)',
    description:
      'Final points for every rubric item and feedback (10 characters or more). Sets PASSED or FAILED from the total and the pass mark. When the attempt is also flagged for integrity review, `integrity` (`ACCEPT`, `CONFIRM_FAIL`, `VOID` with optional `giveBack`) is required and both are one decision. An L&D Admin can grade again to change a grade. 409 `WAITING_FOR_MANAGER`, `ALREADY_DECIDED`, `RETURNED`, `NOT_WRITTEN_WORK`; 422 `GRADE_INCOMPLETE`, `POINTS_TOO_HIGH`, `INTEGRITY_DECISION_REQUIRED`, `NO_INTEGRITY_FLAG`.',
  },
  'POST /api/v1/reviews/{attemptId}/return': {
    summary: 'Return Homework for changes',
    description: 'Feedback required. The attempt ends FAILED with result "Returned"; the next attempt starts with the same answer and files. Counts toward the attempt limit. 409 `NOT_HOMEWORK`, `ALREADY_DECIDED`, `WAITING_FOR_MANAGER`.',
  },
  'GET /api/v1/reviews/{attemptId}/files/{fileId}': {
    summary: 'Download a hand-in file',
    response: { contentType: 'application/octet-stream', description: 'The file, always as a download (never shown in the browser).' },
  },

  // ---- Audit and this document ----
  'GET /api/v1/audit-logs': { summary: 'Search the audit log' },
  'GET /api/v1/openapi.json': {
    summary: 'This API description',
    response: {
      contentType: 'application/json',
      description: 'The OpenAPI 3.1 document, the same as `docs/openapi.yaml`.',
    },
  },
};
