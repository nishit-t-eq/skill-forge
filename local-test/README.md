# Test the resource tracker and SkillForge together on your computer

Starts both apps, connected, with made-up people. Works the same on Windows, Mac and Linux.
No Docker? Use [the same test without Docker](WITHOUT-DOCKER.md).

**Why it is safe**
- Your three code folders are only read, never changed. Settings files (`.env`) in them are not used.
- It makes its own databases inside Docker. It does not know or touch XAMPP, staging or production.
- The apps run without internet access, so no email can go out, whatever the settings say.
- Only your computer can open the pages. Every password and key is made up on the first start.
- `docker compose down --volumes` removes everything it made.

## 1. Install (once)
- **Git** and **Docker**: on Windows and Mac, Docker Desktop (on Windows keep "Use WSL 2" ticked; check Docker's licence
  terms, larger companies need a paid plan). On Linux, Docker Engine with the Compose plugin.
- Give Docker at least 6 GB of memory and 10 GB of free disk space.

Check:
```bash
docker compose version
```

## 2. Get the code
Put the three folders next to each other, with these names:
```
work/
  skill-forge/
  resource_tracker_backend/
  resource_tracker_frontend/
```
```bash
git clone -b staging https://github.com/equest-solutions/resource_tracker_backend.git
```
```bash
git clone -b staging https://github.com/equest-solutions/resource_tracker_frontend.git
```
```bash
git clone -b staging https://github.com/nishit-t-eq/skill-forge.git
```
Until the pull request "Connect SkillForge to the resource tracker" is merged into `staging`, use
`-b claude/resource-tracker-sync` for SkillForge.

Already have them? Run `git switch staging` and `git pull` in each. If they are somewhere else, copy `.env.example` in
this folder to `.env` and write the paths there.

## 3. Add the tracker's schema
The tracker's own setup does not create its main tables, so the kit takes them from a schema file: the
**structure only, no people**. Put one `.sql` file in `skill-forge/local-test/schema/`. Git ignores it.

To make the file from a tracker database (staging is best). It asks for the password:
```bash
mysqldump -u USER -p --no-data --result-file=tracker.sql DATABASE
```
In phpMyAdmin: **Export → Custom**, choose **Structure** only. The kit then runs any tracker updates
the file does not have yet.

If the file has people or other data in it, the kit refuses it and loads nothing.

## 4. Start
In `skill-forge/local-test`:
```bash
docker compose up -d
```
The first time downloads and builds everything, which takes several minutes. Then test the connection:
```bash
docker compose run --rm check
```
Every line should say `PASS`. The end shows the addresses and the password:

| | Address |
|---|---|
| Resource tracker | http://localhost:3100 |
| SkillForge | http://localhost:5180 |

## 5. Try it yourself
Sign in to both as `admin@skillforge.test`.
1. SkillForge → **Weekly Matrix**, next week: Priya is over-booked, Omar has a half-day leave, Nina is not in the tracker.
2. In the tracker, change a booking for next week or add a leave.
3. In SkillForge, **Integrations → Resource tracker → Sync now**, and look at the week again. It also syncs by itself
   every 5 minutes.
4. Sign out and sign in to SkillForge as `ravi@skillforge.test` with the same password.
5. Try an outage: `docker compose stop tracker-api`. The Weekly Matrix keeps its last data, and new sign-ins say the tracker cannot
   be reached. Then `docker compose start tracker-api`.

## Everyday commands
| To | Run |
|---|---|
| Stop, keep the data | `docker compose down` |
| Use newer code | `docker compose down`, `git pull` in the three folders, `docker compose up -d` |
| Start again from nothing (also after changing the schema file) | `docker compose down --volumes`, then `docker compose up -d` |
| See the password again | `docker compose run --rm check` |

## When something goes wrong
| You see | Do this |
|---|---|
| `service "setup" didn't complete successfully` | `docker compose logs setup`. The last lines start with `STOPPED:` and say what to do |
| `bind source path does not exist` | A code folder is missing or has another name: step 2 |
| `port is already allocated` | Another program uses the port. Copy `.env.example` to `.env`, change the port, `docker compose up -d` |
| `... is not running` from the check | `docker compose logs <that name>` |
| The schema file could not be loaded | Send the message (it holds no personal data) to the developers |
| Anything else odd | Start again from nothing (table above); it is quick and loses only test data |

This kit is for testing on one computer only. For staging and production follow the
[rollout plan](../docs/resource-tracker-rollout.md).
