#!/usr/bin/env node
// SkillForge load test (spec: 100–200 employees, fewer than 20 at once). No extra packages: Node 20+ only.
// Usage: node loadtest/run.mjs --base http://127.0.0.1:3300 [--users 20] [--seconds 60]
// Needs an API started with AUTH_DEV_LOGIN=true on a test database loaded with
// `pnpm seed:demo --reset` and `pnpm seed:volume` (see loadtest/README.md). Never point it at production.

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const BASE = arg('base', 'http://127.0.0.1:3300');
const USERS = Number(arg('users', 20));
const SECONDS = Number(arg('seconds', 60));
const DOMAIN = 'skillforge.test';
const RANGE = 'from=2026-01-01&to=2026-12-16';

async function login(local) {
  const res = await fetch(`${BASE}/api/v1/auth/dev-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `${local}@${DOMAIN}` }) });
  if (!res.ok) throw new Error(`Sign-in as ${local} failed: ${res.status} ${await res.text()}`);
  return (await res.json()).accessToken;
}

async function timed(token, path) {
  const t = performance.now();
  const res = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${token}` } });
  await res.arrayBuffer();
  return { ms: performance.now() - t, ok: res.ok, status: res.status };
}

const pct = (xs, p) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

const REPORTS = ['employee-progress', 'bench-utilization', 'course-effectiveness', 'certificate-register', 'audit-log', 'integrity-review', 'activity'];
const STAFF_PATHS = [
  '/api/v1/matrix/weekly?weekStart=2026-12-14',
  '/api/v1/reviews?filter=waiting',
  '/api/v1/reviews?filter=decided',
  ...REPORTS.map((r) => `/api/v1/reports/${r}?${RANGE}`),
];

async function main() {
  const lnd = await login('lnd');
  const managers = [await login('manager.eng'), await login('manager.sales')];
  const learners = [];
  // Each learner opens their own courses: --enrollments '{"load.1": ["<id>", ...], ...}'.
  const own = JSON.parse(arg('enrollments', '{}'));
  for (let i = 1; i <= Math.max(1, USERS - 4); i++) learners.push({ token: await login(`load.${i}`), ids: own[`load.${i}`] ?? [] });

  // 1. Each report preview alone, five times, for the ADR-019 trigger (preview over 2 seconds).
  console.log('\nReport previews, one at a time (L&D Admin, whole company, Jan 1 to Dec 16):');
  const single = {};
  for (const path of STAFF_PATHS) {
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push(await timed(lnd, path));
    if (runs.some((r) => !r.ok)) throw new Error(`${path} answered ${runs.find((r) => !r.ok).status}`);
    single[path] = runs.map((r) => r.ms);
  }
  for (const [path, ms] of Object.entries(single)) console.log(`  ${path.padEnd(70)} median ${pct(ms, 50).toFixed(0).padStart(5)} ms  max ${Math.max(...ms).toFixed(0).padStart(5)} ms`);

  // 2. USERS people at once for SECONDS: staff open reports, the matrix and the queue; learners open their courses.
  console.log(`\n${USERS} people at once for ${SECONDS} seconds:`);
  const deadline = Date.now() + SECONDS * 1000;
  const stats = new Map();
  const record = (key, r) => {
    const s = stats.get(key) ?? { ms: [], errors: 0 };
    s.ms.push(r.ms);
    if (!r.ok) s.errors++;
    stats.set(key, s);
  };
  const staff = [lnd, lnd, ...managers];
  const loops = [];
  for (let u = 0; u < USERS; u++) {
    const isStaff = u < staff.length;
    const learner = isStaff ? null : learners[(u - staff.length) % learners.length];
    const token = isStaff ? staff[u] : learner.token;
    loops.push(
      (async () => {
        let n = u;
        while (Date.now() < deadline) {
          let path;
          // Managers may not read the audit log (company-wide roles only), so they skip it.
          const paths = u < 2 ? STAFF_PATHS : STAFF_PATHS.filter((x) => !x.includes('audit-log'));
          if (isStaff) path = paths[n++ % paths.length];
          else path = learner.ids.length ? `/api/v1/my/enrollments/${learner.ids[n++ % learner.ids.length]}` : '/api/v1/auth/me';
          const key = path.replace(/\?.*$/, '').replace(/[0-9a-f-]{36}/g, ':id');
          record(key, await timed(token, path));
        }
      })(),
    );
  }
  await Promise.all(loops);
  let total = 0;
  let errors = 0;
  for (const [key, s] of [...stats.entries()].sort()) {
    total += s.ms.length;
    errors += s.errors;
    console.log(`  ${key.padEnd(48)} n=${String(s.ms.length).padStart(5)}  p50 ${pct(s.ms, 50).toFixed(0).padStart(5)} ms  p95 ${pct(s.ms, 95).toFixed(0).padStart(5)} ms  max ${Math.max(...s.ms).toFixed(0).padStart(5)} ms  errors ${s.errors}`);
  }
  console.log(`  total ${total} requests, ${(total / SECONDS).toFixed(1)} a second, ${errors} errors`);
  const slow = Object.entries(single).filter(([, ms]) => pct(ms, 50) > 2000);
  console.log(slow.length ? `\nADR-019 trigger hit: ${slow.map(([p]) => p).join(', ')}` : '\nADR-019 trigger not hit: every report preview took under 2 seconds on its own.');
  if (errors > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
