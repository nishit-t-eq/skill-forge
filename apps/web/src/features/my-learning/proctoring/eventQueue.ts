import { MAX_EVENTS_PER_BATCH, type ClientIntegrityEventInput } from '@skillforge/shared';
import { API_BASE, ApiError } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';

/** Most events kept while the server cannot be reached; older ones are dropped first. */
const MAX_QUEUED = 500;

export type SendBatch = (events: ClientIntegrityEventInput[]) => Promise<void>;

/**
 * Recorded exam events waiting to be sent (spec 4.2). Sent in batches of up to 50; a batch that fails
 * for a network problem or the rate limit is kept and sent again; a batch the server refuses as invalid
 * is dropped, so one bad event cannot block the rest.
 */
export class EventQueue {
  private queue: ClientIntegrityEventInput[] = [];
  private inFlight: Promise<void> | null = null;

  constructor(private readonly send: SendBatch) {}

  get size(): number {
    return this.queue.length;
  }

  push(event: ClientIntegrityEventInput): void {
    this.queue.push(event);
    if (this.queue.length > MAX_QUEUED) this.queue.splice(0, this.queue.length - MAX_QUEUED);
  }

  /** Sends everything queued, one batch after another; resolves when done or when a batch failed. */
  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight.then(() => (this.queue.length ? this.flush() : undefined));
    if (this.queue.length === 0) return Promise.resolve();
    this.inFlight = this.drain().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      const batch = this.queue.splice(0, MAX_EVENTS_PER_BATCH);
      try {
        await this.send(batch);
      } catch (err) {
        const invalid = err instanceof ApiError && err.status === 422;
        if (!invalid) {
          this.queue.unshift(...batch);
          return;
        }
      }
    }
  }

  /**
   * On leaving the page: sends what is left with `fetch(..., { keepalive: true })`, which outlives the
   * page and, unlike `navigator.sendBeacon`, can carry the Authorization header (ADR-024 deviation 8).
   */
  flushOnLeave(attemptId: string, sessionId: string): void {
    const token = useAuthStore.getState().accessToken;
    while (this.queue.length) {
      const events = this.queue.splice(0, MAX_EVENTS_PER_BATCH);
      try {
        void fetch(`${API_BASE}/my/attempts/${attemptId}/events`, {
          method: 'POST',
          keepalive: true,
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ sessionId, events }),
        }).catch(() => undefined);
      } catch {
        return;
      }
    }
  }
}
