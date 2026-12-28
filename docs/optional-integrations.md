# Optional integrations: built, off by default

SkillForge runs on its own: people sign in with a password, admins add people on the **People** screen (one by one or
with **Import from CSV**), and nothing talks to an outside service. Every part below is already in the product but
stays **off** until an admin turns it on, in the settings file (`/etc/skillforge/skillforge.env`; with Docker
`deploy/.env.prod`) or on an admin screen. Turn one on only when it is wanted; each can be turned off again.

All values below are placeholders. Never put real keys or passwords in this guide, in chat or in email: give them in
person or through the company password manager.

After changing the settings file, restart: `systemctl restart skillforge-api skillforge-worker`
(Docker: `docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d`).

| Part | Default | Turned on by | Outside service |
|---|---|---|---|
| [Google sign-in](#google-sign-in) | off (password sign-in is the default) | settings file | Google Workspace |
| [Google Directory sync](#google-directory-sync) | off | settings file, then the **Directory sync** panel | Google Workspace |
| [Resource tracker sync and sign-in](#resource-tracker-sync-and-sign-in) | off | settings file, then the **Resource tracker** panel | the company resource tracker (same server) |
| [Email over SMTP](#email-over-smtp) | off | settings file | Brevo (company choice), Google relay or company mail server |
| [Integration API keys and webhooks](#integration-api-keys-and-webhooks) | no keys, no webhooks | Super Admin screen (plus a setting for private receivers) | other company systems |
| [Data retention purge](#data-retention-purge) | keep everything forever | Super Admin screen | none |
| [Demo data](#demo-data) | never loaded | a command, development only | none |
| [Open Badges](#open-badges) | not built (design only) | — | — |
| [SCORM player](#scorm-player) | on (built in; no package until an author uploads one) | an author uploads a package | none |
| [Exam integrity](#exam-integrity) | on for courses marked **Proctored**; spec rules | course author (per course), L&D Admin (rules) | none |
| [Virus scan of hand-in files](#virus-scan-of-hand-in-files-clamav) | off | settings file, after installing ClamAV | none (ClamAV runs on the server; it downloads virus definitions) |

## Google sign-in
- **What it does**: a **Sign in with Google** button; people from the company Google Workspace sign in with their
  work account. Password sign-in stays available as the fallback.
- **Default**: off. **Password sign-in is the default** (`AUTH_PASSWORD_LOGIN=true`, on unless set to `false`): a
  Super Admin or L&D Admin gives each person a temporary password on the **People** screen.
- **Who provides what**: the Google Workspace admin creates an OAuth client of type "Web application" in Google
  Cloud Console with the redirect address `https://<SERVER_NAME>/api/v1/auth/google/callback`, and hands over the
  client ID and secret. The Linux admin puts them in the settings file.
- **Settings**:
  ```
  GOOGLE_CLIENT_ID=<client ID>.apps.googleusercontent.com
  GOOGLE_CLIENT_SECRET='<client secret>'
  GOOGLE_HOSTED_DOMAIN=yourcompany.com
  AUTH_PASSWORD_LOGIN=true            # keep passwords as the fallback
  ```
  Restart the API.
- **Check it works**: the sign-in page shows **Sign in with Google**; a Super Admin signs in with it.
  `GET /api/v1/auth/config` answers `googleEnabled: true`.
- **Turn it off**: empty `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, restart. Passwords keep working. Setting
  `AUTH_PASSWORD_LOGIN=false` allows Google only; do that only when every admin can sign in with Google.
- **More**: [admin guide, Set up Google sign-in](admin-deployment-guide.md#7-set-up-google-sign-in),
  [README, Sign-in](../README.md#sign-in), [runbook section 11](operations-runbook.md#11-password-sign-in-fallback-to-google).

## Google Directory sync
- **What it does**: reads people from the company Google directory (read-only) and adds or updates them in
  SkillForge: name, email, job title, department (from the Google org unit), manager, and the link to their Google
  account. Every run is a preview first; an admin applies it. A nightly run prepares a fresh preview. People who are
  no longer in the directory are listed; offboarding them is a second, separate choice.
- **Default**: off. People come from **Import from CSV**, which uses the same rules.
- **Who provides what**:
  - Google Workspace admin (with a Google Cloud project): creates a **service account**, downloads its **JSON key**,
    turns on the **Admin SDK API** in that project, and in the Admin console (Security → Access and data control →
    API controls → **Domain-wide delegation**) adds the service account's client ID with exactly this scope:
    `https://www.googleapis.com/auth/admin.directory.user.readonly`. Names one Workspace admin account the service
    account may act as (any admin role that can read users). Optionally lists the org units to sync, and adds a custom
    user field `managerEmail` (or fills in Google's "Manager" relation) so managers come across.
  - Linux admin: stores the key file on the server and fills in the settings.
  - Super Admin or L&D Admin (company-wide): links org units to departments and applies previews in the app.
- **Settings**:
  ```
  GOOGLE_DIRECTORY_SYNC=true
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE=/etc/skillforge/google/directory-key.json
  GOOGLE_DIRECTORY_ADMIN_EMAIL=directory.admin@yourcompany.com
  GOOGLE_HOSTED_DOMAIN=yourcompany.com
  #GOOGLE_DIRECTORY_ORG_UNITS=/Engineering,/Sales      # empty = whole directory
  #GOOGLE_DIRECTORY_OFFBOARD_MISSING=false             # true = offboard people no longer in the directory
  #GOOGLE_DIRECTORY_AUTO_APPLY=false                   # true = the nightly run applies its own preview
  #GOOGLE_DIRECTORY_SYNC_HOUR_UTC=2
  ```
  The key stays in its file, never in the settings file. Protect it:
  ```bash
  mkdir -p /etc/skillforge/google
  install -m 640 -o root -g skillforge directory-key.json /etc/skillforge/google/directory-key.json
  ```
  (Docker: the folder `GOOGLE_KEY_HOST_DIR`, default `/etc/skillforge/google`, is mounted read-only into the API and
  worker at the same path; use the group of `SKILLFORGE_GID`.) SkillForge refuses a key file every user can read.
  Restart the API and the worker.
- **Check it works**: the worker log shows `Google Directory sync on`. In the app, **People → Directory sync**
  shows **On**; press **Sync now**: a preview lists new people, updates and anyone no longer in the directory. If it
  says **Not set up** or a run failed, the reason is on screen ([runbook section 24](operations-runbook.md#24-google-directory-sync-optional)
  lists each one). Link each org unit to a department, run **Sync now** again, check, then **Apply**.
- **Offboarding** is separate on purpose: with `GOOGLE_DIRECTORY_OFFBOARD_MISSING=false` nobody is ever offboarded by
  the sync. Turn it on only after a few clean previews. A Super Admin is never offboarded by the sync.
- **Turn it off**: `GOOGLE_DIRECTORY_SYNC=false`, restart. People already added stay. If it is off for good, delete
  the key in Google Cloud, remove the delegation in the Admin console, and delete the key file.
- **More**: [README, Google Directory sync](../README.md#features-google-directory-sync-optional-off-by-default),
  [runbook section 24](operations-runbook.md#24-google-directory-sync-optional).

## Resource tracker sync and sign-in
- **What it does**: two separate switches (ADR-033, ADR-034).
  - **Sync** (`TRACKER_SYNC`): SkillForge reads project bookings, leave and holidays from the company resource
    tracker and shows them in the Weekly Matrix, assignment planning and reports. This week and next are read every
    5 minutes, one week back to eight weeks ahead every hour, and a Super Admin can press **Sync now**. People are
    matched by email on the tracker's domain. People, roles, managers and working hours stay mastered in SkillForge;
    differences are listed on the panel, never copied. Holidays are first only compared; once a Super Admin presses
    **Take holidays from the tracker**, the tracker's list is written into SkillForge and the holiday screen becomes
    read-only. The tracker is never changed.
  - **Sign-in** (`TRACKER_SIGN_IN`): people on the tracker's email domain sign in to SkillForge with their resource
    tracker password. SkillForge sends the email and password once, server to server over the tracker's local socket, and never
    stores, logs, caches or copies it. Tracker roles never grant SkillForge roles.
- **Default**: both off. Nothing is sent to the tracker and the holiday screen stays editable.
- **What the rules are**: approved full-day leave means no free hours that day, half-day leave halves it, pending leave
  is shown but not counted, work from home is not leave and comp off taken is leave. Weekends and holidays are
  skipped. Only confirmed bookings on counted project statuses count as work (default `Active,Pipeline`); holds and
  bookings on other statuses are shown as muted markers that leave the time free. The same project booked twice on
  one day is added up and listed. Hours are the booking's percentage of the person's tracker day, as on the
  tracker's own screens; over-booking (above 100%) stays visible. A booking or leave row SkillForge cannot read is
  set aside and listed, and that person's weeks keep what is stored.
- **Who provides what**:
  - Tracker owner: merges the tracker changes listed in [the tracker contract](resource-tracker-contract.md) (read-only
    integration endpoints served only on a Unix socket, a hashed integration key, a rate-limited password check),
    sets up the socket folder so SkillForge's user can open it, then runs `node scripts/new-integration-key.js` on the tracker server and hands over the key once.
  - Linux admin: puts the key and the socket path in the SkillForge settings file and restarts.
  - Super Admin: watches the first runs on **Integrations → Resource tracker**, adopts holidays, starts the backfill,
    and marks local accounts (below).
- **Settings**:
  ```
  TRACKER_SOCKET_PATH=/run/resource-tracker/integration.sock   # production
  #TRACKER_BASE_URL=http://127.0.0.1:5000/api     # development only; https:// if SkillForge moves to another server
  TRACKER_API_KEY=rtk_<8 hex>_<43 characters>     # printed once by the tracker
  TRACKER_EMAIL_DOMAIN=equestsolutions.net
  TRACKER_SYNC=on
  #TRACKER_SIGN_IN=on                              # also needs AUTH_PASSWORD_LOGIN=true and TRACKER_SYNC=on
  #TRACKER_COUNTED_PROJECT_STATUSES=Active,Pipeline
  #TRACKER_SYNC_NEAR_MINUTES=5
  #TRACKER_SYNC_FULL_MINUTES=60
  #TRACKER_WEEKS_BACK=1
  #TRACKER_WEEKS_AHEAD=8
  #TRACKER_BACKFILL_FROM=2026-01-01
  ```
  The full list, with limits, is in [runbook section 30](operations-runbook.md#30-resource-tracker-sync-and-sign-in-optional).
  Restart the API and the worker.
- **Sign-in rules** (while `TRACKER_SIGN_IN=on`):
  - SkillForge's own rate limit and lockout (5 wrong passwords, 15 minutes) apply first; a wrong tracker password counts.
  - A wrong password and an unknown email get the same answer: "The email or password is wrong."
  - People the tracker marks inactive, or deletes, are refused, and the sync ends their sessions; they cannot get back
    in any way (not by break-glass, a temporary password or Google) until the tracker shows them active. SkillForge
    keeps its own status and offboarding, and never offboards automatically.
  - If an email moves to a different person in the tracker, that account cannot sign in until a Super Admin confirms
    the new link on the panel.
  - If the settings are incomplete, sign-in fails closed: only local accounts and Super Admin break-glass work.
  - When the tracker cannot be reached, people see "Sign-in is not available right now because the resource tracker
    cannot be reached. Try again in a few minutes." Only Super Admins can then sign in with their SkillForge password
    (break-glass, audited and logged, and emailed to every Super Admin when email is on). A "wrong password" answer, or the tracker's limit for that email, never falls
    back to the SkillForge password.
  - **Local accounts**: a Super Admin can mark a person (for example an admin with no tracker account) as local on the
    panel, with a temporary password in the same step. They sign in with their SkillForge password and the tracker is
    never asked, also for sign-in. Unmarking needs an active tracker account with the same email seen by the last
    sync; the last local Super Admin cannot be unmarked, lose the Super Admin role, or be offboarded. Keep at least
    one Super Admin local: they are the way in during a tracker outage. Changing it ends the person's sessions.
  - Tracker people change or reset their password in the tracker; SkillForge refuses Change password and temporary
    passwords for them, and makes no SkillForge password for people added while sign-in is on (Super Admins keep
    their SkillForge password for break-glass).
- **Check it works**: the worker log shows `resource tracker sync on`. On **Integrations → Resource tracker** the state
  is **On** and a run appears within a minute. Read the problem list (unmatched people, duplicates, differences) and
  the holiday comparison before pressing **Take holidays from the tracker**. If a run is **Held back**, the safety
  brake stopped it (leavers are still handled): read the reason and check the tracker before using **I checked the
  tracker: apply once**, then **Sync now** within 30 minutes.
- **Turn it off**: `TRACKER_SYNC=off` and/or `TRACKER_SIGN_IN=off`, restart. Synced bookings and leave stay until
  removed ([runbook section 30](operations-runbook.md#30-resource-tracker-sync-and-sign-in-optional) has the SQL);
  holidays become editable again. With sign-in off, people sign in with SkillForge passwords again (an admin gives
  temporary ones). If it is off for good, revoke the integration key in the tracker.
- **More**: [the tracker contract](resource-tracker-contract.md), [README](../README.md#features-resource-tracker-sync-optional-off-by-default),
  [runbook section 30](operations-runbook.md#30-resource-tracker-sync-and-sign-in-optional).

## Email over SMTP
- **What it does**: emails about new, changed or cancelled training, due dates, overdue training (copy to the manager),
  results after a review, certificates and finished data purges.
  People can turn their own emails off.
- **Default**: off while `SMTP_HOST` is empty. Nothing else depends on it.
- **Who provides what**: the company sends through **Brevo** (decided 2026-12-21): the product owner provides the
  Brevo SMTP login, an SMTP key and a sender address on a domain verified in Brevo. Alternatives: the **Google
  Workspace SMTP relay** (the Workspace admin allows the server's public IP address; no login), or the **company mail
  server** (its admin provides host, port, login and an allowed sender).
- **Settings** (Brevo):
  ```
  SMTP_HOST=smtp-relay.brevo.com
  SMTP_PORT=587
  SMTP_SECURE=false
  SMTP_USER=<Brevo SMTP login>
  SMTP_PASSWORD='<Brevo SMTP key>'
  MAIL_FROM="SkillForge <sender@your-verified-domain.example>"
  #MAIL_MAX_PER_MINUTE=20
  ```
  Keep the settings file at mode 600. Restart the API and the worker.
- **Check it works**: the worker log shows `email notifications on`. A Super Admin opens **Integrations & Retention**
  and presses **Send test email to me**.
- **Turn it off**: empty `SMTP_HOST`, restart. Waiting emails are marked skipped, not sent later.
- **More**: [admin guide, Turn email on](admin-deployment-guide.md#turn-email-on),
  [runbook section 17](operations-runbook.md#17-email-notifications).

## Integration API keys and webhooks
- **What it does**: other company systems send project allocations to SkillForge and read a person's training status
  with an **API key**; SkillForge sends **webhooks** (signed messages) to them when training events happen.
- **Default**: no keys and no webhooks, so nothing goes in or out. Webhooks go to public addresses only.
- **Who provides what**: a Super Admin creates keys and webhooks on **Integrations & Retention** and gives each key
  to the team that runs the other system (shown once). That team provides the webhook receiving address. The network
  team allows outgoing HTTPS from the server if traffic is filtered.
- **Settings**: none for keys or public receivers. For a receiver inside the company network, list it:
  ```
  WEBHOOK_ALLOW_PRIVATE_HOSTS=hr.internal.example=10.20.0.0/16
  ```
  Restart the API and the worker.
- **Check it works**: the other system calls `GET /api/v1/integrations/users/<email>/training-status` with its key
  and gets `200`. For a webhook, the test button on its row (**Integrations & Retention → Webhooks**) sends a test event and shows the result.
- **Turn it off**: revoke the key or delete the webhook on the same screen (takes effect at once). Empty
  `WEBHOOK_ALLOW_PRIVATE_HOSTS` to stop private receivers.
- **More**: [Integration API guide](integration-api-guide.md),
  [admin guide, Let webhooks reach other company systems](admin-deployment-guide.md#let-webhooks-reach-other-company-systems),
  [runbook section 19](operations-runbook.md#19-integration-api-and-webhooks).

## Data retention purge
- **What it does**: permanently removes old records of one kind (for example test attempt history or email history)
  older than a chosen age, with an optional archive first.
- **Default**: SkillForge **keeps everything forever**. There is no automatic clean-up.
- **Who provides what**: a Super Admin decides, usually because of a company rule. No outside service.
- **Settings**: none. A Super Admin uses **Integrations & Retention → Data retention**: preview, then a typed phrase,
  a tick box and their password. The audit log cannot be purged younger than one year.
- **Check it works**: the purge shows as completed with a receipt to download.
- **Turn it off**: it is never on; simply do not start a purge.
- **More**: [runbook section 18](operations-runbook.md#18-data-retention-and-purge).

## Demo data
- **What it does**: loads a made-up company (domain `skillforge.test`) with people, courses and results, for
  development, demos and tests.
- **Default**: never loaded. `pnpm seed:demo` **refuses to run when `NODE_ENV=production`**; never load it on a
  production server, and never point `--reset` at a database you want to keep (it wipes everything first).
- **Who provides what**: developers, on their own machines or a test server.
- **Check / turn off**: a production server has no `@skillforge.test` people. If demo data was loaded by mistake,
  restore the database from the last backup taken before it.
- **More**: [README, Local development](../README.md#local-development).

## Open Badges
- **What it does**: would let people show SkillForge certificates outside the company, as Open Badges 3.0 (for example
  in a badge wallet or on a profile).
- **Default**: **not built**. Only the design exists; the product owner decided "not now" (2026-12-21). Certificates
  and their public check page work without it.
- **More**: [Open Badges 3.0 design](open-badges-design.md).

## SCORM player
- **What it does**: plays SCORM 2004 (4th Edition) and SCORM 1.2 packages exported from authoring tools, records
  progress and the score, and passes the course through the same path as other course types.
- **Default**: built in and ready; nothing to turn on. A course has no package until an author uploads one on the
  course's **Package** tab. Packages run in a locked-down frame that cannot read SkillForge's sign-in or pages.
- **Limits** (optional settings): `SCORM_MAX_FILES` (default 5000) and `SCORM_MAX_UNPACKED_MB` (default 1024). The
  250 MB upload limit and the company storage quota also apply.
- **For the Linux admin**: with Docker, nothing to do. Without Docker, re-render the nginx site once after the update
  that adds SCORM (admin guide, "SCORM packages: nginx update").
- **Known limit**: packages that load their own files with script requests, open pop-ups or take over the whole
  window do not work in the locked-down frame; serving packages from a separate host name would allow it later.
- **More**: [content authoring guide](content-authoring-guide.md), [runbook section 23](operations-runbook.md#23-scorm-packages).

## Exam integrity
- **What it does**: on a course marked **Proctored**, checks how the exam is taken in a normal browser (full screen,
  leaving the tab, copy and paste, a second tab, answer speed), scores it, and sends doubtful attempts to the
  **Review** queue for the manager, with L&D able to change a decision.
- **Default**: built in; it applies only to courses an author marks **Proctored** (Quiz, and Descriptive Exam when
  it ships, where Proctored is ticked by default). The score rules are the master spec's; an L&D Admin can change
  them on **Company Settings**. Needs Redis, which SkillForge already uses: if Redis is down, proctored exams
  cannot start.
- **Emails**: "Attempt needs your review" goes to the manager only when email is on.
- **Limits**: it deters casual cheating and records evidence; it cannot see a second device.
- **More**: [manager guide](manager-guide.md), [runbook section 22](operations-runbook.md#22-exam-integrity-and-the-review-queue).

## Virus scan of hand-in files (ClamAV)
- **What it does**: checks every Homework hand-in file with ClamAV, a free virus scanner that runs on the
  SkillForge server, **before** the file is stored (TD-WR1, ADR-029). A file ClamAV reports is refused with "This
  file looks unsafe and was not uploaded." and the refusal is recorded in the audit log with the virus name (never
  the file). Course files uploaded by authors are not scanned.
- **Default**: off while `CLAMAV_HOST` is empty. Then hand-in files are checked for type and size only, and are only
  ever served as downloads, exactly as before.
- **Who provides what**: the Linux admin installs the ClamAV daemon (`clamd`). It needs about 1.5 GB of memory for
  its virus definitions, and outgoing HTTPS to `database.clamav.net` so `freshclam` can update them several times a
  day. No account or key.
- **Settings**:
  ```
  CLAMAV_HOST=127.0.0.1          # Docker: clamav (the service name)
  #CLAMAV_PORT=3310              # default 3310
  #CLAMAV_TIMEOUT_MS=15000       # for one whole scan, default 15000 (1000 to 120000)
  ```
  Restart the API (`systemctl restart skillforge-api`; Docker: `docker compose ... up -d`). The worker does not scan.

**Install without Docker (Ubuntu)**
1. `sudo apt-get install -y clamav-daemon clamav-freshclam`
2. Let clamd listen on TCP on this server only: add to `/etc/clamav/clamd.conf`
   ```
   TCPSocket 3310
   TCPAddr 127.0.0.1
   StreamMaxLength 30M
   ```
   (`StreamMaxLength` must be above the 25 MB hand-in limit; the default is exactly 25 MB.)
3. Wait for the first definitions (`sudo systemctl status clamav-freshclam`; `/var/lib/clamav/` holds `main.cvd` or
   `main.cld`), then `sudo systemctl restart clamav-daemon` and `sudo systemctl enable clamav-daemon clamav-freshclam`.
   The first start takes up to a minute while the definitions load.
4. Check: `printf 'zPING\0' | nc -q 2 127.0.0.1 3310` prints `PONG`.
5. Set `CLAMAV_HOST=127.0.0.1` in `/etc/skillforge/skillforge.env` and `systemctl restart skillforge-api`.

**Install with Docker Compose**
1. In `deploy/docker-compose.prod.yml`, remove the `#` from the commented-out `clamav` service and from the
   `clamav-data` volume at the end. It uses the official `clamav/clamav:stable` image, which updates its own
   definitions and listens on port 3310 inside the Docker network only (no port is published).
2. Set `CLAMAV_HOST=clamav` in `deploy/.env.prod`.
3. `docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d`. The first start downloads
   the definitions, which takes a few minutes; until clamd answers, hand-in uploads are refused (see below).
4. Check: `docker compose -f deploy/docker-compose.prod.yml logs clamav` shows `socket found, clamd started`.

**Check it works**
- `curl -s https://<SERVER_NAME>/health` shows `"virusScanner":"up"` under `details` (`down` = set but not answering,
  `off` = `CLAMAV_HOST` empty). It never fails the health check.
- The **EICAR test file** is a harmless line of text that every virus scanner reports on purpose. On your own
  computer save it as `eicar.txt`:
  ```
  printf '%s' 'X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*' > eicar.txt
  ```
  As a test learner, open a Homework and add `eicar.txt` as a file. It is refused with "This file looks unsafe and
  was not uploaded." The audit log has `asset.upload_rejected` with reason `infected` and the virus name
  (e.g. `Win.Test.EICAR_HDB-1`). A normal PDF is still accepted. (Your own computer's virus scanner may delete the
  file first; that also shows it is recognised.)

**What happens when the scanner fails**
- Set but not reachable, too slow (over `CLAMAV_TIMEOUT_MS`) or answering with an error: the upload is refused with
  "Files can't be checked right now. Please try again in a few minutes." (503 `SCAN_UNAVAILABLE`) and recorded as
  `asset.upload_rejected` with reason `scan_unavailable`. A file is **never stored unscanned**. Everything else in
  SkillForge keeps working; only adding hand-in files waits for the scanner.
- Files already stored before the scan was turned on are not scanned afterwards.
- **Turn it off**: empty `CLAMAV_HOST`, restart the API. Hand-in uploads then work as before without a scan.
- **More**: [runbook section 25](operations-runbook.md#25-written-answers-and-homework),
  [admin guide, Virus scan of hand-in files](admin-deployment-guide.md#virus-scan-of-hand-in-files-optional).
