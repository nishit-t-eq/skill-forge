# Load test

Checks the API against the size the master spec plans for (100–200 employees, fewer than 20 people at once) and
the ADR-019 rule for summary tables: build them only when a report preview takes more than 2 seconds on its own.

Run it on a test database only, never on a production server: it signs in with the development login.

1. Build and load data (made-up people, `load.N@skillforge.test`):
   ```bash
   pnpm --filter @skillforge/api build
   ```
   ```bash
   cd apps/api && DATABASE_URL=mysql://skillforge:skillforge@127.0.0.1:3306/skillforge_test_load NODE_ENV=test node dist/db/migrate-cli.js && DATABASE_URL=mysql://skillforge:skillforge@127.0.0.1:3306/skillforge_test_load NODE_ENV=test node dist/seed/seed-cli.js --reset && DATABASE_URL=mysql://skillforge:skillforge@127.0.0.1:3306/skillforge_test_load NODE_ENV=test SKILLFORGE_FIXED_NOW=2026-12-16T10:00:00Z node dist/seed/seed-volume.js
   ```
   `seed-volume.js` takes `--people` (default 200) and `--days` (default 365).
2. Start the API on that database with `AUTH_DEV_LOGIN=true`, `AUTH_RATE_LIMIT_PER_MINUTE=100000`,
   `SKILLFORGE_FIXED_NOW=2026-12-16T10:00:00Z` and `PORT=3300` (plus the usual settings).
3. Run:
   ```bash
   node loadtest/run.mjs --base http://127.0.0.1:3300 --users 20 --seconds 60 --enrollments '{"load.1": ["<enrollment id>"]}'
   ```
   `--enrollments` lists each learner's own enrollment ids, so learners open their own courses.

The script first times each report preview alone (five runs), then runs 20 people at once with no pause between
requests (much heavier than real use) and prints the median, 95th percentile and slowest time for each route.

## Result 2026-12-22 (development container, API and MySQL on one machine)

Data: 214 people, 800 assignments, 1,760 enrollments, 3,576 attempts, 5,280 schedule blocks, 39,300 project-hour
rows, 131,000 audit entries.

| Report preview alone (median) | ms |
|---|---|
| Weekly matrix | 30 |
| Review queue, waiting | 250 |
| Employee progress (a year) | 101 |
| Bench utilization (a year) | 262 |
| Course effectiveness (a year) | 69 |
| Certificate register | 7 |
| Audit log (a year) | 131 |
| Integrity review (a year, added with ADR-028) | 95 |
| Activity (a year, by week, added with ADR-028) | 69 |

20 people at once for 60 seconds: 14,628 requests (about 244 a second), no errors; slowest 95th percentile
812 ms (bench utilization), learner course page 36 ms median. **The ADR-019 trigger is not hit**, so summary
tables stay off. The generated attempts carry no integrity events, so the integrity report's reason
step is light here; real flagged attempts have a few dozen events each. Run this again after a big change to reports or when the company grows past 500 people.
