// The local test kit's one script (guide: README.md): `setup`, `run <app>`, `gateway`, `check`. Runs in the
// containers of compose.yml only. No packages of its own: mysql2 and bcrypt come from the tracker's install.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';

const TRACKER_DB = 'tracker_local';
const SKILLFORGE_DB = 'skillforge_local';
const DOMAIN = 'skillforge.test';
const SOCKET = '/run/resource-tracker/integration.sock';
const APPS = { 'tracker-api': 'src/integrationApp.js', 'tracker-web': 'next.config.ts', skillforge: 'apps/api/src/modules/integrations/tracker/tracker-client.ts' };
const TABLES = ['departments', 'resources', 'projects', 'allocations', 'resource_leaves'];

class Problem extends Error {}
const stop = (message) => {
  throw new Problem(message);
};
const say = (message) => console.log(`[local-test] ${message}`);
const port = (name) => Number(process.env[name]);
const url = (name) => `http://localhost:${port(name)}`;

// ---- Settings: made once, kept only in this kit's own volume ----
const STATE = '/state/settings.json';
function settings() {
  if (!fs.existsSync(STATE)) {
    const secret = () => randomBytes(32).toString('hex');
    // The form the tracker's scripts/new-integration-key.js makes.
    const key = `rtk_${randomBytes(4).toString('hex')}_${randomBytes(32).toString('base64url')}`;
    const s = { dbPassword: secret(), trackerJwt: secret(), skillforgeJwt: secret(), certificates: secret(), key, password: `Local-${randomBytes(5).toString('hex')}` };
    fs.writeFileSync(STATE, JSON.stringify(s), { mode: 0o600 });
  }
  return JSON.parse(fs.readFileSync(STATE, 'utf8'));
}

/** Every setting that could reach the outside is given here, empty, whatever the code's own defaults are. */
function environment(app, s) {
  const base = { PATH: process.env.PATH, HOME: '/tmp', TZ: 'UTC' };
  if (app === 'tracker-api') {
    return {
      ...base, NODE_ENV: 'development', PORT: '5000', DB_HOST: 'mysql', DB_PORT: '3306', DB_USER: 'tracker', DB_PASSWORD: s.dbPassword, DB_NAME: TRACKER_DB,
      JWT_SECRET: s.trackerJwt, FRONTEND_URL: url('TRACKER_WEB_PORT'), CORS_ORIGINS: url('TRACKER_WEB_PORT'),
      INTEGRATION_SOCKET: SOCKET, INTEGRATION_KEYS: `skillforge:${createHash('sha256').update(s.key).digest('hex')}`,
      SENDGRID_API_KEY: '', DIGEST_ENABLED: 'false', TIME_REMINDERS_ENABLED: 'false', LEAVE_EMAILS_ENABLED: 'false',
    };
  }
  if (app === 'tracker-web') return { ...base, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', NEXT_PUBLIC_API_URL: `${url('TRACKER_API_PORT')}/api` };
  if (app === 'skillforge-web') return { ...base, API_PROXY_TARGET: 'http://skillforge-api:3000' };
  return {
    ...base, NODE_ENV: 'development', PORT: '3000', DATABASE_URL: `mysql://skillforge:${s.dbPassword}@mysql:3306/${SKILLFORGE_DB}?allowPublicKeyRetrieval=true`,
    REDIS_URL: 'redis://redis:6379', JWT_SECRET: s.skillforgeJwt, CERT_SIGNING_SECRET: s.certificates, APP_BASE_URL: url('SKILLFORGE_PORT'), COOKIE_SECURE: 'false',
    FILE_STORAGE_DIR: '/files', AUTH_PASSWORD_LOGIN: 'true', AUTH_DEV_LOGIN: 'false', SMTP_HOST: '',
    TRACKER_SYNC: 'on', TRACKER_SIGN_IN: 'on', TRACKER_SOCKET_PATH: SOCKET, TRACKER_API_KEY: s.key, TRACKER_EMAIL_DOMAIN: DOMAIN,
  };
}

// ---- Setup ----
const SKIP = new Set(['node_modules', '.git', '.next', 'dist', '.10x', '.claude', '.data', 'coverage', 'test-results', 'playwright-report', 'release', 'local-test']);
const wanted = (name) => !SKIP.has(name) && !(name.startsWith('.env') && !name.endsWith('.example')) && !name.endsWith('.log');

function fingerprint(dir) {
  const hash = createHash('sha256');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!wanted(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) hash.update(`${path.relative(dir, p)}\0`).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

function command(cwd, env, ...args) {
  const r = spawnSync(args[0], args.slice(1), { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) stop(`"${args.join(' ')}" failed in ${cwd}:\n${`${r.stdout ?? ''}\n${r.stderr ?? ''}\n${r.error?.message ?? ''}`.trim().slice(-3000)}`);
  return r.stdout;
}

function prepareCode(app, build, extra) {
  const from = `/src/${app}`;
  const to = `/work/${app}`;
  if (!fs.existsSync(path.join(from, APPS[app]))) {
    stop(`The ${app} folder has no ${APPS[app]}. Check that the folder is the right repository and on the right branch (guide, step 2).`);
  }
  const mark = `/state/${app}.built`;
  const now = createHash('sha256').update(fingerprint(from)).update(extra).digest('hex');
  if (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === now) return say(`${app}: unchanged, not built again`);
  say(`${app}: copying the code, installing packages and building ...`);
  fs.rmSync(mark, { force: true });
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true, filter: (p) => p === from || wanted(path.basename(p)) });
  build(to);
  fs.writeFileSync(mark, now);
}

/** Splits SQL into statements; knows quotes, comments and the DELIMITER lines mysqldump writes around triggers. */
export function statements(sql) {
  const out = [];
  let delimiter = ';';
  let from = 0;
  let i = 0;
  const push = (end) => {
    const s = sql.slice(from, end).trim();
    if (s.replace(/\/\*(?!!)[\s\S]*?\*\/|^\s*(--( .*)?|#.*)$/gm, '').trim()) out.push(s);
  };
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i += 1; i < sql.length && sql[i] !== c; i += 1) if (sql[i] === '\\' && c !== '`') i += 1;
      i += 1;
    } else if (c === '#' || (c === '-' && /^--(\s|$)/.test(sql.slice(i, i + 3)))) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
    } else if (c === '/' && sql[i + 1] === '*' && sql[i + 2] !== '!') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if ((i === 0 || sql[i - 1] === '\n') && /^delimiter\s/i.test(sql.slice(i, i + 10))) {
      push(i);
      const end = sql.indexOf('\n', i);
      delimiter = sql.slice(i + 9, end < 0 ? undefined : end).trim();
      i = from = end < 0 ? sql.length : end + 1;
    } else if (sql.startsWith(delimiter, i)) {
      push(i);
      i += delimiter.length;
      from = i;
    } else i += 1;
  }
  push(sql.length);
  return out;
}

/** The text of a schema file. PowerShell's `>` writes UTF-16. */
export function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  return bytes.toString('utf8').replace(/^\uFEFF/, '');
}

/** Keeps the structure only. Refuses a file with people's data in it, and drops lines that name another database. */
export function structureOnly(sql) {
  const list = statements(sql.replace(/\r\n/g, '\n').replace(/^\/\*M?!999999\\- enable the sandbox mode \*\/ *\n?/, ''));
  const bare = (s) => s.replace(/^(\s*(--( .*)?|#.*)\n|\s*\/\*(?!!)[\s\S]*?\*\/)*/, '').trim();
  const data = new Set();
  const keep = [];
  for (const raw of list) {
    const s = bare(raw);
    const into = /^(?:insert|replace)\s+(?:ignore\s+)?into\s+(?:`?\w+`?\.)?`?(\w+)`?/i.exec(s);
    if (into && into[1].toLowerCase() !== 'migrations') data.add(into[1]);
    if (/^(create\s+(database|schema)|drop\s+(database|schema)|use\s|create\s+user|grant\s|flush\s|lock\s+tables|unlock\s+tables|change\s|start\s+transaction|commit)/i.test(s)) continue;
    if (/^\/\*!\d+\s+(create|drop)\s+(database|schema)/i.test(s) || /@@global|sql_log_bin/i.test(s)) continue;
    keep.push(s.replace(/\s*DEFINER\s*=\s*(`[^`]*`|'[^']*'|\w+)@(`[^`]*`|'[^']*'|\w+)/gi, '').replace(/utf8mb4_uca1400_\w+/gi, 'utf8mb4_unicode_ci'));
  }
  if (data.size) {
    stop(`The schema file has data in it (${[...data].slice(0, 6).join(', ')}). For safety this kit takes the structure only. Make the file again as in step 3 of the guide.`);
  }
  return keep;
}

async function retry(what) {
  for (let i = 0; ; i += 1) {
    try {
      return await what();
    } catch (err) {
      if (i >= 20) throw err;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

const ALREADY_THERE = new Set(['ER_TABLE_EXISTS_ERROR', 'ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME', 'ER_CANT_DROP_FIELD_OR_KEY', 'ER_FK_DUP_NAME', 'ER_DUP_CONSTRAINT_NAME', 'ER_TRG_ALREADY_EXISTS', 'ER_DUP_ENTRY', 'ER_BAD_FIELD_ERROR']);

/** The tables from the schema file, once. `loaded` is set last, so a failed load starts again from nothing. */
async function trackerDatabase(root, mysql, s) {
  const mark = '/state/schema.loaded';
  if (!fs.existsSync(mark)) {
    const files = fs.readdirSync('/schema').filter((f) => f.toLowerCase().endsWith('.sql'));
    if (files.length !== 1) stop(files.length ? `local-test/schema has ${files.length} .sql files; keep one.` : 'Put the tracker\'s schema file (.sql) in local-test/schema (guide, step 3).');
    const list = structureOnly(decode(fs.readFileSync(`/schema/${files[0]}`)));
    await root.query(`DROP DATABASE IF EXISTS ${TRACKER_DB}`);
    await root.query(`CREATE DATABASE ${TRACKER_DB} CHARACTER SET utf8mb4`);
    const db = await mysql.createConnection({ host: 'mysql', user: 'tracker', password: s.dbPassword, database: TRACKER_DB });
    try {
      await db.query("SET FOREIGN_KEY_CHECKS = 0, sql_mode = ''");
      for (const q of list) {
        await db.query(q).catch((err) => stop(`The schema file could not be loaded: ${err.message}\nIn: ${q.slice(0, 200)}`));
      }
      const [rows] = await db.query('SELECT LOWER(table_name) AS name FROM information_schema.tables WHERE table_schema = ?', [TRACKER_DB]);
      const names = new Set(rows.map((r) => r.name));
      const missing = TABLES.filter((t) => !names.has(t));
      if (missing.length) stop(`The schema file has no table ${missing.join(', ')}. Is it the tracker's database?`);
      const [done] = names.has('migrations') ? await db.query('SELECT COUNT(*) AS n FROM migrations') : [[{ n: 0 }]];
      if (!Number(done[0].n)) await catchUp(db);
    } finally {
      await db.end();
    }
    fs.writeFileSync(mark, files[0]);
    say(`tracker database: tables loaded from ${files[0]}`);
  }
  command('/tmp', environment('tracker-api', s), 'node', '/work/tracker-api/src/migrate.js');
  say('tracker database: up to date');
}

/** The file does not say which updates it already has: run each one and pass over what is already there. */
async function catchUp(db) {
  await db.query('CREATE TABLE IF NOT EXISTS migrations (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(255) UNIQUE NOT NULL, executed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)');
  const dir = '/work/tracker-api/src/migrations';
  let passed = 0;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const q of statements(fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n'))) {
      await db.query(q).catch((err) => {
        if (!ALREADY_THERE.has(err.code)) stop(`Tracker update ${file} failed: ${err.message}`);
        passed += 1;
      });
    }
    await db.query('INSERT IGNORE INTO migrations (name) VALUES (?)', [file]);
  }
  say(`tracker database: the file does not list its updates, so all were run (${passed} steps were already there)`);
}

/** Adds one row; a required column this kit does not know gets a harmless value. */
async function insert(db, table, row) {
  const [columns] = await db.query(`SHOW COLUMNS FROM ${table}`);
  const names = new Set(columns.map((c) => c.Field));
  const values = Object.fromEntries(Object.entries(row).filter(([k]) => names.has(k)));
  for (const c of columns) {
    if (c.Field in values || c.Null === 'YES' || c.Default !== null || /auto_increment|DEFAULT_GENERATED/i.test(c.Extra)) continue;
    const choice = /^enum\('([^']*)'/i.exec(c.Type);
    values[c.Field] = choice ? choice[1] : /int|decimal|float|double|bit/i.test(c.Type) ? 0 : /date|time/i.test(c.Type) ? '2026-01-01' : '';
  }
  const [r] = await db.query(`INSERT INTO ${table} SET ?`, [values]);
  return r.insertId;
}

export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Monday of next week, so the test does not depend on the day it runs. */
export const nextMonday = (now = new Date()) => {
  const today = now.toISOString().slice(0, 10);
  return addDays(today, 7 - ((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
};

/** The same made-up people as SkillForge's demo data. Nina is left out on purpose: "Not in the resource tracker". */
async function trackerPeople(mysql, s) {
  const mark = '/state/people.json';
  if (fs.existsSync(mark)) return;
  const require = createRequire('/work/tracker-api/package.json');
  const hash = await require('bcrypt').hash(s.password, 12);
  const db = await mysql.createConnection({ host: 'mysql', user: 'tracker', password: s.dbPassword, database: TRACKER_DB });
  try {
    for (const t of ['allocations', 'resource_leaves', 'projects']) await db.query(`DELETE FROM ${t}`);
    await db.query('DELETE FROM resources WHERE email LIKE ?', [`%@${DOMAIN}`]);
    const id = {};
    const people = [
      ['admin', 'Vera Kovac', 'ADMIN', 8], ['lnd', 'Helena Brooks', 'RESOURCE', 8], ['auditor', 'Gita Rao', 'RESOURCE', 8], ['manager.eng', 'Marcus Reid', 'RESOURCE', 8],
      ['manager.sales', 'Daniela Cruz', 'RESOURCE', 8], ['ravi', 'Ravi Kumar Shah', 'RESOURCE', 6], ['priya', 'Priya Mehra Desai', 'RESOURCE', 8], ['tomas', 'Tomas Lindqvist', 'RESOURCE', 8],
      ['kiran', 'Kiran Joshi', 'RESOURCE', 8], ['omar', 'Omar Faruk', 'RESOURCE', 8], ['sofia', 'Sofia Rossi', 'RESOURCE', 8], ['liam', 'Liam Oconnor', 'RESOURCE', 8],
    ];
    for (const [who, name, role, hours] of people) {
      id[who] = await insert(db, 'resources', { full_name: name, email: `${who}@${DOMAIN}`, password_hash: hash, role, employment_model: 'Dedicated', daily_capacity_hours: hours, is_active: 1, must_change_password: 0, department_id: null });
    }
    const project = {};
    for (const name of ['Atlas', 'Beacon']) project[name] = await insert(db, 'projects', { project_name: name, client_name: 'Northwind', project_status: 'Active' });
    const monday = nextMonday();
    const book = (who, name, percent, first = monday, last = addDays(monday, 4)) =>
      insert(db, 'allocations', { resource_id: id[who], project_id: project[name], allocation_percentage: percent, allocated_hours: (percent / 100) * 8, start_date: first, end_date: last, booking_status: 'CONFIRMED' });
    await book('ravi', 'Atlas', 50);
    await book('priya', 'Atlas', 75);
    await book('priya', 'Beacon', 50);
    await book('omar', 'Beacon', 100);
    await insert(db, 'resource_leaves', { resource_id: id.omar, leave_date: addDays(monday, 2), leave_type: 'HALF_DAY', status: 'APPROVED' });
    fs.writeFileSync(mark, JSON.stringify({ monday, ravi: id.ravi, atlas: project.Atlas }));
  } finally {
    await db.end();
  }
  say('tracker: made-up people, projects and bookings added');
}

async function setup() {
  const s = settings();
  prepareCode('tracker-api', (dir) => command(dir, {}, 'npm', 'ci', '--no-audit', '--no-fund'), '');
  prepareCode('tracker-web', (dir) => {
    command(dir, {}, 'npm', 'ci', '--no-audit', '--no-fund');
    command(dir, { NEXT_TELEMETRY_DISABLED: '1', NEXT_PUBLIC_API_URL: `${url('TRACKER_API_PORT')}/api` }, 'npm', 'run', 'build');
  }, url('TRACKER_API_PORT'));
  prepareCode('skillforge', (dir) => {
    command(dir, { CI: 'true' }, 'npx', '-y', 'pnpm@10', 'install', '--frozen-lockfile');
    command(dir, { CI: 'true' }, 'npx', '-y', 'pnpm@10', 'build');
  }, '');

  const mysql = createRequire('/work/tracker-api/package.json')('mysql2/promise');
  const root = await retry(() => mysql.createConnection({ host: 'mysql', user: 'root', password: 'local-test-only', allowPublicKeyRetrieval: true }));
  try {
    await root.query(`CREATE DATABASE IF NOT EXISTS ${SKILLFORGE_DB} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    for (const [user, db, plugin] of [['tracker', TRACKER_DB, 'mysql_native_password'], ['skillforge', SKILLFORGE_DB, 'caching_sha2_password']]) {
      await root.query(`CREATE USER IF NOT EXISTS '${user}'@'%'`);
      await root.query(`ALTER USER '${user}'@'%' IDENTIFIED WITH ${plugin} BY '${s.dbPassword}'`);
      await root.query(`GRANT ALL ON ${db}.* TO '${user}'@'%'`);
    }
    await trackerDatabase(root, mysql, s);
  } finally {
    await root.end();
  }
  await trackerPeople(mysql, s);
  const api = '/work/skillforge/apps/api';
  command(api, environment('skillforge-api', s), 'node', 'dist/db/migrate-cli.js');
  if (!fs.existsSync('/state/skillforge.seeded')) {
    command(api, environment('skillforge-api', s), 'node', 'dist/seed/seed-cli.js', '--reset');
    fs.writeFileSync('/state/skillforge.seeded', '');
  }
  say('SkillForge database: up to date, demo data in place');
  fs.chmodSync('/run/resource-tracker', 0o2750);
  for (const dir of ['/run/resource-tracker', '/files', '/state']) command('/', {}, 'chown', '-R', 'node:node', dir);
  welcome(s);
}

function welcome(s) {
  say(`ready.
  Resource tracker   ${url('TRACKER_WEB_PORT')}
  SkillForge         ${url('SKILLFORGE_PORT')}
  Sign in to both as admin@${DOMAIN} (or lnd@, manager.eng@, ravi@, priya@, omar@ ...)
  Password           ${s.password}   (made up, for this test only)`);
}

// ---- Running the apps ----
function run(app) {
  const programs = {
    'tracker-api': ['/tmp', 'node', '/work/tracker-api/src/server.js'],
    'tracker-web': ['/work/tracker-web', 'node', 'node_modules/next/dist/bin/next', 'start', '-p', '3000'],
    'skillforge-api': ['/work/skillforge/apps/api', 'node', 'dist/main.js'],
    'skillforge-worker': ['/work/skillforge/apps/api', 'node', 'dist/worker.js'],
    'skillforge-web': ['/work/skillforge/apps/web', 'node', 'node_modules/vite/bin/vite.js', 'preview', '--configLoader', 'runner', '--host', '0.0.0.0', '--port', '5173', '--strictPort'],
  };
  const [cwd, ...args] = programs[app] ?? stop(`Unknown app ${app}`);
  const child = spawn(args[0], args.slice(1), { cwd, env: environment(app, settings()), stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
  child.on('exit', (code) => process.exit(code ?? 0));
}

function gateway() {
  for (const [from, host, to] of [[3100, 'tracker-web', 3000], [5100, 'tracker-api', 5000], [5180, 'skillforge-web', 5173]]) {
    net.createServer((client) => {
      const server = net.connect(to, host);
      const end = () => (client.destroy(), server.destroy());
      client.on('error', end).on('close', end).pipe(server);
      server.on('error', end).on('close', end).pipe(client);
    }).listen(from);
  }
}

// ---- Checks ----
function call(target, { method = 'GET', body, token } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: 'localhost', ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const req = http.request(target, { method, headers, timeout: 15_000 }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // A page, not data.
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 15 seconds'))).on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const canReach = (host) =>
  new Promise((resolve) => {
    const c = net.connect({ host, port: 443, timeout: 4000 });
    c.on('connect', () => (c.destroy(), resolve(true))).on('error', () => resolve(false)).on('timeout', () => (c.destroy(), resolve(false)));
  });

async function check() {
  if (!fs.existsSync('/state/people.json')) stop('Nothing is set up yet. Start with: docker compose up -d');
  const s = settings();
  const { monday, ravi, atlas } = JSON.parse(fs.readFileSync('/state/people.json', 'utf8'));
  const tracker = 'http://tracker-api:5000/api';
  const skillforge = 'http://skillforge-api:3000/api/v1';
  let failed = 0;
  const test = async (name, what) => {
    let result;
    try {
      result = await what();
    } catch (err) {
      result = err.message;
    }
    if (result !== true) failed += 1;
    console.log(result === true ? `PASS  ${name}` : `FAIL  ${name}\n      ${result}`);
  };
  const is = (answer, status) => answer.status === status || `answered ${answer.status}, expected ${status}: ${JSON.stringify(answer.json)?.slice(0, 300)}`;
  await Promise.all(['tracker-api:5000', 'tracker-web:3000', 'skillforge-api:3000/health', 'skillforge-web:5173'].map((app) =>
    retry(() => call(`http://${app}`)).catch(() => stop(`${app.split(':')[0]} is not running. Its log says why: docker compose logs ${app.split(':')[0]}`))));

  await test('The apps cannot reach the internet', async () => !(await canReach('1.1.1.1')) || 'a connection to the internet worked; check the "private" network in compose.yml');
  await test('The tracker website answers', async () => is(await call('http://tracker-web:3000/'), 200));
  await test('The SkillForge website answers', async () => is(await call('http://skillforge-web:5173/'), 200));
  await test('SkillForge reaches its database, Redis and files', async () => is(await call('http://skillforge-api:3000/health'), 200));
  await test('The connection between the apps is not on the tracker\'s public address', async () => is(await call(`${tracker}/integration/v1/plan?from=${monday}&to=${monday}`), 404));
  let trackerToken;
  await test('An admin signs in to the tracker', async () => {
    const r = await call(`${tracker}/auth/login`, { method: 'POST', body: { email: `admin@${DOMAIN}`, password: s.password } });
    trackerToken = r.json?.token ?? r.json?.data?.token;
    return is(r, 200);
  });
  await test('The tracker refuses the same project twice on one day', async () =>
    is(await call(`${tracker}/allocations`, { method: 'POST', token: trackerToken, body: { resource_id: ravi, project_id: atlas, allocation_percentage: 25, allocated_hours: 2, start_date: monday, end_date: monday } }), 409));
  const signIn = (who, password) => call(`${skillforge}/auth/password-login`, { method: 'POST', body: { email: `${who}@${DOMAIN}`, password } });
  await test('SkillForge refuses a wrong tracker password', async () => is(await signIn('lnd', 'not-the-password'), 401));
  await test('Someone signs in to SkillForge with their tracker password', async () => is(await signIn('lnd', s.password), 200));
  let token;
  await test('An admin signs in to SkillForge with the tracker password', async () => {
    const r = await signIn('admin', s.password);
    token = r.json?.accessToken;
    return is(r, 200);
  });
  await test('SkillForge reads the plan from the tracker', async () => {
    let started;
    for (let i = 0; i < 20; i += 1) {
      started = await call(`${skillforge}/tracker-sync/sync-now`, { method: 'POST', token, body: {} });
      if (started.status !== 409) break; // 409: the scheduled run is still going
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (started.status !== 202) return is(started, 202);
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      const last = (await call(`${skillforge}/tracker-sync`, { token })).json?.runs?.find((r) => r.id === started.json.runId);
      if (last && last.status !== 'RUNNING') return last.status === 'SUCCEEDED' || `the run ended as ${last.status}: ${last.error ?? last.brakeKind ?? ''}`;
    }
    return 'the run did not end within 40 seconds';
  });
  const week = await call(`${skillforge}/matrix/weekly?weekStart=${monday}`, { token }).catch(() => null);
  const row = (who) => week?.json?.rows?.find((r) => r.user.email === `${who}@${DOMAIN}` || (r.user.fullName ?? r.user.name ?? '').toLowerCase().startsWith(who));
  const days = { ravi: 3, priya: 10, omar: 8 };
  for (const [who, name, detail] of [['ravi', 'Half of a 6-hour day shows as 3 hours', (h) => h % days.ravi === 0], ['priya', 'An over-booked person shows as over-booked', (h, r) => h % days.priya === 0 && r.summary.overbookedHours > 0], ['omar', 'Half-day leave takes half of a booked day', (h) => h % days.omar === 4]]) {
    await test(name, async () => {
      const r = row(who);
      if (!r) return `${who} is not on the Weekly Matrix for ${monday}`;
      return (r.summary.deployedHours > 0 && detail(r.summary.deployedHours, r)) || `${who}: ${JSON.stringify(r.summary)}`;
    });
  }
  await test('Someone missing from the tracker is marked', async () => row('nina')?.workMissing === 'NOT_IN_TRACKER' || JSON.stringify(row('nina')?.workMissing));
  console.log(failed ? `\n${failed} check(s) failed. See "When something goes wrong" in the guide.` : `\nEverything works. In SkillForge open the week of ${monday} in the Weekly Matrix.`);
  welcome(s);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && path.basename(process.argv[1]) === 'kit.mjs') {
  try {
    const [what, app] = process.argv.slice(2);
    await ({ setup, run: () => run(app), gateway, check })[what]();
  } catch (err) {
    console.error(err instanceof Problem ? `\nSTOPPED: ${err.message}\n` : err);
    process.exit(1);
  }
}
