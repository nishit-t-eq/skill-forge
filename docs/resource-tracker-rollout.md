# Rollout plan: resource tracker and SkillForge

How to bring the connection live from two separate code bases without risking either app.

**What keeps it safe**
- The apps share no code and no database. They meet only at one agreed connection, the
  [resource tracker contract](resource-tracker-contract.md). Either can be deployed or rolled back alone.
- SkillForge only **reads** from the tracker. It cannot change bookings, leave or people there.
- Both sides are off by default, so deploying the code changes nothing until someone switches it on.
- Turn on one thing at a time, check it, and only then go on. Every step below has a way back.
- If the tracker is down, SkillForge keeps its last data. If SkillForge is down, the tracker does not notice.

## Stage 1: one computer
Follow [the local test](../local-test/README.md). **Go on when** every check says `PASS`, the steps under "Try it yourself"
work, and Nishit agrees with what the Weekly Matrix shows.

## Stage 2: staging
Use staging copies of both apps, each with its own database, key and socket folder. Never point a staging app at a
production database, socket or key. Leave email off, or limited to test addresses. Do steps 1 to 7 below.
**Go on when** it has run for a week without a failed run you cannot explain, and three people's hours for one week
match between the two apps, one of them with leave and one who does not work 8 hours a day.

## Stage 3: production
First, merge the tracker's `staging` into `master` and deploy it as usual. Pick a quiet time. Then the same steps:

| # | Step | Check | Way back |
|---|---|---|---|
| 1 | Back up both databases | The files exist and a test restore works | |
| 2 | Deploy the tracker with the connection off | Tracker works as before | Previous tracker version |
| 3 | Deploy SkillForge with the connection off | Sign-in and Weekly Matrix work as before | [Runbook, section 5](operations-runbook.md#5-routine-deployment-and-rollback) |
| 4 | On the tracker: socket folder, key, `INTEGRATION_SOCKET`; restart | Tracker log: `SkillForge integration is listening` | Remove `INTEGRATION_SOCKET`, restart |
| 5 | On SkillForge: `TRACKER_SOCKET_PATH`, `TRACKER_API_KEY`, `TRACKER_EMAIL_DOMAIN`, `TRACKER_SYNC=on`; restart | **Integrations → Resource tracker** shows **On** and a first run | **Pause** on that page, or `TRACKER_SYNC=off` |
| 6 | Read the list of problems; fix emails that differ. Compare a few people by hand. If the first run was held back, approve it only when the numbers make sense | Hours match the tracker | As step 5 |
| 7 | After at least two calm days: mark one Super Admin and every admin without a tracker account as **local**, then `TRACKER_SIGN_IN=on` | A tracker password works; the local Super Admin can still sign in | See below |

Commands and settings for steps 4 to 7: [admin deployment guide](admin-deployment-guide.md#turn-on-the-resource-tracker-sync-and-tracker-sign-in).

**Way back from step 7.** `TRACKER_SIGN_IN=off` and a restart bring back SkillForge's own passwords, including old ones,
and people who never had one cannot sign in until an admin gives them a temporary password. Use it only when tracker
sign-in is really broken; a short tracker outage passes by itself, and the local Super Admin can sign in meanwhile.

## Changing either app later
- Change the contract first, then the tracker, then SkillForge. Additions are safe; a renamed or removed field needs a
  new contract version, and SkillForge stops reading rather than guess when the version differs.
- Before merging a change to the connection in either repository, run the local test with that branch checked out.
- Keep one named owner for each app, and tell the other before deploying a change to the connection.
