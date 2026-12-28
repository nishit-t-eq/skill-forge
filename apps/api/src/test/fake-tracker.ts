import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/**
 * A stand-in for the resource tracker's integration endpoints, built from docs/resource-tracker-contract.md
 * (contract version 1). Tests change `state` to make it slow, down, malformed, too large, rate limiting or
 * redirecting, and read `requests` to see what SkillForge sent.
 */

export const FAKE_TRACKER_KEY = `rtk_0a1b2c3d_${'k'.repeat(43)}`;

export interface FakeTrackerAccount {
  password: string;
  active?: boolean;
  mustChange?: boolean;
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
  | 'rate-limited' // 429 with Retry-After
  | 'key-refused' // 401
  | 'hang-up'; // closes the connection without an answer

export interface FakeRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage['headers'];
  body: string;
}

export async function startFakeTracker(initial: Partial<FakePlanData> = {}) {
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
        return send(res, 429, { success: false, code: 'RATE_LIMITED' }, { 'Retry-After': '120' });
      case 'key-refused':
        return send(res, 401, { success: false, code: 'INTEGRATION_KEY' });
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
          return answer(state.mode, res, req, () => ({ ...plan(state.data, from, to), contract_version: state.contractVersion, ...(state.answerRange ? { range: state.answerRange } : {}) }));
        }
        if (req.method === 'POST' && url.pathname === '/api/integration/v1/password-check') {
          return answer(state.passwordMode ?? state.mode, res, req, () => {
            const { email, password } = JSON.parse(body) as { email: string; password: string };
            const account = state.accounts.get(String(email).toLowerCase());
            if (!account || account.password !== password) return { result: 'WRONG' };
            if (account.active === false) return { result: 'INACTIVE' };
            if (account.mustChange) return { result: 'MUST_CHANGE' };
            return { result: 'OK' };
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    state,
    port,
    baseUrl: `http://127.0.0.1:${port}/api`,
    planCalls: () => state.requests.filter((r) => r.path.endsWith('/plan')),
    passwordCalls: () => state.requests.filter((r) => r.path.endsWith('/password-check')),
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

/** The plan answer for a range: bookings overlapping it, leave and holidays inside it. */
function plan(data: FakePlanData, from: string, to: string) {
  const listed = new Set(data.people.map((p) => p.id));
  const allocations = data.allocations.filter((a) => listed.has(a.resource_id) && String(a.start_date) <= to && String(a.end_date) >= from);
  const booked = new Set(allocations.map((a) => a.project_id));
  return {
    contract_version: 1,
    generated_at: new Date().toISOString(),
    timezone: data.timezone ?? 'Asia/Kolkata',
    range: { from, to },
    change_marker: { audit_max_id: 100, holidays_count: data.holidays.length },
    people: data.people,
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
