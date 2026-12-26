import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatV2StaffAlertsPage } from './chat-v2.operations.ts';

import { ChatTransportError } from './chat-transport.error.ts';
import { sinceBefore, snapshotRetryWait, StaffAlertSync } from './chat-staff-alert.sync.ts';

const START = Date.parse('2026-12-27T03:00:00.000Z');

function page(extra: Partial<ChatV2StaffAlertsPage> = {}): ChatV2StaffAlertsPage {
    const now = new Date(Date.now()).toISOString();

    return { waiting: [], unread: [], changed: [], tooManyChanged: false, nextCursor: null, watermark: now, serverTime: now, viewerId: 'agent-1', ...extra };
}

describe('StaffAlertSync', () => {
    let sync: StaffAlertSync;
    let answer: (input: { since?: string; cursor?: string }) => Promise<ChatV2StaffAlertsPage>;
    const asked: Array<{ at: number; since?: string; cursor?: string }> = [];
    const onSnapshot = vi.fn();
    const seconds = () => asked.map(({ at }) => (at - START) / 1000);

    beforeEach(() => {
        vi.useFakeTimers({ now: START });
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        asked.length = 0;
        onSnapshot.mockReset();
        answer = async () => page();
        sync = new StaffAlertSync({
            fetchPage: (input) => {
                asked.push({ at: Date.now(), ...input });

                return answer(input);
            },
            getMark: () => 7,
            onSnapshot,
        });
        sync.start();
    });

    afterEach(() => {
        sync.stop();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('asks once when live updates start, then every 105 to 135 s, from the last watermark', async () => {
        await vi.advanceTimersByTimeAsync(1000);
        sync.live(false);
        await vi.advanceTimersByTimeAsync(121_000);

        expect(seconds()).toEqual([1, 121]);
        expect(asked.map(({ since }) => since)).toEqual([undefined, new Date(START + 1000).toISOString()]);
        expect(onSnapshot.mock.calls[0]![1]).toBe(7);
    });

    it('asks without a live connection too', async () => {
        await vi.advanceTimersByTimeAsync(3000);

        expect(seconds()).toEqual([3]);
    });

    it('spreads the request after a reconnect over 3 s', async () => {
        sync.live(false);
        await vi.advanceTimersByTimeAsync(10_000);
        sync.live(true);
        await vi.advanceTimersByTimeAsync(1499);
        expect(asked).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(asked).toHaveLength(2);
    });

    it('asks on focus only when the last answer is over 2 min old', async () => {
        sync.live(false);
        await vi.advanceTimersByTimeAsync(60_000);
        sync.focus();
        await vi.advanceTimersByTimeAsync(0);
        expect(asked).toHaveLength(1);

        // Asleep: time passed without timers.
        vi.setSystemTime(START + 10 * 60_000);
        sync.focus();
        await vi.advanceTimersByTimeAsync(0);
        expect(asked).toHaveLength(2);
    });

    it('reads every page before anything is applied (22, 79)', async () => {
        answer = async ({ cursor }) => (cursor ? page({ waiting: [{ conversationId: 'b', channel: 'GENERAL', waitingSince: '', isNewSession: false, revision: 1 }], watermark: '' }) : page({ nextCursor: 'p2', tooManyChanged: true }));
        sync.live(false);
        await vi.advanceTimersByTimeAsync(0);

        expect(asked.map(({ cursor }) => cursor)).toEqual([undefined, 'p2']);
        expect(onSnapshot).toHaveBeenCalledTimes(1);
        expect(onSnapshot.mock.calls[0]![0]).toMatchObject({ waiting: [{ conversationId: 'b' }], tooManyChanged: true });
    });

    it('asks for the same time again when a page fails, so nothing is skipped', async () => {
        sync.live(false);
        await vi.advanceTimersByTimeAsync(0);
        answer = async ({ cursor }) => (cursor ? Promise.reject(new ChatTransportError('temporary')) : page({ nextCursor: 'p2' }));
        await vi.advanceTimersByTimeAsync(120_000);
        answer = async () => page();
        await vi.advanceTimersByTimeAsync(1500);

        expect(asked.filter(({ cursor }) => !cursor).map(({ since }) => since)).toEqual([undefined, new Date(START).toISOString(), new Date(START).toISOString()]);
        expect(onSnapshot).toHaveBeenCalledTimes(2);
    });

    it('backs off from 2 s to 2 min, in place of the timed check (34)', async () => {
        answer = async () => Promise.reject(new ChatTransportError('temporary'));
        sync.live(false);
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        const gaps = seconds().slice(1).map((at, index) => at - seconds()[index]!);

        expect(gaps.slice(0, 8)).toEqual([1.5, 3, 6, 12, 24, 48, 90, 90]);
        expect(snapshotRetryWait(20, 0, () => 1)).toBe(120_000);
    });

    it('waits for Retry-After, whatever else asks meanwhile (34)', async () => {
        answer = async () => Promise.reject(Object.assign(new ChatTransportError('rateLimited'), { retryAfter: 60 }));
        sync.live(false);
        await vi.advanceTimersByTimeAsync(0);
        answer = async () => page();
        sync.live(true);
        sync.focus();
        await sync.refresh();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(asked).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1500);
        expect(asked).toHaveLength(2);
    });

    it('runs one request at a time, and once more for everything asked during it', async () => {
        let finish!: (value: ChatV2StaffAlertsPage) => void;

        answer = () => new Promise((resolve) => {
            finish = resolve;
        });
        sync.live(false);
        await vi.advanceTimersByTimeAsync(0);

        const refreshed = vi.fn();

        void sync.refresh().then(refreshed);
        void sync.refresh().then(refreshed);
        await vi.advanceTimersByTimeAsync(1000);
        expect(asked).toHaveLength(1);

        answer = async () => page();
        finish(page());
        await vi.advanceTimersByTimeAsync(0);
        expect(asked).toHaveLength(2);
        expect(refreshed).toHaveBeenCalledTimes(2);
    });

    it('gives up on a request that never answers', async () => {
        // The transport rejects as soon as the signal aborts.
        const signals: AbortSignal[] = [];
        const hanging = new StaffAlertSync({
            fetchPage: (_input, signal) => {
                signals.push(signal);

                return new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new ChatTransportError('temporary')));
                });
            },
            getMark: () => 0,
            onSnapshot,
        });

        hanging.start();
        hanging.live(false);
        await vi.advanceTimersByTimeAsync(31_500);
        expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
        hanging.stop();
    });

    it('drops an answer that comes after a stop, and asks nothing more (33, 78)', async () => {
        let finish!: (value: ChatV2StaffAlertsPage) => void;

        answer = () => new Promise((resolve) => {
            finish = resolve;
        });
        sync.live(false);
        await vi.advanceTimersByTimeAsync(0);
        sync.stop();
        finish(page());
        sync.focus();
        sync.live(true);
        await sync.refresh();
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(asked).toHaveLength(1);
        expect(onSnapshot).not.toHaveBeenCalled();
    });

    it('goes back with `since` over a list read that the first snapshot could not check', async () => {
        const endRead = sync.beginRead();

        await vi.advanceTimersByTimeAsync(2000);
        endRead();
        sync.live(false);
        await vi.advanceTimersByTimeAsync(120_000);

        // The list was asked for at 0 s; the first watermark is from 2 s.
        expect(asked[1]!.since).toBe(new Date(START).toISOString());
        expect(sinceBefore('2026-12-27T03:00:00.000Z', 1500)).toBe('2026-12-27T02:59:58.500Z');
    });

    it('goes back over a read that is still running, but not over one that a snapshot covered', async () => {
        sync.live(false);
        await vi.advanceTimersByTimeAsync(10_000);
        sync.beginRead()();
        await vi.advanceTimersByTimeAsync(100_000);

        const endRead = sync.beginRead();

        await vi.advanceTimersByTimeAsync(10_000);
        expect(asked[1]!.since).toBe(new Date(START).toISOString());
        endRead();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(asked[2]!.since).toBe(new Date(START + 110_000).toISOString());
    });

    it('measures the server clock, ignoring noise and answers that took too long', async () => {
        const offset = () => onSnapshot.mock.calls.at(-1)![0].clockOffsetMs as number;
        const ahead = (ms: number) => async () => page({ serverTime: new Date(Date.now() + ms).toISOString() });

        answer = ahead(60_000);
        sync.live(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(offset()).toBe(60_000);

        answer = ahead(60_400);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(offset()).toBe(60_000);

        answer = async () => {
            vi.setSystemTime(Date.now() + 25_000);

            return page();
        };
        await vi.advanceTimersByTimeAsync(120_000);
        expect(offset()).toBe(60_000);

        answer = ahead(-3000);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(offset()).toBe(-3000);
    });
});
