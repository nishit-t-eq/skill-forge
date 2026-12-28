import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/**
 * A stand-in for the resource tracker's integration endpoints, built from docs/resource-tracker-contract.md
 * (contract version 1) and kept in step with it: `OK` names the person (section 4), the two 429 codes
 * (section 5), and the plan lists deleted people as inactive (section 3; tests put them in `data.people` with
 * `is_active: false`). Like the real tracker it leaves out people without a usable email (and the older record when
 * two share one) with their bookings and leave, sends an empty or 0 percentage as 100, answers 400 `BAD_RANGE` for
 * a bad range or more than 20,000 rows, and 400 `BAD_REQUEST` for an oversized or malformed password-check body.
 * Other values are passed through as the test wrote them, so a test can stand in for a tracker bug. Tests change `state` to make it slow, down, malformed, too large, rate limiting or
 * redirecting, and read `requests` to see what SkillForge sent. With `socketPath` it listens on a Unix socket,
 * as the real tracker does in production (section 1).
 */

export const FAKE_TRACKER_KEY = `rtk_0a1b2c3d_${'k'.repeat(43)}`;

export interface FakeTrackerAccount {
  password: string;
  active?: boolean;
  mustChange?: boolean;
  /** The tracker person id an `OK` answer names; default: the id of the person with this email in `data.people`, else 9000. */
  personId?: number;
}

export interface FakePlanData {
  timezone?: string;
  people: Record<string, unknown>[];
  projects: Record<string, unknown>[];
  allocations: Record<string, unknown>[];
  leaves: Record<string, unknown>[];
  holidays: Record<string, unknown>[];
}

export type FakeMode =
  | 'ok'
  | 'down' // 503
  | 'slow' // answers after `delayMs`
  | 'malformed' // not JSON
  | 'wrong-shape' // JSON that breaks the contract
  | 'huge' // larger than SkillForge's cap
  | 'redirect' // 302 to another host
  | 'rate-limited' // 429 RATE_LIMITED with Retry-After (the per-key or general limit)
  | 'email-limited' // 429 TOO_MANY_ATTEMPTS with Retry-After (the per-email sign-in limit)
  | 'key-refused' // 401
  | 'bad-request' // 400 (the contract says: a malformed request)
  | 'hang-up'; // closes the connection without an answer

export interface FakeRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage['headers'];
  body: string;
}

export async function startFakeTracker(initial: Partial<FakePlanData> = {}, options: { socketPath?: string } = {}) {
  const state = {
    mode: 'ok' as FakeMode,
    /** Mode for the password check only; falls back to `mode`. */
    passwordMode: null as FakeMode | null,
    delayMs: 0,
    /** Fail this many plan calls with 503 before answering normally. */
    failNext: 0,
    /** Answer for another range or contract version than asked (contract checks). */
    answerRange: null as { from: string; to: string } | null,
    contractVersion: 1,
    data: { people: [], projects: [], allocations: [], leaves: [], holidays: [], ...initial } as FakePlanData,
    accounts: new Map<string, FakeTrackerAccount>(),
    requests: [] as FakeRequest[],
  };
  const sockets = new Set<Socket>();

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  const answer = (mode: FakeMode, res: ServerResponse, req: IncomingMessage, ok: () => unknown) => {
    switch (mode) {
      case 'down':
        return send(res, 503, { success: false, message: 'down' });
      case 'malformed':
        return send(res, 200, '<html>not json</html>');
      case 'wrong-shape':
        return send(res, 200, { contract_version: 1, people: 'everyone' });
      case 'huge':
        return send(res, 200, `{"padding":"${'x'.repeat(11 * 1024 * 1024)}"}`);
      case 'redirect':
        return send(res, 302, '', { Location: 'https://elsewhere.example/steal' });
      case 'rate-limited':
        return send(res, 429, { success: false, code: 'RATE_LIMITED', message: 'Too many requests.' }, { 'Retry-After': '120' });
      case 'email-limited':
        return send(res, 429, { success: false, code: 'TOO_MANY_ATTEMPTS', message: 'Too many failed sign-ins.' }, { 'Retry-After': '600' });
      case 'key-refused':
        return send(res, 401, { success: false, code: 'INTEGRATION_KEY' });
      case 'bad-request':
        return send(res, 400, { success: false, code: 'BAD_REQUEST' });
      case 'hang-up':
        return req.socket.destroy();
      default:
        return send(res, 200, ok());
    }
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const body = Buffer.concat(chunks).toString('utf8');
      state.requests.push({ method: req.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
      const go = () => {
        if (req.headers['x-integration-key'] !== FAKE_TRACKER_KEY) return send(res, 401, { success: false, code: 'INTEGRATION_KEY' });
        if (req.method === 'GET' && url.pathname === '/api/integration/v1/plan') {
          if (state.failNext > 0) {
            state.failNext -= 1;
            return send(res, 503, { success: false });
          }
          const from = url.searchParams.get('from') ?? '';
          const to = url.searchParams.get('to') ?? '';
          const range = rangeProblem(from, to);
          if (range) return send(res, 400, { success: false, code: 'BAD_RANGE', message: range });
          const rows = plan(state.data, from, to);
          if ([rows.people, rows.allocations, rows.leaves, rows.holidays].some((l) => l.length > MAX_ROWS)) {
            return send(res, 400, { success: false, code: 'BAD_RANGE', message: `More than ${MAX_ROWS} rows. Ask for fewer days.` });
          }
          return answer(state.mode, res, req, () => ({ ...plan(state.data, from, to), contract_version: state.contractVersion, ...(state.answerRange ? { range: state.answerRange } : {}) }));
        }
        if (req.method === 'POST' && url.pathname === '/api/integration/v1/password-check') {
          const readBody = (): { email?: unknown; password?: unknown } | null => {
            try {
              return Buffer.byteLength(body) <= 4096 ? (JSON.parse(body) as { email?: unknown; password?: unknown }) : null;
            } catch {
              return null;
            }
          };
          const parsed = readBody();
          if (!parsed || typeof parsed.email !== 'string' || typeof parsed.password !== 'string' || !parsed.email || !parsed.password) {
            return send(res, 400, { success: false, code: 'BAD_REQUEST', message: 'Email and password are required.' });
          }
          return answer(state.passwordMode ?? state.mode, res, req, () => {
            const { email, password } = parsed as { email: string; password: string };
            const account = state.accounts.get(String(email).toLowerCase());
            if (!account || account.password !== password) return { result: 'WRONG' };
            if (account.active === false) return { result: 'INACTIVE' };
            if (account.mustChange) return { result: 'MUST_CHANGE' };
            const listed = state.data.people.find((p) => String(p.email).toLowerCase() === String(email).toLowerCase());
            return { result: 'OK', person_id: account.personId ?? (listed ? Number(listed.id) : 9000) };
          });
        }
        return send(res, 404, { success: false, code: 'NOT_FOUND' });
      };
      const delay = state.mode === 'slow' || state.passwordMode === 'slow' ? state.delayMs : 0;
      if (delay > 0) setTimeout(go, delay);
      else go();
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  if (options.socketPath) await new Promise<void>((resolve) => server.listen(options.socketPath, resolve));
  else await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = options.socketPath ? 0 : (server.address() as AddressInfo).port;
  return {
    state,
    port,
    baseUrl: `http://127.0.0.1:${port}/api`,
    socketPath: options.socketPath ?? null,
    planCalls: () => state.requests.filter((r) => r.path.endsWith('/plan')),
    passwordCalls: () => state.requests.filter((r) => r.path.endsWith('/password-check')),
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

const MAX_ROWS = 20_000;
const MAX_DAYS = 120;
const DAY_MS = 86_400_000;
const EMAIL = /^(?!\.)(?!.*\.\.)[a-z0-9_'+\-.]*[a-z0-9_+-]@([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/;

function dayOf(key: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return NaN;
  const ms = Date.parse(`${key}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(key) ? ms : NaN;
}

function rangeProblem(from: string, to: string): string | null {
  const days = (dayOf(to) - dayOf(from)) / DAY_MS + 1;
  if (Number.isNaN(days)) return 'from and to must be dates written YYYY-MM-DD.';
  if (days < 1) return 'to must not be before from.';
  if (days > MAX_DAYS) return `Ask for at most ${MAX_DAYS} days.`;
  return null;
}

/** As the tracker's listPeople: one entry per usable email, the active record when two share one. */
function listPeople(people: Record<string, unknown>[]) {
  const byEmail = new Map<string, Record<string, unknown>>();
  for (const p of people) {
    const email = String(p.email ?? '').trim().toLowerCase();
    if (email.length > 190 || !EMAIL.test(email)) continue;
    const prev = byEmail.get(email);
    if (prev && (prev.is_active || !p.is_active)) continue;
    byEmail.set(email, { ...p, email });
  }
  return [...byEmail.values()];
}

/** The plan answer for a range: bookings overlapping it, leave and holidays inside it. */
function plan(data: FakePlanData, from: string, to: string) {
  const people = listPeople(data.people);
  const listed = new Set(people.map((p) => p.id));
  const allocations = data.allocations
    .filter((a) => listed.has(a.resource_id) && String(a.start_date) <= to && String(a.end_date) >= from)
    // Empty counts as 100, as on the tracker's Bench Board.
    .map((a) => (a.allocation_percentage === null || a.allocation_percentage === 0 ? { ...a, allocation_percentage: 100 } : a));
  const booked = new Set(allocations.map((a) => a.project_id));
  return {
    contract_version: 1,
    generated_at: new Date().toISOString(),
    timezone: data.timezone ?? 'Asia/Kolkata',
    range: { from, to },
    change_marker: { audit_max_id: 100, holidays_count: data.holidays.length },
    people,
    projects: data.projects.filter((p) => booked.has(p.id)),
    allocations,
    leaves: data.leaves.filter((l) => listed.has(l.resource_id) && String(l.date) >= from && String(l.date) <= to),
    holidays: data.holidays.filter((h) => String(h.date) >= from && String(h.date) <= to),
  };
}

/** A tracker person with sensible defaults. */
export function trackerPerson(id: number, email: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    email,
    employee_id: null,
    full_name: email.split('@')[0],
    employment_model: 'Floating',
    daily_capacity_hours: 8,
    is_active: true,
    reporting_manager_email: null,
    ...extra,
  };
}

export function trackerProject(id: number, name: string, status = 'Active', extra: Record<string, unknown> = {}) {
  return { id, name, client_name: null, status, billing_type: 'BILLABLE', ...extra };
}

export function trackerBooking(id: number, resourceId: number, projectId: number, start: string, end: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    resource_id: resourceId,
    project_id: projectId,
    start_date: start,
    end_date: end,
    allocated_hours: null,
    allocation_percentage: 100,
    booking_status: 'CONFIRMED',
    hold_until: null,
    is_billable: true,
    ...extra,
  };
}
