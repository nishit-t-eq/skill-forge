import { lstat, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { trackerPasswordCheckSchema, trackerPlanSchema, type TrackerPasswordAnswer, type TrackerPlan } from './tracker-schemas';
import type { TrackerSettings } from './tracker-settings';

/**
 * Why a tracker call did not give an answer SkillForge can use:
 * - `unavailable`: no connection, timeout, a 5xx or 3xx answer, or the circuit breaker is open;
 * - `key_refused`: 401 or 403 (wrong key, or not called from an allowed address);
 * - `rate_limited`: 429; `retryAfterMs` says how long to wait, and `scope` whose limit it was: `email` (the
 *   tracker's per-email sign-in limit, code TOO_MANY_ATTEMPTS) or `key` (any other 429, such as the per-key or
 *   general limit, code RATE_LIMITED). Sign-in treats a per-key limit as "tracker unreachable" (review M6);
 * - `invalid_response`: the answer is too large, not JSON, or does not match the contract;
 * - `bad_request`: 400 (a SkillForge bug or a wrong setting).
 * Messages never contain the key, the password or the answer body.
 */
export type TrackerErrorKind = 'unavailable' | 'key_refused' | 'rate_limited' | 'invalid_response' | 'bad_request';

export class TrackerError extends Error {
  constructor(
    readonly kind: TrackerErrorKind,
    message: string,
    readonly retryAfterMs?: number,
    readonly scope?: 'email' | 'key',
  ) {
    super(message);
    this.name = 'TrackerError';
  }
}

/** Most time SkillForge waits after a 429, whatever Retry-After says. */
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
/** A password-check answer is one word; anything larger is refused. */
const PASSWORD_CHECK_MAX_BYTES = 16 * 1024;

export interface CircuitOptions {
  /** Failures in a row that open the circuit. */
  threshold: number;
  /** How long it stays open before one trial call. */
  cooldownMs: number;
  now?: () => number;
}

/**
 * Stops calling a tracker that keeps failing: after `threshold` unavailable answers in a row, calls fail at
 * once for `cooldownMs`; then one call is let through, and a success closes the circuit again.
 */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private readonly now: () => number;

  constructor(private readonly opts: CircuitOptions) {
    this.now = opts.now ?? Date.now;
  }

  get isOpen(): boolean {
    return this.openUntil > this.now();
  }

  assertClosed(): void {
    if (this.isOpen) throw new TrackerError('unavailable', 'The tracker failed several times in a row; SkillForge waits a moment before calling again.');
  }

  success(): void {
    this.failures = 0;
    this.openUntil = 0;
  }

  failure(): void {
    this.failures += 1;
    if (this.failures >= this.opts.threshold) this.openUntil = this.now() + this.opts.cooldownMs;
  }
}

export interface TrackerClientOptions {
  baseUrl: string;
  /** Calls go over this Unix socket instead of the network (security review M8). */
  socketPath?: string | null;
  apiKey: string;
  timeoutMs: number;
  signInTimeoutMs: number;
  retries: number;
  maxResponseBytes: number;
  /** Waits between retries; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Backoff before retry n (0-based). Default 1 s, then 3 s, then 9 s. */
  backoffMs?: (attempt: number) => number;
  breaker?: CircuitBreaker;
}

/** What SkillForge needs from the tracker (`docs/resource-tracker-contract.md`). */
export interface TrackerApi {
  getPlan(from: string, to: string): Promise<TrackerPlan>;
  checkPassword(email: string, password: string): Promise<TrackerPasswordAnswer>;
}

/**
 * Talks to the tracker's integration endpoints (ADR-033 item 11, ADR-034): the key in `X-Integration-Key`, a
 * timeout per call, retries with backoff for the export only, a circuit breaker, a size cap, strict answer
 * checks, and no redirects. Nothing here logs.
 */
export class TrackerClient implements TrackerApi {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly backoffMs: (attempt: number) => number;
  readonly breaker: CircuitBreaker;

  constructor(private readonly opts: TrackerClientOptions) {
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.backoffMs = opts.backoffMs ?? ((n) => 1000 * 3 ** n);
    this.breaker = opts.breaker ?? new CircuitBreaker({ threshold: 5, cooldownMs: 30_000 });
  }

  /** A new client with its own circuit breaker (sign-in and the export never share one; review I5). */
  static fromSettings(s: TrackerSettings): TrackerClient | null {
    if (!s.baseUrl || !s.apiKey) return null;
    return new TrackerClient({
      baseUrl: s.baseUrl,
      socketPath: s.socketPath,
      apiKey: s.apiKey,
      timeoutMs: s.timeoutMs,
      signInTimeoutMs: s.signInTimeoutMs,
      retries: s.retries,
      maxResponseBytes: s.maxResponseBytes,
    });
  }

  async getPlan(from: string, to: string): Promise<TrackerPlan> {
    const url = `${this.opts.baseUrl}/integration/v1/plan?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    let attempt = 0;
    for (;;) {
      try {
        const body = await this.call(url, { method: 'GET' }, this.opts.timeoutMs, this.opts.maxResponseBytes);
        const parsed = trackerPlanSchema.safeParse(body);
        if (!parsed.success) throw new TrackerError('invalid_response', `The tracker's answer does not match the contract: ${describeIssues(parsed.error.issues)}`);
        if (parsed.data.range.from !== from || parsed.data.range.to !== to) {
          throw new TrackerError('invalid_response', `The tracker answered for ${parsed.data.range.from} to ${parsed.data.range.to}, not ${from} to ${to}.`);
        }
        return parsed.data;
      } catch (err) {
        if (!(err instanceof TrackerError) || err.kind !== 'unavailable' || attempt >= this.opts.retries || this.breaker.isOpen) throw err;
        await this.sleep(this.backoffMs(attempt));
        attempt += 1;
      }
    }
  }

  /**
   * Asks the tracker whether the password is right. Sent once (never retried), in the body of a POST; the
   * email and password are not kept, logged or put in any error.
   */
  async checkPassword(email: string, password: string): Promise<TrackerPasswordAnswer> {
    const body = await this.call(
      `${this.opts.baseUrl}/integration/v1/password-check`,
      { method: 'POST', body: JSON.stringify({ email, password }), headers: { 'Content-Type': 'application/json' } },
      this.opts.signInTimeoutMs,
      PASSWORD_CHECK_MAX_BYTES,
    );
    const parsed = trackerPasswordCheckSchema.safeParse(body);
    if (!parsed.success) throw new TrackerError('invalid_response', "The tracker's password check answer does not match the contract.");
    return parsed.data.result === 'OK' ? { result: 'OK', personId: parsed.data.person_id } : { result: parsed.data.result };
  }

  /**
   * Opens the request over the socket, after checking that nobody else could have put it there: it must be a
   * socket, and neither it nor its folder may be writable by every user. The tracker creates it in a folder
   * only its own user can write to (contract section 1).
   */
  private async socketFetch(socketPath: string, url: string, init: RequestInit): Promise<Response> {
    const [sock, dir] = await Promise.all([lstat(socketPath), stat(dirname(socketPath))]).catch(() => {
      throw new TrackerError('unavailable', 'Could not connect to the tracker: its socket is not there (is the tracker running?).');
    });
    if (!sock.isSocket()) throw new TrackerError('unavailable', 'TRACKER_SOCKET_PATH is not a socket.');
    if ((sock.mode & 0o002) !== 0 || (dir.mode & 0o002) !== 0) {
      throw new TrackerError('unavailable', "The tracker's socket or its folder can be written by every user, so another program could pose as the tracker. Fix the permissions (contract section 1).");
    }
    const target = new URL(url);
    return new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        { socketPath, path: `${target.pathname}${target.search}`, method: init.method, headers: { Host: 'localhost', ...(init.headers as Record<string, string>) }, signal: init.signal ?? undefined },
        (res) => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
          const status = res.statusCode ?? 502;
          const empty = status === 204 || status === 304 || init.method === 'HEAD';
          if (empty) res.resume();
          resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers }));
        },
      );
      req.on('error', reject);
      if (typeof init.body === 'string') req.write(init.body);
      req.end();
    });
  }

  /** One HTTP call: returns the parsed JSON of a 200 answer, or throws a TrackerError. */
  private async call(url: string, init: { method: string; body?: string; headers?: Record<string, string> }, timeoutMs: number, maxBytes: number): Promise<unknown> {
    this.breaker.assertClosed();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res: Response;
      try {
        const request: RequestInit = {
          method: init.method,
          body: init.body,
          headers: { Accept: 'application/json', 'X-Integration-Key': this.opts.apiKey, ...init.headers },
          redirect: 'manual',
          signal: controller.signal,
        };
        res = this.opts.socketPath ? await this.socketFetch(this.opts.socketPath, url, request) : await fetch(url, request);
      } catch (err) {
        if (err instanceof TrackerError) throw err;
        throw new TrackerError('unavailable', controller.signal.aborted ? `The tracker did not answer within ${Math.round(timeoutMs / 1000)} seconds.` : 'Could not connect to the tracker.');
      }
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new TrackerError('unavailable', `The tracker answered with a redirect (${res.status}); SkillForge never follows redirects. Check TRACKER_BASE_URL.`);
      }
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => undefined);
        throw new TrackerError('key_refused', `The tracker refused the integration key or this server's address (${res.status}).`);
      }
      if (res.status === 429) {
        // The code says whose limit it was; anything unreadable counts as the per-key limit.
        let code: unknown = null;
        try {
          code = (JSON.parse(await readCapped(res, 4096, controller)) as { code?: unknown }).code;
        } catch {
          await res.body?.cancel().catch(() => undefined);
        }
        const scope = code === 'TOO_MANY_ATTEMPTS' ? 'email' : 'key';
        throw new TrackerError('rate_limited', `The tracker asked SkillForge to slow down (429, ${scope === 'email' ? 'too many tries for one email' : 'limit for the integration key'}).`, retryAfterMs(res.headers.get('retry-after')), scope);
      }
      if (res.status === 400) {
        // BAD_RANGE (more than 120 days or 20,000 rows) is worth naming; the tracker's message is never shown,
        // as a password-check answer must not carry text from the request.
        let code: unknown = null;
        try {
          code = (JSON.parse(await readCapped(res, 4096, controller)) as { code?: unknown }).code;
        } catch {
          await res.body?.cancel().catch(() => undefined);
        }
        throw new TrackerError(
          'bad_request',
          code === 'BAD_RANGE'
            ? 'The tracker refused the date range (400 BAD_RANGE: more than 120 days or more than 20,000 rows). Lower TRACKER_WEEKS_BACK or TRACKER_WEEKS_AHEAD.'
            : 'The tracker refused the request as malformed (400).',
        );
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw new TrackerError('unavailable', `The tracker answered with an error (${res.status}).`);
      }
      const text = await readCapped(res, maxBytes, controller);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new TrackerError('invalid_response', "The tracker's answer is not JSON.");
      }
      this.breaker.success();
      return json;
    } catch (err) {
      const e =
        err instanceof TrackerError
          ? err
          : new TrackerError('unavailable', controller.signal.aborted ? `The tracker did not answer within ${Math.round(timeoutMs / 1000)} seconds.` : 'The connection to the tracker broke off.');
      // Only a tracker that does not answer opens the circuit; one that answers (even 401 or 429) is up.
      if (e.kind === 'unavailable') this.breaker.failure();
      else if (e.kind !== 'invalid_response') this.breaker.success();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Reads the body as text, refusing more than `maxBytes` (stops reading as soon as it is passed). */
async function readCapped(res: Response, maxBytes: number, controller: AbortController): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort();
    throw new TrackerError('invalid_response', `The tracker's answer is larger than ${formatBytes(maxBytes)}.`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new TrackerError('invalid_response', `The tracker's answer is larger than ${formatBytes(maxBytes)}.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${Math.round(n / (1024 * 1024))} MB` : `${Math.round(n / 1024)} KB`;
}

/** Retry-After in seconds or as a date; default one minute; at most one hour. */
export function retryAfterMs(header: string | null, now = Date.now()): number {
  if (!header) return 60_000;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  if (!Number.isFinite(ms) || ms <= 0) return 60_000;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

function describeIssues(issues: { path: (string | number)[]; message: string }[]): string {
  return issues
    .slice(0, 3)
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
}

/** Nest token for the sign-in tracker client (null unless tracker sign-in is fully set up). The export has its own. */
export const TRACKER_CLIENT = Symbol('TRACKER_CLIENT');
