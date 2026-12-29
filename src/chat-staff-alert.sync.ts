import type { ChatV2StaffAlertsPage } from './chat-v2.operations.ts';
import type { CompleteStaffAlerts } from './chat-staff-alert.store.ts';

/**
 * When to ask for the staff snapshot: once live updates have started, after a dropped connection, on
 * focus and every two minutes. One request at a time, and the only one that retries it.
 */

/** The timed check, spread so tabs don't ask together. */
const CHECK_MIN_MS = 105_000;
const CHECK_SPREAD_MS = 30_000;
/** Focus asks again when the last answer is older than this. */
const FOCUS_AGE_MS = 120_000;
/** A restarted backend gets its clients' snapshots over this long. */
const RECONNECT_SPREAD_MS = 3000;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 120_000;
/** A longer `Retry-After` is taken as this. */
const RETRY_AFTER_MAX_MS = 60 * 60_000;
/** Without a live connection by then, the first snapshot is taken anyway. */
export const LIVE_START_WAIT_MS = 3000;
/** A request that hasn't answered by then counts as failed. */
const REQUEST_TIMEOUT_MS = 30_000;
/** A read waits at most this long for the snapshot after a dropped connection. */
const CATCH_UP_WAIT_MS = 8000;
/** `since` goes back at most this far for a read that is still running. */
const READ_MAX_MS = 5 * 60_000;
/** Clock corrections below this are measuring noise. */
const CLOCK_NOISE_MS = 500;
/** An answer that took longer (a laptop asleep) can't tell the server's time. */
const CLOCK_TRIP_MAX_MS = 10_000;

/** A failure can say when to come back (`Retry-After`, in seconds). */
export function retryAfterMs(error: unknown): number {
    const seconds = typeof error === 'object' && error !== null ? Number((error as { retryAfter?: unknown }).retryAfter) : 0;

    return seconds > 0 ? Math.min(RETRY_AFTER_MAX_MS, seconds * 1000) : 0;
}

/** The wait after failure number `failures` (from 1): 2 s doubling to 2 min, with jitter, and never before `Retry-After`. */
export function snapshotRetryWait(failures: number, retryAfter = 0, random: () => number = Math.random): number {
    const backoff = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
    const jittered = backoff / 2 + random() * (backoff / 2);

    return retryAfter > jittered ? retryAfter + random() * RECONNECT_SPREAD_MS : jittered;
}

/** What `since` must be so that nothing between `backMs` before the watermark and the watermark is missed. */
export function sinceBefore(watermark: string, backMs: number): string {
    return backMs > 0 ? new Date(Date.parse(watermark) - backMs).toISOString() : watermark;
}

export interface StaffAlertSyncHooks {
    /** One page. `signal` aborts when its answer is no longer wanted. */
    fetchPage: (input: { since?: string; cursor?: string }, signal: AbortSignal) => Promise<ChatV2StaffAlertsPage>;
    /** Taken before the request, and given back with its answer. */
    getMark: () => number;
    /** Every page, once. The first snapshot is asked without `since`, so its `changed` is empty. */
    onSnapshot: (snapshot: CompleteStaffAlerts & { tooManyChanged: boolean }, startedMark: number) => void;
}

export class StaffAlertSync {
    private readonly hooks: StaffAlertSyncHooks;
    /** Set while running. Another object means another session, whose answers are dropped. */
    private session: AbortController | null = null;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private nextAt = 0;
    private isAsking = false;
    /** Asked for during a request: how long after it to ask once more. */
    private again: number | undefined;
    private failures = 0;
    /** Why the last request failed. Unset while none has, and again once one is answered. */
    failure: unknown;
    /** The server said to wait until then. */
    private blockedUntil = 0;
    private completedAt: number | undefined;
    private since: string | undefined;
    private clockOffsetMs: number | undefined;
    private waiters: Array<() => void> = [];
    /** Signals were lost and no snapshot asked since has told them. A new object for every loss. */
    private loss: object | null = null;
    /** Down until `live`: what a snapshot tells meanwhile can't be all. */
    private isDown = false;
    private readonly catchUpWaiters = new Set<() => void>();
    /** Start times of conversation reads still running: their rows can be older than a snapshot taken meanwhile. */
    private readonly reads = new Set<{ startedAt: number }>();
    /** Start of the earliest read finished before the first snapshot, which tells no changes. */
    private earliestRead: number | undefined;

    constructor(hooks: StaffAlertSyncHooks) {
        this.hooks = hooks;
    }

    get isRunning(): boolean {
        return !!this.session;
    }

    /**
     * Waits for `live`, but not forever: without a socket the timed check still finds every message.
     * Settles with the first answer or failure (see `failure`), or when stopped before.
     */
    start(): Promise<void> {
        this.stop();
        this.session = new AbortController();

        const first = new Promise<void>((resolve) => {
            this.waiters.push(resolve);
        });

        this.plan(LIVE_START_WAIT_MS);

        return first;
    }

    stop(): void {
        this.session?.abort();
        this.session = null;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.isAsking = false;
        this.again = undefined;
        this.failures = 0;
        this.failure = undefined;
        this.blockedUntil = 0;
        this.completedAt = undefined;
        this.since = undefined;
        this.clockOffsetMs = undefined;
        this.reads.clear();
        this.earliestRead = undefined;
        this.release();
        this.isDown = false;
        this.caughtUp();
    }

    /** Listening from here on. `isBack`: after a dropped connection, when signals were lost. */
    live(isBack: boolean): void {
        if (isBack) {
            this.lost();
        }
        this.isDown = false;
        this.plan(isBack ? Math.random() * RECONNECT_SPREAD_MS : 0);
    }

    /** The connection dropped: signals can be missing from here on. */
    lost(): void {
        // Before the first snapshot nothing counts as new.
        if (this.completedAt !== undefined) {
            this.loss = {};
            this.isDown = true;
        }
    }

    /**
     * Settles once a snapshot has told what was lost, at once when nothing was, and in any case after a
     * few seconds. A message marked read before that would never be announced.
     */
    catchUp(): Promise<void> {
        if (!this.loss) {
            return Promise.resolve();
        }

        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.catchUpWaiters.delete(done);
                resolve();
            };
            const timer = setTimeout(done, CATCH_UP_WAIT_MS);

            this.catchUpWaiters.add(done);
        });
    }

    private caughtUp(): void {
        this.loss = null;
        [...this.catchUpWaiters].forEach(done => done());
    }

    /** The page is looked at again, or is back online. */
    focus(): void {
        if (this.completedAt !== undefined && Date.now() - this.completedAt > FOCUS_AGE_MS && this.failures === 0) {
            this.plan(0);
        }
    }

    /** Asks again `delayMs` from now, unless that happens sooner anyway. */
    recheck(delayMs: number): void {
        // After a failure the retry comes at its own time.
        if (this.failures === 0) {
            this.plan(delayMs);
        }
    }

    /** Asks now, or once the server allows it. Settles with the answer, or at once when asking must wait. */
    refresh(): Promise<void> {
        if (!this.session || Date.now() < this.blockedUntil) {
            return Promise.resolve();
        }

        return new Promise((resolve) => {
            this.waiters.push(resolve);
            this.plan(0);
        });
    }

    /** Call when a conversation read starts, and the result when it ends. */
    beginRead(): () => void {
        const read = { startedAt: Date.now() };
        const { session } = this;

        this.reads.add(read);

        return () => {
            this.reads.delete(read);
            if (session === this.session && !this.since) {
                this.earliestRead = Math.min(this.earliestRead ?? read.startedAt, read.startedAt);
            }
        };
    }

    private plan(delayMs: number): void {
        if (!this.session) {
            return;
        }
        if (this.isAsking) {
            this.again = Math.min(this.again ?? delayMs, delayMs);

            return;
        }

        const now = Date.now();
        const at = Math.max(now + delayMs, this.blockedUntil);

        // A timer that should have run by now slept with the computer, and may still be far off.
        if (this.timer === undefined || at < this.nextAt || this.nextAt < now) {
            this.schedule(this.timer === undefined ? at : Math.min(at, this.nextAt));
        }
    }

    private schedule(at: number): void {
        clearTimeout(this.timer);
        this.nextAt = at;
        this.timer = setTimeout(() => void this.ask(), Math.max(0, at - Date.now()));
    }

    private release(waiters = this.waiters.splice(0)): void {
        waiters.forEach(resolve => resolve());
    }

    private async ask(): Promise<void> {
        const { session } = this;

        if (!session) {
            return;
        }

        const waiters = this.waiters.splice(0);
        const { loss } = this;
        let wait: number;

        this.timer = undefined;
        this.isAsking = true;
        try {
            await this.askOnce(session);
            if (session !== this.session) {
                this.release(waiters);

                return;
            }
            this.failures = 0;
            this.failure = undefined;
            this.blockedUntil = 0;
            this.completedAt = Date.now();
            if (loss === this.loss && !this.isDown) {
                this.caughtUp();
            }
            wait = CHECK_MIN_MS + Math.random() * CHECK_SPREAD_MS;
            if (this.again !== undefined) {
                wait = Math.min(wait, this.again);
            }
        }
        catch (error) {
            if (session !== this.session) {
                this.release(waiters);

                return;
            }

            const retryAfter = retryAfterMs(error);

            this.failures += 1;
            this.failure = error;
            wait = snapshotRetryWait(this.failures, retryAfter);
            if (retryAfter > 0) {
                this.blockedUntil = Date.now() + wait;
            }
            waiters.push(...this.waiters.splice(0));
        }
        this.isAsking = false;
        this.again = undefined;
        this.schedule(Date.now() + wait);
        this.release(waiters);
    }

    /** Reads every page before anything is applied, so a missing chat is known to be handled. */
    private async askOnce(session: AbortController): Promise<void> {
        const { since } = this;
        const startedAt = Date.now();
        const startedMark = this.hooks.getMark();
        const first = await this.fetchPage(session, since ? { since } : {});
        const answeredAt = Date.now();
        const pages = [first];

        for (let cursor = first.nextCursor; cursor;) {
            const page = await this.fetchPage(session, { cursor });

            if (page.nextCursor === cursor) {
                throw new Error('The next snapshot page is the same one.');
            }
            pages.push(page);
            cursor = page.nextCursor;
        }
        if (session !== this.session) {
            return;
        }

        const appliedAt = Date.now();

        this.readClock(first.serverTime, startedAt, answeredAt);
        this.hooks.onSnapshot({
            waiting: pages.flatMap(page => page.waiting),
            unread: pages.flatMap(page => page.unread),
            changed: first.changed,
            tooManyChanged: first.tooManyChanged,
            ...(this.clockOffsetMs === undefined ? {} : { clockOffsetMs: this.clockOffsetMs }),
        }, startedMark);
        // A listener may have ended the session.
        if (session !== this.session) {
            return;
        }
        // Only now: an answer that was not applied is asked for again.
        this.since = sinceBefore(first.watermark, this.oldestReadAge(appliedAt));
        this.earliestRead = undefined;
    }

    private async fetchPage(session: AbortController, input: { since?: string; cursor?: string }): Promise<ChatV2StaffAlertsPage> {
        const request = new AbortController();
        const stop = () => request.abort();
        const timer = setTimeout(stop, REQUEST_TIMEOUT_MS);

        session.signal.addEventListener('abort', stop, { once: true });
        try {
            return await this.hooks.fetchPage(input, request.signal);
        }
        finally {
            clearTimeout(timer);
            session.signal.removeEventListener('abort', stop);
        }
    }

    /** Rows of a read that started this long ago may show the state from then. */
    private oldestReadAge(now: number): number {
        const starts = [...this.reads].map(read => read.startedAt);
        const oldest = Math.min(now, ...starts, this.earliestRead ?? now);

        return Math.min(READ_MAX_MS, now - oldest);
    }

    private readClock(serverTime: string, startedAt: number, answeredAt: number): void {
        const offset = Date.parse(serverTime) - (startedAt + answeredAt) / 2;
        const isClear = answeredAt - startedAt <= CLOCK_TRIP_MAX_MS;

        if (Number.isFinite(offset) && (this.clockOffsetMs === undefined || (isClear && Math.abs(offset - this.clockOffsetMs) > CLOCK_NOISE_MS))) {
            this.clockOffsetMs = Math.round(offset);
        }
    }
}
