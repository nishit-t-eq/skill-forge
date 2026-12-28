# SkillForge deployment guide for the Linux admin

This guide is the order of work for installing and running SkillForge on a company server. The detailed commands
live in [README.md](../README.md) (installation) and [operations-runbook.md](operations-runbook.md) (day-to-day
operations); this guide tells you which step to do when, and what to check.

**Decisions already made**
- First installation **without Docker**. Docker comes later; the [last section](#later-move-to-docker) covers it.
- **No image registry.** Without Docker, you copy a release file to the server. With Docker, the server builds its own images (ADR-016).
- Server name for now: **`skillforge.equest.solutions`**. It is one setting and can be changed at any time ([Change the server name](#change-the-server-name)).
- Sign-in: Google, with password sign-in as the fallback on days Google is unavailable (ADR-015).

Commands run as root (or with `sudo`) on the server unless a step says otherwise.

## Before you start
| What | Who provides it | Needed for |
|---|---|---|
| A Linux server (Ubuntu 24.04 tested) with disk space for uploaded course files (up to 250 MB a file) | IT | Step 1 |
| DNS record: `skillforge.equest.solutions` pointing at the server | Whoever manages the `equest.solutions` domain | Step 5 |
| TLS certificate covering `skillforge.equest.solutions` (`fullchain.pem`, `privkey.pem`) | IT, or Let's Encrypt | Step 5 |
| The company's Google Workspace domain (the part after `@` in work email addresses): `equestsolutions.net`. Only needed if Google sign-in is turned on later | IT | Steps 4 and 6 |
| Google sign-in client ID and secret | Google Workspace admin ([Google sign-in](#7-set-up-google-sign-in)) | Step 7; not needed to go live. **Decided 2026-12-21: go live with password sign-in only**; add Google sign-in later |
| Optional: the Brevo SMTP login and SMTP key, and the sender address | The product owner ([Turn email on](#turn-email-on)) | Emails about training; SkillForge works without them, email simply stays off |
| Optional: a Google service account key with read-only directory access, and an admin email it acts as | Google Workspace admin ([Turn on the Google Directory sync](#turn-on-the-google-directory-sync)) | Adding people from the Google directory; off by default, people come from the CSV import until then |

Everything that is built but off by default (Google sign-in, Google Directory sync, email, API keys and webhooks,
retention purge) is listed in one place, with what to ask for and how to turn each on and off:
[Optional integrations](optional-integrations.md). None of it is needed to go live.

## First installation (without Docker)

### 1. Install the server software
[README: steps 1 and 2](../README.md#deploy-without-docker) install Node.js 22, MySQL 8, Redis 7 and nginx, create the
`skillforge` user and the folders.

### 2. Prepare MySQL and Redis
[README: step 3](../README.md#deploy-without-docker). Generate each password with `openssl rand -hex 32` and keep them in the company password manager.

**Do not skip the binary log line.** In `/etc/mysql/mysql.conf.d/mysqld.cnf`, under `[mysqld]`:
```
binlog_expire_logs_seconds = 1209600
```
(14 days; Ubuntu keeps 30 by default). Point-in-time recovery relies on these logs. Then `systemctl restart mysql`.

Also create the backup user now (used in step 8). The SkillForge database user cannot make backups: the dump needs
`RELOAD`. Use `root`, or:
```sql
CREATE USER 'sf_backup'@'localhost' IDENTIFIED BY '<openssl rand -hex 32>';
GRANT SELECT, SHOW VIEW, TRIGGER, LOCK TABLES ON skillforge.* TO 'sf_backup'@'localhost';
GRANT RELOAD, PROCESS, REPLICATION CLIENT, SHOW_ROUTINE ON *.* TO 'sf_backup'@'localhost';
```
and put it in `/etc/skillforge/mysql-backup.cnf` (`chmod 600`):
```
[client]
user=sf_backup
password=<the password>
```

After `usermod -aG skillforge www-data` (README step 2), run `systemctl reload nginx`; until then nginx cannot read
the web app and the site answers 500 ("Permission denied" in `/var/log/nginx/error.log`).

### 3. Build the release file
On a build machine, or on the server itself if it has internet access (Node.js 22 and pnpm 10 needed), from the SkillForge source code:
```bash
deploy/without-docker/build-release.sh
```
This writes `release/skillforge-<version>.tar.gz` and a `.sha256` file. Copy both to the server (for example to `/root/`) and check the file arrived intact, in the folder that holds both:
```bash
cd /root && sha256sum -c skillforge-<version>.tar.gz.sha256
```

### 4. Write the settings file
[README: step 4](../README.md#deploy-without-docker). In `/etc/skillforge/skillforge.env`:
- `SERVER_NAME=skillforge.equest.solutions`
- `DATABASE_URL`, `REDIS_URL` with the passwords from step 2
- `JWT_SECRET`: `openssl rand -base64 48`
- `CERT_SIGNING_SECRET`: `openssl rand -base64 48`. It signs the certificates people get for passed courses.
  Keep a copy in the company password manager and **never change it**: certificates signed with an old value then
  show "The signature cannot be checked" ([runbook section 14](operations-runbook.md#14-certificates)).
  SkillForge does not start without it.
- `GOOGLE_HOSTED_DOMAIN`: the company's Google Workspace domain. Leave `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` empty until step 7.
- Leave `AUTH_PASSWORD_LOGIN=true`.
- Trial or local install on another port or on plain `http` (not for the live server): also set
  `APP_BASE_URL=http://<host>:<port>`, or sign-in is refused with "Request origin is not allowed"
  ([README, step 4](../README.md#deploy-without-docker), which gives the order: `set-server-name.sh`, then edit the
  `listen` lines (plain port, without `ssl http2`), then `APP_BASE_URL`, then restart). `set-server-name.sh` keeps an
  `APP_BASE_URL` for the same host name but renders the nginx site again on every run: edit `listen` again each time.
- `AUTH_RATE_LIMIT_PER_MINUTE` (default 20) limits sign-in tries per network address a minute;
  `REFRESH_RATE_LIMIT_PER_MINUTE` (default 120) limits session renewals, which every page load makes. Leave both
  at their defaults unless the runbook says otherwise ([runbook section 7](operations-runbook.md#7-incident-playbooks)).
- Optional file storage limits; leave them out to keep the defaults ([runbook section 13](operations-runbook.md#13-file-storage-limits-and-purge)):
  - `STORAGE_MIN_FREE_MB=2048`: uploads stop when the files disk would have less than this free.
  - `STORAGE_QUOTA_GB=50`: space each company's files may take; `0` for no limit.
  - `STORAGE_PURGE_AFTER_DAYS=30`: deleted files are removed from disk after this many days, unless a published course uses them.
  - `UPLOAD_MAX_CONCURRENT_PER_USER=3`: uploads one person may run at once.
- Optional email settings; leave `SMTP_HOST` empty to keep email off for now ([Turn email on](#turn-email-on)).
- Never add `SKILLFORGE_FIXED_NOW` or `AUTH_DEV_LOGIN=true`: they are for tests and development only, and SkillForge
  refuses to start with them in production ([runbook section 21](operations-runbook.md#21-server-clock-tests-and-development-only)).

### 5. Install, start and connect nginx
1. [README: steps 6 and 7](../README.md#deploy-without-docker): install the two services and activate the release:
   ```bash
   activate-release.sh /root/skillforge-<version>.tar.gz
   ```
2. Put the certificate at `/etc/skillforge/certs/fullchain.pem` and `privkey.pem` (`chmod 640`), remove nginx's default site, and set the server name. The script writes the setting, sets up nginx, checks it and restarts SkillForge:
   ```bash
   rm -f /etc/nginx/sites-enabled/default
   ```
   ```bash
   /opt/skillforge/current/deploy/set-server-name.sh skillforge.equest.solutions
   ```
3. Check: `curl -s https://skillforge.equest.solutions/health` shows `"status":"ok"` with `mysql`, `redis` and `files` all `up`, and the address opens the sign-in page in a browser.

### 6. Create the first Super Admin
SkillForge starts empty. This command creates the company record and its first Super Admin, and prints a
temporary password **once**. Replace the values in angle brackets:
```bash
/opt/skillforge/current/deploy/skillforge-setup.sh first-admin --domain <google domain> --email <admin address> --name "<full name>" --company "<company name>"
```
- The email must be an address at the Google Workspace domain.
- Give the temporary password to that person in person or by phone, not by email or chat. It works for 72 hours.
- They open the site, use **Sign in with a password**, and choose their own password (at least 12 characters).
- Run the command again with another `--email` and `--name` to add a second Super Admin (`--company` is needed only the first time). Two Super Admins are recommended, so one can help the other.

From then on, admins add people, roles and passwords in the app, on the **People** screen. The command is also
the way back in if no admin can sign in ([Recovery](#recovery-no-admin-can-sign-in)).

### 6a. Give the first roles (People screen)
No database edits are needed to make someone an L&D Admin, Manager or Auditor. Signed in as a Super Admin:
1. Open **People** → **Add person** for each L&D Admin, Auditor and Manager (or load everyone first with
   **Import from CSV**; its `role` column can set `MANAGER`, `LND_ADMIN`, `AUDITOR` or `SUPER_ADMIN`).
2. Tick the role under **Roles** (Employee is always kept) and press **Add person**, or open someone already there
   and press **Save roles**. Give each new person the temporary password shown once, in person or by phone.
3. Set each employee's **Manager** (Open → Details → Manager): a manager sees exactly the people whose manager is set
   to them.

Only a Super Admin can give the Super Admin, L&D Admin and Auditor roles; L&D Admins can give Manager. Nobody can
change their own roles, and the last active Super Admin cannot be demoted or deactivated. An L&D Admin cannot change,
set a temporary password for, or unlock a Super Admin, another L&D Admin or an Auditor (on the screen or through the
CSV file). Changing someone's email signs them out and unlinks their old Google account; they sign in again with the
Google account of the new address. When someone leaves, open them on **People** and choose **Deactivate**, and
replace any integration API key they knew ([runbook section 28](operations-runbook.md#28-people-roles-and-leavers)).

### 7. Set up Google sign-in
Can be done on the same day or later; people use passwords until then. The company has decided to go live with
password sign-in only (2026-12-21): skip this step for now, leave `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
empty and keep `AUTH_PASSWORD_LOGIN=true`. People get accounts from a Super Admin or a people import (CSV), and a
temporary password from a Super Admin. When Google sign-in is wanted, follow the steps below; no update is needed.
1. The Google Workspace admin creates an OAuth client of type "Web application" in Google Cloud Console, with this authorised redirect address:
   `https://skillforge.equest.solutions/api/v1/auth/google/callback`
2. Put the client ID and secret in `/etc/skillforge/skillforge.env` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`), then:
   ```bash
   systemctl restart skillforge-api
   ```
3. Check: the sign-in page shows **Sign in with Google**, and a Super Admin can sign in with it.

### 8. Backups and monitoring
- Backups: [README, Backups](../README.md#deploy-without-docker) (nightly cron line, database and uploaded files),
  using the backup user from step 2. Run it once by hand and check it prints `backup written:`; a failed run
  prints `BACKUP FAILED` and keeps no dump. The backup folder is mode 700 and the dumps mode 600 (only root can read
  them); a server set up before this was in place needs one command, see
  [runbook section 6](operations-runbook.md#6-backups-and-restore) ("Permissions").
- Off-server copies (recommended, off by default): `offsite-copy.sh` copies the nightly backups, and every 5 minutes the
  MySQL binary logs, to a mounted folder or another server, encrypted if you wish. Set it up as in
  [runbook section 6](operations-runbook.md#off-server-copies); no app setting is involved.
- Clock: keep the server clock synchronised (`timedatectl` shows "System clock synchronized: yes"; install `chrony`
  if not). Ending someone's access at once relies on it, more so when the API and worker run on separate servers.
  Archives of data purges are written to the same files folder (`retention-archives/`) and are copied by the same
  backup; there is nothing extra to set up ([runbook section 18](operations-runbook.md#18-data-retention-and-purge)).
- Monitoring and alerts: [runbook section 3](operations-runbook.md#3-monitoring-and-alerts).
- Yearly tasks are in [runbook section 8](operations-runbook.md#8-yearly-maintenance). Each December an L&D Admin adds next year's public holidays in the app; remind them.

### 9. Before people start using it
- Each Super Admin and L&D Admin has a password of their own (step 6, or **Temporary password** on the People screen), so someone can sign in on a day Google is down.
- A restore from backup has been tried once ([runbook section 6](operations-runbook.md#6-backups-and-restore)).

## Routine work

### Install an update
1. Build the new release file (step 3) and copy it with its `.sha256` file to the server. Check it with `sha256sum -c`.
2. Read the release notes for new settings, and add them to `/etc/skillforge/skillforge.env` first.
   **The update that brings certificates needs `CERT_SIGNING_SECRET`** (see step 4):
   ```bash
   openssl rand -base64 48
   ```
   Add the line `CERT_SIGNING_SECRET=<the value>` and keep a copy in the company password manager.
3. Outside working hours:
   ```bash
   activate-release.sh /root/skillforge-<new version>.tar.gz
   ```
   It checks the settings, runs the database changes, switches to the new version, restarts and waits until `/health` answers.
   If a setting is missing or wrong, it says which one and stops before changing anything; add it and run the command again.
   If the new version does not start, it says so: roll back (below) and send the output of `journalctl -u skillforge-api -n 100` to the developers.
4. Check `/health` and sign in once.
5. **Once, with the update of 23 December 2026** (security fixes): make old backups private:
   `chmod 700 /var/backups/skillforge /var/backups/skillforge/files && chmod 600 /var/backups/skillforge/skillforge-*`.

### Roll back an update
```bash
activate-release.sh --rollback
```
This returns to the previous version. Database changes are always additive, so the previous version works with them.

### Change the server name
The name is one setting. To move from `skillforge.equest.solutions` to another name:
1. Get a certificate for the new name and put it in `/etc/skillforge/certs/` (`fullchain.pem`, `privkey.pem`).
2. Point the new name at the server in DNS.
3. If Google sign-in is set up, ask the Google Workspace admin to add `https://<new name>/api/v1/auth/google/callback` to the client's redirect addresses (keep the old one until the move is done).
4. Apply it:
   ```bash
   /opt/skillforge/current/deploy/set-server-name.sh <new name>
   ```
   If nginx does not accept the new settings, the script puts the old files back and changes nothing.
5. Check `https://<new name>/health` and sign in. Everyone signs in again once.

Details: [runbook section 10](operations-runbook.md#10-change-the-server-name).

### Recovery: no admin can sign in
For example, Google is down and every admin forgot their password or is locked out. From the server console:
```bash
/opt/skillforge/current/deploy/skillforge-setup.sh first-admin --domain <google domain> --email <admin address> --new-password
```
It prints a new temporary password for that admin and unlocks the account. The change is recorded in the audit log as done from the server console.
With tracker sign-in on (`TRACKER_SIGN_IN=on`), a Super Admin can still sign in with this temporary password; if the
tracker itself is down, Super Admins sign in with their SkillForge password, and turning `TRACKER_SIGN_IN=off` (then
restarting) brings back normal password sign-in for everyone.

### Disk space and file limits
Uploads stop with "The server is short of disk space" when the files disk would have less than
`STORAGE_MIN_FREE_MB` free, and with "Your company has used its … GB of file space" at the quota. To change a
limit, edit it in `/etc/skillforge/skillforge.env` (Docker: `deploy/.env.prod`), then
`systemctl restart skillforge-api skillforge-worker` (Docker: `docker compose ... up -d`). What to check first:
[runbook section 13](operations-runbook.md#13-file-storage-limits-and-purge).

### SCORM packages: nginx update
The update that brings SCORM courses (ADR-026) changes the nginx site: package files under
`/api/v1/scorm/play/` get their own security headers, and package uploads up to 250 MB stream to the API.
- **With Docker**: nothing to do; the web image renders the new template when it starts.
- **Without Docker**: after `activate-release.sh`, render the site again from the new release with the server
  name you already use:
  ```bash
  /opt/skillforge/current/deploy/set-server-name.sh <current server name>
  ```
  It checks the nginx settings and puts the old file back if nginx rejects them. It also restarts SkillForge,
  so run it in the same quiet hour as the update. On a trial install on another port, edit the `listen` lines again
  afterwards (README step 4). If you keep your own nginx file
  instead of the rendered one, copy the two new `location` blocks (`scorm-package` and `/api/v1/scorm/play/`) from
  `deploy/nginx/default.conf.template`.

The 2026-12-22 update turns the access log off in the `/api/v1/scorm/play/` location (the address carries a
package link token). Without Docker, render the site again as above once more after that update.

The 2026-12-23 update passes the port the browser used on to the API (`Host $http_host` instead of `Host $host`).
A live site on 443 works either way; the same re-render after the update picks it up. SCORM results no longer
depend on it: the player always sends them to the address in `APP_BASE_URL` (or `https://<SERVER_NAME>`).

Optional limits `SCORM_MAX_FILES` and `SCORM_MAX_UNPACKED_MB` are described in
[runbook section 23](operations-runbook.md#23-scorm-packages); the defaults suit most packages.

**SCORM minimum time (ADR-029).** The update with database change `0022` adds a company setting, not a server
setting: a SCORM pass reported faster than **10 minutes** (the default) waits in the review queue for the manager
instead of counting at once. An L&D Admin or Super Admin changes it in the app under **Company Settings →
SCORM courses** (whole minutes, 0 to 240; 0 turns the check off). Tell L&D before the update if the company has
SCORM courses that honestly take less than 10 minutes, so they can lower it. The same update removes the unused
permission names `attempt:review` and `attempt:grade` from the stored roles; nobody's access changes.

**Company time zone (ADR-030).** The update with database change `0025` adds a company setting, not a server
setting: the company runs on **Asia/Kolkata** by default, so "today" for due dates, overdue training, the Weekly
Matrix week, reports and reminder emails is the date in India (before, it was the UTC date, which was a day behind
between midnight and 05:30). An L&D Admin or Super Admin changes it under **Company Settings → Company time zone**
(type to search the list, for example London). Times are still stored in UTC, and the server's own clock and time
zone stay as they are. Details: [runbook section 29](operations-runbook.md#29-company-time-zone).

### Turn password sign-in off or on
Set `AUTH_PASSWORD_LOGIN=false` (or `true`) in `/etc/skillforge/skillforge.env`, then `systemctl restart skillforge-api`. Stored passwords are kept. More: [runbook section 11](operations-runbook.md#11-password-sign-in-fallback-to-google).

### Turn email on
SkillForge emails people about new training, due dates, overdue training (with a copy to the manager) and
certificates. Email is off until `SMTP_HOST` is set; nothing else depends on it. More:
[runbook section 17](operations-runbook.md#17-email-notifications).

The company sends email through **Brevo** (decided 2026-12-21). Brevo needs a sign-in, so unlike an IP-allowed
Google relay, the settings file holds an SMTP login and key.

**1. Get the Brevo details from the product owner.** You need:
- the Brevo **SMTP login** (Brevo: **SMTP & API** → **SMTP** tab; it looks like `xxxxxx@smtp-brevo.com`);
- the Brevo **SMTP key** (same page, **Generate a new SMTP key**; it is shown once). Receive it in person or through
  the company password manager, never by email or chat;
- the **sender address**. Its domain must be verified in Brevo (**Senders, Domains & Dedicated IPs** →
  **Domains**), or Brevo refuses the email.

Brevo's free plan sends at most 300 emails a day; the default of 20 a minute is fine for a paid plan or a small
company. Emails above the daily limit fail and are retried, then marked FAILED.

**2. Add the settings** to `/etc/skillforge/skillforge.env` (Docker: `deploy/.env.prod`). Placeholders only; use the
values you were given:
```
SMTP_HOST=smtp-relay.brevo.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<Brevo SMTP login>
SMTP_PASSWORD='<Brevo SMTP key>'
MAIL_FROM="SkillForge <sender@your-verified-domain.example>"
#MAIL_MAX_PER_MINUTE=20
```
Keep the double quotes around `MAIL_FROM`: the value has spaces and `<` `>`, and the update scripts read the file
with the shell. Keep the single quotes around the key. The file must stay at mode 600, because it holds
`SMTP_PASSWORD`: `chmod 600 /etc/skillforge/skillforge.env`.

*Another mail server instead of Brevo:* for the Google Workspace SMTP relay, the Workspace admin adds a relay entry
(Admin console → Apps → Google Workspace → Gmail → Routing → **SMTP relay service**) that accepts the server's public
IP address (`curl -s https://ifconfig.me`) and requires TLS; then use `SMTP_HOST=smtp-relay.gmail.com`, port 587 and
no `SMTP_USER` or `SMTP_PASSWORD`. For a company mail server, ask its admin for the host name, port, sign-in and an
allowed sender address.

**3. Restart and test.** `systemctl restart skillforge-api skillforge-worker` (Docker: `docker compose ... up -d`).
The worker log shows `email notifications on`. Sign in as a Super Admin, open **Integrations & Retention** and press
**Send test email to me**. If it fails, the reason is on screen; the runbook lists the usual ones (wrong port,
sign-in refused, relay does not accept the server's IP address, sender domain not verified in Brevo).

To turn email off again, empty `SMTP_HOST` and restart. Waiting emails are then marked skipped, not sent later.

### Turn on the Google Directory sync
Optional, off by default (ADR-027): SkillForge can read people from the Google directory instead of a CSV file. The
Google Workspace admin provides a service account JSON key with domain-wide delegation for the read-only directory
scope, and the email of an admin it acts as. Store the key outside the settings file and protect it:
```bash
mkdir -p /etc/skillforge/google
install -m 640 -o root -g skillforge directory-key.json /etc/skillforge/google/directory-key.json
```
(Docker: the folder `GOOGLE_KEY_HOST_DIR`, default `/etc/skillforge/google`, is mounted read-only; use the group of
`SKILLFORGE_GID`.) Then add to `/etc/skillforge/skillforge.env` (Docker: `deploy/.env.prod`), placeholders only:
```
GOOGLE_DIRECTORY_SYNC=true
GOOGLE_SERVICE_ACCOUNT_KEY_FILE=/etc/skillforge/google/directory-key.json
GOOGLE_DIRECTORY_ADMIN_EMAIL=directory.admin@yourcompany.com
GOOGLE_HOSTED_DOMAIN=yourcompany.com
```
and `systemctl restart skillforge-api skillforge-worker`. The worker log shows `Google Directory sync on`, and
**People → Directory sync** shows **On**. People missing from the directory are only listed unless you also set
`GOOGLE_DIRECTORY_OFFBOARD_MISSING=true`; leave it off until a Super Admin has checked a few previews. Every step,
check and failure message: [Optional integrations](optional-integrations.md#google-directory-sync) and
[runbook section 24](operations-runbook.md#24-google-directory-sync-optional).

### Turn on the resource tracker sync and tracker sign-in
Optional, off by default (ADR-033, ADR-034). The resource tracker runs on the same server. In production SkillForge
talks to it over a **Unix socket** that only the tracker can create, never over a TCP port and never through nginx
(a port could be taken by another program while the tracker restarts, and tracker sign-in sends passwords over it).
Before you start, the tracker owner must have merged the tracker changes in the
[resource tracker contract](resource-tracker-contract.md), set up the socket folder, and given you the integration
key (printed once by `node scripts/new-integration-key.js` on the tracker). The order of the steps across both apps, with
a check and a way back for each: [rollout plan](resource-tracker-rollout.md).

1. Let SkillForge open the tracker's socket. The tracker runs under pm2 as the user `nodejs`; its socket folder is
   made at every boot by `/etc/tmpfiles.d/resource-tracker.conf` with the line
   `d /run/resource-tracker 2750 nodejs skillforge -` (tracker `system_documentation.md` section 7; run
   `sudo systemd-tmpfiles --create /etc/tmpfiles.d/resource-tracker.conf` once). SkillForge's user must be in the
   group `skillforge` (it is, when installed as in this guide). Check:
   ```bash
   ls -ld /run/resource-tracker /run/resource-tracker/integration.sock
   # drwxr-s--- nodejs skillforge ... /run/resource-tracker
   # srw-rw---- nodejs skillforge ... /run/resource-tracker/integration.sock
   sudo -u skillforge curl -s -o /dev/null -w '%{http_code}\n' --unix-socket /run/resource-tracker/integration.sock \
     -H "X-Integration-Key: $KEY" "http://localhost/api/integration/v1/plan?from=2027-01-04&to=2027-01-10"
   # 200 = ready; 401 = wrong key; 404 = tracker changes not deployed yet; "Couldn't connect" = socket or group
   ```
   SkillForge refuses the socket if it or its folder can be written by every user.
2. Add to `/etc/skillforge/skillforge.env` (Docker: see the steps below), placeholders only:
   ```
   TRACKER_SOCKET_PATH=/run/resource-tracker/integration.sock
   TRACKER_API_KEY=rtk_xxxxxxxx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
   TRACKER_EMAIL_DOMAIN=equestsolutions.net
   TRACKER_SYNC=on
   #TRACKER_SIGN_IN=on
   ```
   **With Docker**: put `TRACKER_SYNC`, `TRACKER_SIGN_IN`, `TRACKER_API_KEY`, `TRACKER_EMAIL_DOMAIN` and
   `TRACKER_SOCKET_GID` (the host group id of the folder: `getent group skillforge | cut -d: -f3`) in
   `deploy/.env.prod`, and start with the extra file, which mounts the folder and adds that group to the API and
   worker containers:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml -f deploy/docker-compose.tracker.yml --env-file deploy/.env.prod up -d
   docker compose -f deploy/docker-compose.prod.yml -f deploy/docker-compose.tracker.yml --env-file deploy/.env.prod \
     exec worker node -e "require('net').connect('/run/resource-tracker/integration.sock').on('connect',()=>{console.log('ok');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(1)})"
   # ok = reachable; EACCES = group id wrong; ENOENT = tracker not running or folder not mounted
   ```
   Use the same two `-f` files for every later `docker compose` command. The folder, not the socket file, is
   mounted, because the tracker replaces the socket when it restarts.

   Plain `http://` in `TRACKER_BASE_URL` is refused in production (`https://` is allowed if SkillForge ever moves
   to another server). Then `systemctl restart skillforge-api skillforge-worker`. The worker log shows
   `resource tracker sync on`, and **Integrations → Resource tracker** shows **On** with a first run within a minute.
3. Before `TRACKER_SIGN_IN=on`: a Super Admin checks the matched people, and marks local (with a temporary password,
   in one step on the same page) every admin without a tracker account. **Keep at least one Super Admin local**: they
   can still sign in if the tracker is down; SkillForge refuses to make the last one non-local. Tracker sign-in also
   needs `TRACKER_SYNC=on`, because the sync is what notices leavers.
4. If the settings are incomplete while `TRACKER_SIGN_IN=on` (for example the key line was lost), sign-in **fails
   closed**: only local accounts and Super Admin break-glass work, the API logs an error at start-up, and the panel
   lists the problem. Fix the settings rather than turning sign-in off, which would bring back old SkillForge passwords.

The tracker's nginx should also refuse `/api/integration/` (the contract has the rule). Every setting, failure message
and how to turn it off: [Optional integrations](optional-integrations.md#resource-tracker-sync-and-sign-in) and
[runbook section 30](operations-runbook.md#30-resource-tracker-sync-and-sign-in-optional).

### Let webhooks reach other company systems
A Super Admin can make SkillForge send messages (webhooks) to other company systems, and give those systems API keys
to send project allocations to SkillForge (ADR-023). There is nothing to install. Two things may need you:

**1. Outgoing HTTPS from the server.** The worker connects to each receiving system's `https://` address on port 443
(or the port in the address). If the server's outgoing traffic is filtered, ask the network team to allow outgoing
HTTPS from the SkillForge server to those systems (the Super Admin knows the addresses). Check from the server:
`curl -sS -o /dev/null -w '%{http_code}\n' https://<receiver host>/` (any number means the connection works;
`Connection timed out` means a firewall). Incoming calls from the other systems come in through nginx on the normal
`https://<SERVER_NAME>/api/v1/integrations/...` address, so nothing changes there; if the server's incoming HTTPS is
limited to office networks, allow the other systems' addresses too.

**2. Receivers inside the company network.** For safety, SkillForge refuses to send webhooks to private addresses
(`10.x`, `172.16-31.x`, `192.168.x`, `127.0.0.1` and similar). If a receiving system is inside the network, list it in
`/etc/skillforge/skillforge.env` (Docker: `deploy/.env.prod`), comma-separated. Best: the host name together with
the address range it may point into, so the name cannot be turned towards another machine:
```
WEBHOOK_ALLOW_PRIVATE_HOSTS=hr.internal.example=10.20.0.0/16
```
Other forms: a range or address alone (`10.20.0.0/16`: any name pointing there is allowed), or a host name alone
(`hr.internal.example`: allowed only into `10.x`, `172.16-31.x`, `192.168.x` and `fc00::/7`, never `127.0.0.1`). A name
alone used to allow any address; if a receiver on another range (for example loopback) stopped after the update to
2026-12-21, add `name=range` for it.
then `systemctl restart skillforge-api skillforge-worker` (Docker: `docker compose ... up -d`). List only the systems
that need it. Cloud metadata, link-local and reserved addresses stay blocked whatever is listed. For private
receivers SkillForge keeps only the answer code, not the text of the answer. If the receiver uses a
certificate from a company certificate authority (setup without Docker), also add
`NODE_EXTRA_CA_CERTS=/etc/skillforge/company-ca.pem` (the CA file, readable by the `skillforge` user) and restart; with
Docker, ask the developers. More: [runbook section 19](operations-runbook.md#19-integration-api-and-webhooks).

### Virus scan of hand-in files (optional)
Off until you turn it on. When the company wants it, install the free ClamAV daemon on the server (`sudo apt-get
install -y clamav-daemon clamav-freshclam`, let it listen on `127.0.0.1:3310`), set `CLAMAV_HOST=127.0.0.1` in
`/etc/skillforge/skillforge.env` and `systemctl restart skillforge-api`. With Docker, turn on the commented-out
`clamav` service in `deploy/docker-compose.prod.yml` and set `CLAMAV_HOST=clamav`. It needs about 1.5 GB of memory and
outgoing HTTPS to `database.clamav.net`. Then every homework file is scanned before it is stored; if ClamAV stops,
people cannot add homework files until it is back (`/health` shows `"virusScanner":"down"`). Steps and the EICAR test:
[Optional integrations](optional-integrations.md#virus-scan-of-hand-in-files-clamav).

## Later: move to Docker
Plan it once the setup without Docker has run well for a while. Uploaded files stay in the same folder.

**Images without a registry.** The server builds the images itself from the source code of the version you run:
```bash
cd /opt/skillforge/build/<version> && deploy/docker/build-images.sh <version>
```
This needs internet access on the server (it downloads the base images and packages). Without internet access,
build on another Linux machine with the same CPU type, using `--save`, then copy the file and its `.sha256` file to the server and load it:
```bash
sha256sum -c skillforge-images-<version>.tar.gz.sha256
```
```bash
gunzip -c skillforge-images-<version>.tar.gz | docker load
```
Then follow [runbook section 9](operations-runbook.md#9-move-a-server-from-without-docker-to-docker).
The settings stay in `/opt/skillforge/deploy/.env.prod`, outside the build folder, so a new version never overwrites them.

**With Docker afterwards**
| Task | Command (from `/opt/skillforge`) |
|---|---|
| Update | Add any new settings to `deploy/.env.prod` first (Compose refuses to start without `CERT_SIGNING_SECRET`). Build the new version's images, set `IMAGE_TAG=<new version>` in `deploy/.env.prod`, then `docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate` and `... up -d` |
| Roll back | Set `IMAGE_TAG` back to the previous version, then `... up -d` (old images stay on the server) |
| Change the server name | Edit `SERVER_NAME` in `deploy/.env.prod`, then `... up -d` (certificate, DNS and Google steps as above) |
| First Super Admin or recovery | `docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate node dist/setup/setup-cli.js first-admin ...` with the same options as step 6 |
