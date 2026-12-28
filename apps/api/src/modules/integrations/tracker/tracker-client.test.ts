import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_TRACKER_KEY, startFakeTracker, trackerPerson } from '../../../test/fake-tracker';
import { loadConfig } from '../../../config/config';
import { CircuitBreaker, retryAfterMs, TrackerClient, TrackerError } from './tracker-client';
import { baseUrlProblem, parseStatusList, SOCKET_BASE_URL, trackerSettings, trackerSettingsView } from './tracker-settings';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FROM = '2027-01-25';
const TO = '2027-01-31';

describe('TrackerClient against a fake tracker', () => {
  let tracker: Awaited<ReturnType<typeof startFakeTracker>>;
  const waits: number[] = [];
  const client = (extra: Partial<ConstructorParameters<typeof TrackerClient>[0]> = {}) =>
    new TrackerClient({
      baseUrl: tracker.baseUrl,
      apiKey: FAKE_TRACKER_KEY,
      timeoutMs: 400,
      signInTimeoutMs: 300,
      retries: 2,
      maxResponseBytes: 10 * 1024 * 1024,
      sleep: async (ms) => {
        waits.push(ms);
      },
      ...extra,
    });
  const failure = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      return err as TrackerError;
    }
    throw new Error('expected the call to fail');
  };

  beforeAll(async () => {
    tracker = await startFakeTracker({ people: [trackerPerson(1, 'asha@equestsolutions.net')] });
  });
  afterAll(() => tracker.close());
  beforeEach(() => {
    tracker.state.mode = 'ok';
    tracker.state.passwordMode = null;
    tracker.state.failNext = 0;
    tracker.state.requests.length = 0;
    tracker.state.accounts.clear();
    waits.length = 0;
  });

  it('reads the plan with the key in X-Integration-Key, as JSON, without an Origin', async () => {
    const plan = await client().getPlan(FROM, TO);
    expect(plan.people.map((p) => p.email)).toEqual(['asha@equestsolutions.net']);
    const req = tracker.planCalls()[0]!;
    expect(req.query).toEqual({ from: FROM, to: TO });
    expect(req.headers['x-integration-key']).toBe(FAKE_TRACKER_KEY);
    expect(req.headers.authorization).toBeUndefined();
    expect(req.headers.origin).toBeUndefined();
  });

  it('retries a down tracker with backoff, then gives up as unavailable', async () => {
    tracker.state.mode = 'down';
    const err = await failure(client().getPlan(FROM, TO));
    expect(err).toBeInstanceOf(TrackerError);
    expect(err.kind).toBe('unavailable');
    expect(tracker.planCalls()).toHaveLength(3);
    expect(waits).toEqual([1000, 3000]);
  });

  it('succeeds when the tracker comes back during the retries', async () => {
    tracker.state.failNext = 2;
    await expect(client().getPlan(FROM, TO)).resolves.toMatchObject({ range: { from: FROM, to: TO } });
    expect(tracker.planCalls()).toHaveLength(3);
  });

  it('times out a slow tracker', async () => {
    tracker.state.mode = 'slow';
    tracker.state.delayMs = 1500;
    const err = await failure(client({ retries: 0 }).getPlan(FROM, TO));
    expect(err.kind).toBe('unavailable');
    expect(err.message).toContain('did not answer');
  });

  it('treats a dropped connection as unavailable', async () => {
    tracker.state.mode = 'hang-up';
    expect((await failure(client({ retries: 0 }).getPlan(FROM, TO))).kind).toBe('unavailable');
  });

  it('refuses an answer that is not JSON, or does not match the contract, without retrying', async () => {
    tracker.state.mode = 'malformed';
    expect((await failure(client().getPlan(FROM, TO))).kind).toBe('invalid_response');
    tracker.state.mode = 'wrong-shape';
    const err = await failure(client().getPlan(FROM, TO));
    expect(err.kind).toBe('invalid_response');
    expect(err.message).toContain('does not match the contract');
    expect(tracker.planCalls()).toHaveLength(2);
  });

  it('refuses an answer larger than the cap', async () => {
    tracker.state.mode = 'huge';
    const err = await failure(client().getPlan(FROM, TO));
    expect(err.kind).toBe('invalid_response');
    expect(err.message).toContain('larger than 10 MB');
  });

  it('never follows a redirect', async () => {
    tracker.state.mode = 'redirect';
    const err = await failure(client({ retries: 0 }).getPlan(FROM, TO));
    expect(err.kind).toBe('unavailable');
    expect(err.message).toContain('never follows redirects');
    expect(tracker.state.requests).toHaveLength(1);
  });

  it('reports a refused key, and a rate limit with its Retry-After', async () => {
    expect((await failure(new TrackerClient({ ...clientOpts(), apiKey: `rtk_00000000_${'x'.repeat(43)}` }).getPlan(FROM, TO))).kind).toBe('key_refused');
    tracker.state.mode = 'rate-limited';
    const err = await failure(client().getPlan(FROM, TO));
    expect(err).toMatchObject({ kind: 'rate_limited', retryAfterMs: 120_000, scope: 'key' });
    expect(tracker.planCalls()).toHaveLength(2);
  });

  it("tells the tracker's per-email limit from its per-key limit by the answer's code (review M6)", async () => {
    tracker.state.passwordMode = 'email-limited';
    expect(await failure(client().checkPassword('asha@equestsolutions.net', 'x'))).toMatchObject({ kind: 'rate_limited', scope: 'email', retryAfterMs: 600_000 });
    tracker.state.passwordMode = 'rate-limited';
    expect(await failure(client().checkPassword('asha@equestsolutions.net', 'x'))).toMatchObject({ kind: 'rate_limited', scope: 'key' });
    tracker.state.passwordMode = null;
  });

  it('reports BAD_RANGE (more than 120 days, or more than 20,000 rows) as a failed run, and a malformed body as 400', async () => {
    const tooLong = await failure(client().getPlan('2027-01-04', '2027-05-31'));
    expect(tooLong).toMatchObject({ kind: 'bad_request', message: expect.stringContaining('BAD_RANGE') });
    const raw = await fetch(`${tracker.baseUrl}/integration/v1/password-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Integration-Key': FAKE_TRACKER_KEY },
      body: JSON.stringify({ email: 'asha@equestsolutions.net', password: 'x'.repeat(5000) }),
    });
    expect(raw.status).toBe(400);
    expect(await failure(client().checkPassword('asha@equestsolutions.net', 'x'.repeat(5000)))).toMatchObject({ kind: 'bad_request' });
  });

  it('refuses an answer for another range or another contract version', async () => {
    tracker.state.answerRange = { from: '2027-01-18', to: TO };
    expect((await failure(client().getPlan(FROM, TO))).message).toContain('answered for 2027-01-18');
    tracker.state.answerRange = null;
    tracker.state.contractVersion = 2;
    expect((await failure(client().getPlan(FROM, TO))).message).toContain('different contract version');
    tracker.state.contractVersion = 1;
  });

  it('opens the circuit after five failures in a row and fails fast while open', async () => {
    let now = 1_000_000;
    const breaker = new CircuitBreaker({ threshold: 5, cooldownMs: 30_000, now: () => now });
    const c = client({ retries: 0, breaker });
    tracker.state.mode = 'down';
    for (let i = 0; i < 5; i++) await failure(c.getPlan(FROM, TO));
    expect(tracker.planCalls()).toHaveLength(5);
    const fast = await failure(c.getPlan(FROM, TO));
    expect(fast.kind).toBe('unavailable');
    expect(tracker.planCalls()).toHaveLength(5);
    // After the cooldown one call goes through; a success closes the circuit.
    now += 30_001;
    tracker.state.mode = 'ok';
    await c.getPlan(FROM, TO);
    expect(breaker.isOpen).toBe(false);
  });

  describe('password check', () => {
    it('answers OK, WRONG, INACTIVE and MUST_CHANGE as the tracker says', async () => {
      tracker.state.accounts.set('asha@equestsolutions.net', { password: 'Correct horse 42' });
      tracker.state.accounts.set('old@equestsolutions.net', { password: 'Old password 1', active: false });
      tracker.state.accounts.set('new@equestsolutions.net', { password: 'admin123', mustChange: true });
      const c = client();
      // OK names the tracker person whose password matched (review M2).
      expect(await c.checkPassword('asha@equestsolutions.net', 'Correct horse 42')).toEqual({ result: 'OK', personId: 1 });
      expect(await c.checkPassword('asha@equestsolutions.net', 'wrong')).toEqual({ result: 'WRONG' });
      expect(await c.checkPassword('nobody@equestsolutions.net', 'Correct horse 42')).toEqual({ result: 'WRONG' });
      expect(await c.checkPassword('old@equestsolutions.net', 'Old password 1')).toEqual({ result: 'INACTIVE' });
      expect(await c.checkPassword('new@equestsolutions.net', 'admin123')).toEqual({ result: 'MUST_CHANGE' });
      const sent = tracker.passwordCalls()[0]!;
      expect(sent.method).toBe('POST');
      expect(sent.headers['content-type']).toBe('application/json');
      expect(sent.query).toEqual({});
    });

    it('is never retried, and a down tracker is unavailable at once', async () => {
      tracker.state.passwordMode = 'down';
      const err = await failure(client().checkPassword('asha@equestsolutions.net', 'Correct horse 42'));
      expect(err.kind).toBe('unavailable');
      expect(tracker.passwordCalls()).toHaveLength(1);
      expect(waits).toEqual([]);
    });

    it('uses the shorter sign-in timeout', async () => {
      tracker.state.passwordMode = 'slow';
      tracker.state.delayMs = 1000;
      const started = Date.now();
      expect((await failure(client().checkPassword('asha@equestsolutions.net', 'x'))).kind).toBe('unavailable');
      expect(Date.now() - started).toBeLessThan(900);
    });

    it('refuses an odd answer, and never puts the password in an error message', async () => {
      tracker.state.passwordMode = 'wrong-shape';
      const err = await failure(client().checkPassword('asha@equestsolutions.net', 'S3cret-Never-Shown'));
      expect(err.kind).toBe('invalid_response');
      expect(err.message).not.toContain('S3cret');
      expect(err.message).not.toContain('asha');
    });
  });

  function clientOpts() {
    return { baseUrl: tracker.baseUrl, apiKey: FAKE_TRACKER_KEY, timeoutMs: 400, signInTimeoutMs: 300, retries: 0, maxResponseBytes: 1024 * 1024, sleep: async () => undefined };
  }
});

describe('tracker settings', () => {
  const base = { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(40) };

  it('is off by default, with no problems', () => {
    const s = trackerSettings(loadConfig(base));
    expect(s).toMatchObject({ sync: 'off', signIn: 'off', problems: [], emailDomain: 'equestsolutions.net', nearMinutes: 5, fullMinutes: 60, weeksBack: 1, weeksAhead: 8, backfillFrom: '2026-01-01', countedStatuses: ['active', 'pipeline'] });
  });

  it('is incomplete when turned on without an address or key', () => {
    const s = trackerSettings(loadConfig({ ...base, TRACKER_SYNC: 'on' }));
    expect(s.sync).toBe('incomplete');
    expect(s.signIn).toBe('off');
    expect(s.problems.join(' ')).toContain('TRACKER_SOCKET_PATH is empty');
    expect(s.problems.join(' ')).toContain('TRACKER_API_KEY is empty');
  });

  it('allows plain http only to the same server', () => {
    expect(baseUrlProblem('http://127.0.0.1:5000/api')).toBeNull();
    expect(baseUrlProblem('http://localhost:5000/api')).toBeNull();
    expect(baseUrlProblem('http://[::1]:5000/api')).toBeNull();
    expect(baseUrlProblem('https://resources.equest.solutions/api')).toBeNull();
    expect(baseUrlProblem('http://resources.equest.solutions/api')).toContain('plain http only');
    expect(baseUrlProblem('http://10.0.0.5:5000/api')).toContain('plain http only');
    expect(baseUrlProblem('ftp://127.0.0.1/api')).toContain('http:// or https://');
    expect(baseUrlProblem('https://user:pw@resources.equest.solutions/api')).toContain('user name or password');
    const s = trackerSettings(loadConfig({ ...base, TRACKER_SIGN_IN: 'on', TRACKER_BASE_URL: 'http://resources.equest.solutions/api', TRACKER_API_KEY: FAKE_TRACKER_KEY }));
    expect(s.signIn).toBe('incomplete');
  });

  it('refuses plain http in production, where only the socket or https proves the answer is the tracker (review M8)', () => {
    const prod = { ...base, NODE_ENV: 'production', CERT_SIGNING_SECRET: 'c'.repeat(40), TRACKER_SYNC: 'on', TRACKER_API_KEY: FAKE_TRACKER_KEY };
    const http = trackerSettings(loadConfig({ ...prod, TRACKER_BASE_URL: 'http://127.0.0.1:5000/api' }));
    expect(http.sync).toBe('incomplete');
    expect(http.problems.join(' ')).toContain('TRACKER_SOCKET_PATH');
    const socket = trackerSettings(loadConfig({ ...prod, TRACKER_SOCKET_PATH: '/run/resource-tracker/integration.sock' }));
    expect(socket).toMatchObject({ sync: 'on', socketPath: '/run/resource-tracker/integration.sock' });
    expect(trackerSettingsView(socket).address).toBe('unix:/run/resource-tracker/integration.sock');
    expect(trackerSettings(loadConfig({ ...prod, TRACKER_BASE_URL: 'https://resources.equest.solutions/api' })).sync).toBe('on');
  });

  it('fails closed and says so when tracker sign-in is incomplete, and warns when the sync is off (reviews M1, H2)', () => {
    const s = trackerSettings(loadConfig({ ...base, TRACKER_SIGN_IN: 'on' }));
    expect(s.signIn).toBe('incomplete');
    expect(s.problems[0]).toContain('fails closed');
    expect(s.problems.join(' ')).toContain('TRACKER_SYNC is off');
  });

  it('needs the password form for tracker sign-in', () => {
    const s = trackerSettings(loadConfig({ ...base, TRACKER_SIGN_IN: 'on', TRACKER_BASE_URL: 'http://127.0.0.1:5000/api', TRACKER_API_KEY: FAKE_TRACKER_KEY, AUTH_PASSWORD_LOGIN: 'false' }));
    expect(s.signIn).toBe('incomplete');
    expect(s.problems.join(' ')).toContain('AUTH_PASSWORD_LOGIN=true');
  });

  it('refuses a key in the wrong form and too wide a window at start-up', () => {
    expect(() => loadConfig({ ...base, TRACKER_API_KEY: 'secret' })).toThrow(/TRACKER_API_KEY must be the key printed by the tracker/);
    expect(() => loadConfig({ ...base, TRACKER_WEEKS_BACK: '8', TRACKER_WEEKS_AHEAD: '12' })).toThrow(/at most 16/);
  });

  it('never shows the key to admins', () => {
    const s = trackerSettings(loadConfig({ ...base, TRACKER_SYNC: 'on', TRACKER_BASE_URL: 'http://127.0.0.1:5000/api/', TRACKER_API_KEY: FAKE_TRACKER_KEY }));
    expect(s.sync).toBe('on');
    expect(s.baseUrl).toBe('http://127.0.0.1:5000/api');
    const view = trackerSettingsView(s);
    expect(JSON.stringify(view)).not.toContain(FAKE_TRACKER_KEY);
    expect(view).toMatchObject({ address: 'http://127.0.0.1:5000/api', keySet: true });
  });

  it('parses the counted statuses list', () => {
    expect(parseStatusList(' Active, pipeline ,,ACTIVE')).toEqual(['active', 'pipeline']);
  });

  it('reads Retry-After as seconds or a date, capped at an hour', () => {
    expect(retryAfterMs('30')).toBe(30_000);
    expect(retryAfterMs(null)).toBe(60_000);
    expect(retryAfterMs('99999')).toBe(3_600_000);
    expect(retryAfterMs(new Date(2_000_000 + 10_000).toUTCString(), 2_000_000)).toBeLessThanOrEqual(10_000);
  });
});

describe('TrackerClient over the tracker socket (review M8)', () => {
  let dir: string;
  let tracker: Awaited<ReturnType<typeof startFakeTracker>>;
  const client = (socketPath: string) =>
    new TrackerClient({ baseUrl: SOCKET_BASE_URL, socketPath, apiKey: FAKE_TRACKER_KEY, timeoutMs: 1000, signInTimeoutMs: 1000, retries: 0, maxResponseBytes: 1024 * 1024 });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-tracker-'));
    await chmod(dir, 0o750);
    tracker = await startFakeTracker({ people: [trackerPerson(5, 'asha@equestsolutions.net')] }, { socketPath: join(dir, 'integration.sock') });
    tracker.state.accounts.set('asha@equestsolutions.net', { password: 'Correct horse 42' });
  });
  afterAll(async () => {
    await tracker.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the plan and checks a password over the socket', async () => {
    const c = client(tracker.socketPath!);
    expect((await c.getPlan(FROM, TO)).people).toHaveLength(1);
    expect(await c.checkPassword('asha@equestsolutions.net', 'Correct horse 42')).toEqual({ result: 'OK', personId: 5 });
    expect(tracker.state.requests.at(-1)!.headers['x-integration-key']).toBe(FAKE_TRACKER_KEY);
  });

  it("accepts the tracker's tmpfiles.d folder, mode 2750 (setgid, so the socket gets SkillForge's group)", async () => {
    await chmod(dir, 0o2750);
    try {
      expect((await client(tracker.socketPath!).getPlan(FROM, TO)).people).toHaveLength(1);
    } finally {
      await chmod(dir, 0o750);
    }
  });

  it('refuses a socket whose folder anyone could write to (another program could pose as the tracker)', async () => {
    await chmod(dir, 0o777);
    try {
      const err = await client(tracker.socketPath!).getPlan(FROM, TO).catch((e: unknown) => e as TrackerError);
      expect(err).toMatchObject({ kind: 'unavailable', message: expect.stringContaining('written by every user') });
    } finally {
      await chmod(dir, 0o750);
    }
  });

  it('is unavailable when the socket is missing (the tracker is down)', async () => {
    const err = await client(join(dir, 'missing.sock')).getPlan(FROM, TO).catch((e: unknown) => e as TrackerError);
    expect(err).toMatchObject({ kind: 'unavailable', message: expect.stringContaining('socket is not there') });
  });
});
