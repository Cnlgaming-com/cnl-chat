import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatV2Conversation, ChatV2Signal, ChatV2UnreadChat, ChatV2WaitingChat } from './chat-v2.operations.ts';
import type { StaffAlertArrival } from './chat.type.ts';

import { StaffAlertState } from './chat-staff-alert.store.ts';

// Case numbers are the alert plan's (section 9).

const T0 = '2026-12-27T03:00:00.000Z';

function row(id: string, extra: Partial<ChatV2Conversation> = {}): ChatV2Conversation {
    return {
        id, channel: 'GENERAL', latestMessageSequence: 's1', lastMessageAt: T0, lastReadSequence: '', unreadCount: 0, unreadCountCapped: false,
        done: false, doneRevision: 0, markDoneAvailable: true, revision: 1, alert: null, ...extra,
    };
}

function waits(conversationId: string, revision: number, extra: Partial<ChatV2WaitingChat> = {}): ChatV2WaitingChat {
    return { conversationId, channel: 'GENERAL', waitingSince: T0, isNewSession: true, revision, ...extra };
}

function unread(conversationId: string, version: number, count: number, lastSequence = 's1', audibleSequence: string | null = lastSequence): ChatV2UnreadChat {
    return { conversationId, channel: 'ORDER', count, version, lastSequence, audibleSequence };
}

function inbox(conversationId: string, revision: number, isWaiting: boolean): ChatV2Signal {
    return { kind: 'INBOX', conversationId, revision, channel: 'GENERAL', alert: isWaiting ? { waitingSince: T0, isNewSession: false } : null };
}

function notice(conversationId: string, unreadVersion: number, unreadCount: number, sequence: string, audibleSequence: string | null = sequence, preview: string | null = 'Hi'): ChatV2Signal {
    return { kind: 'NEW_NOTICE', conversationId, channel: 'ORDER', unreadVersion, unreadCount, arrival: { sequence, audibleSequence, preview } };
}

/** `sequence`: read through here by this agent. `null`: a reply or Done cleared it. */
function readState(conversationId: string, unreadVersion: number, unreadCount: number, sequence: string | null): ChatV2Signal {
    return { kind: 'READ_STATE', conversationId, channel: 'ORDER', unreadVersion, unreadCount, sequence };
}

describe('StaffAlertState', () => {
    let state: StaffAlertState;
    let arrivals: StaffAlertArrival[];
    const onUnread = vi.fn();
    const onDoubt = vi.fn();

    function snapshot(content: { waiting?: ChatV2WaitingChat[]; unread?: ChatV2UnreadChat[]; changed?: ChatV2Conversation[] } = {}, mark = state.getMark()) {
        state.applySnapshot({ waiting: [], unread: [], changed: [], ...content }, mark);
    }

    beforeEach(() => {
        onUnread.mockReset();
        onDoubt.mockReset();
        arrivals = [];
        state = new StaffAlertState({ onUnread, onDoubt });
        state.onArrival(batch => arrivals.push(...batch));
    });

    it('keeps the highest version of signals out of order or sent twice (20)', () => {
        snapshot();
        state.applyInbox(inbox('a', 3, false));
        state.applyInbox(inbox('a', 2, true));
        state.applyNotice(readState('a', 12, 0, 's1'));
        state.applyNotice(notice('a', 11, 1, 's1'));
        state.applyNotice(notice('b', 5, 1, 's1'));
        state.applyNotice(notice('b', 5, 1, 's1'));

        expect(state.getSnapshot().waiting.size).toBe(0);
        expect(state.getSnapshot().unread).toEqual({ order: 1, general: 0, total: 1 });
        // A read does not make a message old news, and the double is announced only once.
        expect(arrivals.map(({ conversationId }) => conversationId)).toEqual(['a', 'b']);
    });

    it('keeps a signal that arrives during a snapshot, and clears what the snapshot no longer has (21, 22)', () => {
        snapshot({ waiting: [waits('done-elsewhere', 4), waits('asked-again', 4)], unread: [unread('done-elsewhere', 9, 2), unread('asked-again', 9, 1)] });

        const mark = state.getMark();

        state.applyInbox(inbox('asked-again', 6, true));
        state.applyNotice(notice('asked-again', 11, 2, 's2'));
        snapshot({}, mark);

        expect([...state.getSnapshot().waiting.keys()]).toEqual(['asked-again']);
        expect(state.getSnapshot().unread.total).toBe(2);
        expect(state.unreadOf('done-elsewhere')).toBe(0);
    });

    it('does not protect a chat by a signal that told nothing new', () => {
        snapshot({ waiting: [waits('a', 4)] });

        const mark = state.getMark();

        state.applyInbox(inbox('a', 4, true));
        snapshot({}, mark);

        expect(state.getSnapshot().waiting.size).toBe(0);
    });

    it('takes a chat back that a later snapshot lists on the version it already knew', () => {
        snapshot({ waiting: [waits('a', 4)], unread: [unread('a', 9, 1)] });
        snapshot();
        snapshot({ waiting: [waits('a', 4)], unread: [unread('a', 9, 1)] });

        expect(state.getSnapshot().waiting.has('a')).toBe(true);
        expect(state.unreadOf('a')).toBe(1);
    });

    it('uses the exact version of a changed chat, so its late signal is ignored', () => {
        snapshot({ waiting: [waits('a', 4)] });
        snapshot({ changed: [row('a', { revision: 6, alert: null })] });
        state.applyInbox(inbox('a', 5, true));

        expect(state.getSnapshot().waiting.size).toBe(0);
        expect(onDoubt).not.toHaveBeenCalled();
    });

    it('applies an unread signal soon after an unversioned clear, and asks again (66)', () => {
        vi.useFakeTimers();
        try {
            state.applyNotice(notice('a', 10, 3, 's3'));
            // The partial read v11 and the full read v12 happened elsewhere.
            snapshot();
            expect(state.unreadOf('a')).toBe(0);

            vi.advanceTimersByTime(4000);
            state.applyNotice(readState('a', 11, 1, 's2'));
            expect(state.unreadOf('a')).toBe(1);
            expect(onDoubt).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(10_000);
            snapshot();
            expect(state.unreadOf('a')).toBe(0);

            // Long after the clear a signal is simply news.
            vi.advanceTimersByTime(10_001);
            state.applyNotice(notice('a', 20, 1, 's9'));
            expect(state.unreadOf('a')).toBe(1);
            expect(onDoubt).toHaveBeenCalledTimes(1);
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('announces nothing on the first snapshot, then one toast and chime for a whole one', () => {
        snapshot({ unread: [unread('old', 1, 4, 's4')] });
        expect(arrivals).toEqual([]);

        snapshot({ unread: [unread('old', 1, 4, 's4'), unread('a', 5, 1, 's5'), unread('b', 6, 1, 's6', null)] });
        expect(arrivals).toEqual([
            { kind: 'order', conversationId: 'a', unreadCount: 1, toast: true, chime: true },
            { kind: 'order', conversationId: 'b', unreadCount: 1, toast: true, chime: false },
        ]);
    });

    it('names the chat when a snapshot finds one new message, with its text only if it is that message (37)', () => {
        snapshot();
        snapshot({
            waiting: [waits('new', 2, { customerName: 'Vinh', channel: 'ORDER', orderId: 'o-1', orderCode: 'ORD-1' })],
            unread: [unread('new', 5, 1, 's5')],
            changed: [row('new', { channel: 'ORDER', revision: 2, alert: { waitingSince: T0, isNewSession: true }, lastMessage: { id: 'm5', kind: 'CUSTOMER', sequence: 's5', sentAt: T0, preview: 'Where is it?', hasAttachment: false } })],
        });

        expect(arrivals).toEqual([{ kind: 'order', conversationId: 'new', customerName: 'Vinh', preview: 'Where is it?', unreadCount: 1, toast: true, chime: true }]);
        expect(state.getSnapshot().waiting.get('new')).toEqual({
            conversationId: 'new', kind: 'order', orderId: 'o-1', orderCode: 'ORD-1', customerName: 'Vinh', waitingSince: Date.parse(T0), isNewSession: true, revision: 2,
        });
    });

    it('chimes once for a question and its "thanks" merged into one signal, in either order (29)', () => {
        snapshot();
        state.applyNotice(notice('a', 5, 2, 's2', 's1', 'Where is it?'));
        state.applyNotice(notice('b', 5, 2, 's2', 's2', 'Where is it?'));

        expect(arrivals.map(({ conversationId, toast, chime, preview }) => [conversationId, toast, chime, preview])).toEqual([
            ['a', true, true, 'Where is it?'],
            ['b', true, true, 'Where is it?'],
        ]);
    });

    it('ends at 0 when a question is read at once, whichever signal comes first (29)', () => {
        snapshot();
        state.applyNotice(notice('a', 5, 1, 's1'));
        state.applyNotice(readState('a', 6, 0, 's1'));
        state.applyNotice(readState('b', 6, 0, 's1'));
        state.applyNotice(notice('b', 5, 1, 's1'));

        expect(state.getSnapshot().unread.total).toBe(0);
        expect(arrivals.map(({ conversationId }) => conversationId)).toEqual(['a', 'b']);
    });

    it.each([['a reply', 11], ['Done', 12]])('still announces a question whose notice comes after %s cleared it (29)', (_name, version) => {
        snapshot();
        state.applyNotice(readState('a', version, 0, null));
        state.applyNotice(notice('a', 10, 1, 's1'));
        state.applyNotice(notice('a', 10, 1, 's1'));

        expect(arrivals).toEqual([{ kind: 'order', conversationId: 'a', preview: 'Hi', unreadCount: 0, toast: true, chime: true }]);
        expect(state.getSnapshot().unread.total).toBe(0);
    });

    it('announces a message the open chat marked read before its notice came: the agent may be away (85)', () => {
        snapshot();
        state.applyRows([row('a', { latestMessageSequence: 's2', lastReadSequence: 's2' })]);
        state.applyNotice(notice('a', 10, 1, 's2'));
        state.applyNotice(readState('a', 11, 0, 's2'));
        state.applyNotice(notice('a', 10, 1, 's2'));

        expect(arrivals).toMatchObject([{ conversationId: 'a', unreadCount: 1, toast: true, chime: true }]);
        expect(state.unreadOf('a')).toBe(0);
    });

    describe('a snapshot asked before a signal and answered after it', () => {
        /** Unread as the server had it when the snapshot was asked. */
        const captured = { unread: [unread('a', 21, 1, 's1')] };
        const rings = () => arrivals.map(({ conversationId, isRead, toast, chime }) => [conversationId, isRead, toast, chime]);

        it.each([
            ['the snapshot, then its notice', ['snapshot', 'notice']],
            ['its notice, then the snapshot', ['notice', 'snapshot']],
        ] as const)('announces a message that the open chat read meanwhile once: %s', (_name, order) => {
            snapshot();
            const mark = state.getMark();

            state.applyNotice(readState('a', 22, 0, 's1'));
            order.forEach(step => (step === 'snapshot' ? snapshot(captured, mark) : state.applyNotice(notice('a', 21, 1, 's1'))));
            // Sent twice, and told by one more late snapshot.
            state.applyNotice(notice('a', 21, 1, 's1'));
            snapshot(captured, mark);

            expect(rings()).toEqual([['a', true, true, true]]);
            expect(state.getSnapshot().unread.total).toBe(0);
        });

        it('also when only the row told that it was read', () => {
            snapshot();
            const mark = state.getMark();

            state.applyRows([row('a', { lastReadSequence: 's1' })]);
            snapshot(captured, mark);
            expect(arrivals).toEqual([]);
            state.applyNotice(notice('a', 21, 1, 's1'));

            expect(arrivals).toHaveLength(1);
        });

        it('announces a message it lists itself, and not again by its notice', () => {
            snapshot();
            snapshot(captured);
            state.applyNotice(readState('a', 22, 0, 's1'));
            state.applyNotice(notice('a', 21, 1, 's1'));

            expect(rings()).toEqual([['a', undefined, true, true]]);
        });

        it.each([['', false], [', also one this agent had read', true]])('never announces a message that an agent answered meanwhile%s', (_name, isRead) => {
            snapshot();
            const mark = state.getMark();

            state.applyNotice(readState('a', 22, 0, null));
            if (isRead) {
                state.applyRows([row('a', { lastReadSequence: 's1' })]);
            }
            snapshot(captured, mark);
            state.applyNotice(notice('a', 21, 1, 's1'));

            expect(arrivals).toEqual([]);
        });

        it('still announces the next message after an answered one', () => {
            snapshot();
            const mark = state.getMark();

            state.applyNotice(readState('a', 22, 0, null));
            snapshot(captured, mark);
            state.applyNotice(notice('a', 23, 1, 's2'));

            expect(rings()).toEqual([['a', undefined, true, true]]);
        });

        it('never announces a message that was read before this page opened', () => {
            state.applyRows([row('a', { lastReadSequence: 's1' })]);
            snapshot(captured);
            state.applyNotice(notice('a', 21, 1, 's1'));

            expect(arrivals).toEqual([]);
        });
    });

    it('does not chime for a question read before a snapshot that has only a newer "thanks"', () => {
        snapshot();
        state.applyRows([row('a', { lastReadSequence: 's2' })]);
        snapshot({ unread: [unread('a', 12, 1, 's3', 's2')] });

        expect(arrivals).toMatchObject([{ conversationId: 'a', toast: true, chime: false }]);
    });

    it('gives one batch per snapshot with an item per chat, so the app can leave out an active one (37, 60, 71)', () => {
        const listener = vi.fn();

        snapshot();
        state.onArrival(listener);
        snapshot({ unread: [unread('active', 5, 1, 's5'), unread('quiet', 6, 1, 's6', null)] });

        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener.mock.calls[0]![0]).toEqual([
            { kind: 'order', conversationId: 'active', unreadCount: 1, toast: true, chime: true },
            { kind: 'order', conversationId: 'quiet', unreadCount: 1, toast: true, chime: false },
        ]);
        snapshot();
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('leaves the text out when the agent may not read it (30)', () => {
        snapshot();
        state.applyNotice(notice('a', 5, 1, 's1', 's1', null));

        expect(arrivals).toEqual([{ kind: 'order', conversationId: 'a', unreadCount: 1, toast: true, chime: true }]);
    });

    it('stays silent for a lost "thanks", alone or after an announced question (60)', () => {
        snapshot();
        state.applyNotice(notice('asked', 5, 1, 's1'));
        arrivals.length = 0;

        snapshot({ unread: [unread('asked', 6, 2, 's2', 's1')] });
        snapshot({ unread: [unread('asked', 6, 2, 's2', 's1'), unread('thanks', 7, 1, 's3', null)] });

        expect(arrivals.map(({ conversationId, toast, chime }) => [conversationId, toast, chime])).toEqual([['asked', true, false], ['thanks', true, false]]);
    });

    it('stays silent for a lost "thanks" after a question read before this page opened', () => {
        snapshot();
        snapshot({ unread: [unread('a', 6, 1, 's2', 's1')], changed: [row('a', { lastReadSequence: 's1' })] });

        expect(arrivals).toMatchObject([{ toast: true, chime: false }]);
    });

    it('announces a second question although the count is the same as before (61), and its late signal not again (62)', () => {
        snapshot({ unread: [unread('a', 5, 1, 's1')] });
        snapshot({ unread: [unread('a', 8, 1, 's2')] });
        expect(arrivals).toMatchObject([{ conversationId: 'a', toast: true, chime: true }]);

        state.applyNotice(notice('a', 8, 1, 's2'));
        state.applyNotice(notice('a', 7, 1, 's2'));
        expect(arrivals).toHaveLength(1);
    });

    it('lists the unread chats with their names, newest message first, and keeps an entry until it changes', () => {
        snapshot({ unread: [
            { ...unread('old', 5, 2, 's1'), orderId: 'o1', orderCode: 'ORDER-1', customerName: 'An' },
            { ...unread('new', 5, 1, 's3'), channel: 'GENERAL', customerName: 'Minh' },
        ] });

        const first = state.getSnapshot().unreadChats;

        expect([...first.values()]).toEqual([
            { conversationId: 'new', kind: 'general', customerName: 'Minh', count: 1 },
            { conversationId: 'old', kind: 'order', orderId: 'o1', orderCode: 'ORDER-1', customerName: 'An', count: 2 },
        ]);

        state.applyNotice(notice('old', 6, 3, 's4'));
        const second = state.getSnapshot().unreadChats;

        expect([...second].map(([id, { count }]) => [id, count])).toEqual([['old', 3], ['new', 1]]);
        expect(second.get('new')).toBe(first.get('new'));

        state.applyNotice(readState('old', 7, 0, 's4'));
        expect([...state.getSnapshot().unreadChats.keys()]).toEqual(['new']);
    });

    it('counts Order and general chats apart', () => {
        state.applyNotice(notice('order', 1, 2, 's1'));
        state.applyNotice({ ...notice('general', 1, 3, 's1'), channel: 'GENERAL' });

        expect(state.getSnapshot().unread).toEqual({ order: 2, general: 3, total: 5 });
    });

    it('tells a message its own page read first from one that a colleague handled (55)', () => {
        snapshot();
        state.applyNotice(readState('a', 5, 0, 's7'));
        state.applyNotice(notice('a', 4, 1, 's7', null, 'thanks'));
        state.applyNotice(readState('b', 5, 0, null));
        state.applyNotice(notice('b', 4, 1, 's8'));
        expect(arrivals.map(({ conversationId, unreadCount, isRead }) => [conversationId, unreadCount, isRead])).toEqual([['a', 0, true], ['b', 0, undefined]]);
    });

    it('refuses a notice without its values, which only a snapshot can tell', () => {
        expect(state.applyNotice({ kind: 'NEW_NOTICE', conversationId: 'a' })).toBe(false);
        expect(state.applyNotice({ kind: 'READ_STATE', conversationId: 'a' })).toBe(false);
    });

    it('returns the same snapshot until something changes (35)', () => {
        snapshot({ waiting: [waits('a', 4, { channel: 'ORDER' })], unread: [unread('a', 9, 1)] });

        const known = state.getSnapshot();
        const listener = vi.fn();

        state.subscribe(listener);
        onUnread.mockReset();
        snapshot({ waiting: [waits('a', 4, { channel: 'ORDER' })], unread: [unread('a', 9, 1)] });
        state.applyInbox({ ...inbox('a', 3, false), channel: 'ORDER' });

        expect(state.getSnapshot()).toBe(known);
        expect(listener).not.toHaveBeenCalled();
        expect(onUnread).not.toHaveBeenCalled();
    });

    it('forgets everything on a reset', () => {
        snapshot({ waiting: [waits('a', 4)], unread: [unread('a', 9, 1)] });
        state.reset('signedOut');

        expect(state.getSnapshot()).toMatchObject({ status: 'signedOut', unread: { total: 0 } });
        expect(state.getSnapshot().waiting.size).toBe(0);
    });
});
