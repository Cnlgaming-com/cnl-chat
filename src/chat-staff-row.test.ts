import { describe, expect, it } from 'vitest';

import type { ChatV2Conversation, ChatV2Signal } from './chat-v2.operations.ts';

import { keepListPlace } from './chat-list-scroll.ts';
import { applyFollowSignal, applyInboxSignal, isWithinList, mergeStaffReaders, mergeStaffRow, StaffRowBuffer } from './chat-staff-row.ts';

const T0 = '2026-12-27T03:00:00.000Z';
const T1 = '2026-12-27T04:00:00.000Z';

function row(extra: Partial<ChatV2Conversation> = {}): ChatV2Conversation {
    return {
        id: 'a', channel: 'GENERAL', latestMessageSequence: 's1', lastMessageAt: T0, lastReadSequence: 's1', unreadCount: 0, unreadCountCapped: false,
        done: false, doneRevision: 0, markDoneAvailable: true, revision: 5, followVersion: 2, following: false, ...extra,
    };
}

const message: ChatV2Signal = {
    kind: 'INBOX', conversationId: 'a', revision: 6, channel: 'GENERAL', done: false,
    lastMessage: { id: 'm2', kind: 'CUSTOMER', sequence: 's2', sentAt: T1, preview: 'Hello', hasAttachment: false },
};

describe('staff row merge', () => {
    it('merges the conversation, follow and read mark each by its own version', () => {
        const merged = mergeStaffRow(
            row({ revision: 7, latestMessageSequence: 's3', following: false, followVersion: 2, lastReadSequence: 's3' }),
            row({ revision: 6, latestMessageSequence: 's2', following: true, followVersion: 3, lastReadSequence: 's2' }),
        );

        expect(merged).toMatchObject({ revision: 7, latestMessageSequence: 's3', following: true, followVersion: 3, lastReadSequence: 's3' });
    });

    it('applies a follow that arrives before an older message (65)', () => {
        const followed = applyFollowSignal(row(), { kind: 'FOLLOW', conversationId: 'a', following: true, followVersion: 3 })!;
        const both = applyInboxSignal(followed, message)!;

        expect(both).toMatchObject({ following: true, followVersion: 3, revision: 6, latestMessageSequence: 's2', lastMessageAt: T1 });
        expect(applyFollowSignal(both, { kind: 'FOLLOW', conversationId: 'a', following: false, followVersion: 2 })).toBeNull();
        expect(applyInboxSignal(both, message)).toBeNull();
    });

    it('closes the work on Done, with its saved time in place of an earlier one, and opens it again on the next message', () => {
        const DONE_AT = '2026-12-27T03:05:00.000Z';
        const done = applyInboxSignal(row({ doneAt: '2026-12-26T00:00:00.000Z' }), { kind: 'INBOX', conversationId: 'a', revision: 6, channel: 'GENERAL', done: true, doneAt: DONE_AT, lastMessage: { ...message.lastMessage!, sequence: 's1', sentAt: T0 } })!;

        expect(done).toMatchObject({ done: true, doneAt: DONE_AT, markDoneAvailable: false, doneThroughSequence: 's1' });
        expect(applyInboxSignal(done, { ...message, revision: 7 })).toMatchObject({ done: false, markDoneAvailable: true });
    });

    it('opens the work again when an agent writes in a done chat, which stays done', () => {
        const done = row({ done: true, markDoneAvailable: false, doneThroughSequence: 's1' });
        const reply: ChatV2Signal = { ...message, done: true, hasOpenWork: true, lastMessage: { ...message.lastMessage!, kind: 'AGENT' } };

        expect(applyInboxSignal(done, reply)).toMatchObject({ done: true, markDoneAvailable: true, doneThroughSequence: 's1' });
        expect(applyInboxSignal(done, reply, false)).toMatchObject({ markDoneAvailable: false });
        // Done and the reply after it merged into one signal.
        expect(applyInboxSignal(row(), reply)).toMatchObject({ done: true, markDoneAvailable: true });
        expect(applyInboxSignal(row(), { ...reply, hasOpenWork: false })).toMatchObject({ markDoneAvailable: false, doneThroughSequence: 's2' });
    });

    it('adds a chat only at or above the loaded part of its list, in the backend\'s order (44)', () => {
        const list = { bottom: { at: Date.parse(T0), id: 'm' } };

        expect(isWithinList(list, { at: Date.parse(T1), id: 'a' })).toBe(true);
        expect(isWithinList(list, { at: Date.parse(T0), id: 'z' })).toBe(true);
        expect(isWithinList(list, { at: Date.parse(T0), id: 'a' })).toBe(false);
        expect(isWithinList({ bottom: null }, { at: 0, id: 'a' })).toBe(true);
    });
});

describe('StaffRowBuffer', () => {
    const inbox = (id: string, revision: number): ChatV2Signal => ({ kind: 'INBOX', conversationId: id, revision, channel: 'GENERAL', lastMessage: { id: 'm', kind: 'CUSTOMER', sequence: 's9', sentAt: '2026-12-27T03:00:00.000Z', preview: `v${revision}`, hasAttachment: false } });
    const follow = (id: string, followVersion: number, following = true): ChatV2Signal => ({ kind: 'FOLLOW', conversationId: id, following, followVersion });

    it('applies each group by its own version, whatever came last', () => {
        const buffer = new StaffRowBuffer();

        buffer.beginRead();
        [inbox('a', 7), inbox('a', 6), follow('a', 3, false), follow('a', 2)].forEach(signal => buffer.keepSignal(signal));

        expect(buffer.apply(row({ id: 'a', revision: 5, followVersion: 1, following: true }))).toMatchObject({ revision: 7, lastMessage: { preview: 'v7' }, followVersion: 3, following: false });
        expect(buffer.apply(row({ id: 'a', revision: 8, followVersion: 4, following: true }))).toMatchObject({ revision: 8, followVersion: 4, following: true });
    });

    it('forgets conversations once the last read has ended, and keeps nothing without one', () => {
        const buffer = new StaffRowBuffer();

        buffer.keepSignal(inbox('a', 7));
        expect(buffer.rows()).toEqual([]);

        const ends = [buffer.beginRead(), buffer.beginRead()];

        buffer.keepSignal(inbox('a', 7));
        ends[0]!();
        ends[0]!();
        expect(buffer.rows()).toHaveLength(1);
        ends[1]!();
        expect(buffer.rows()).toEqual([]);
    });

    it('stays bounded, letting the oldest go', () => {
        const buffer = new StaffRowBuffer();

        buffer.beginRead();
        for (let index = 0; index < 600; index += 1) {
            buffer.keepSignal(inbox(`c${index}`, 7));
            buffer.keepSignal(follow(`c${index}`, 7));
        }

        expect(buffer.rows()).toHaveLength(500);
        expect(buffer.apply(row({ id: 'c0', followVersion: 0, following: false })).following).toBe(false);
        expect(buffer.apply(row({ id: 'c599', followVersion: 0, following: false })).following).toBe(true);
    });
});

describe('keepListPlace (47)', () => {
    /** Rows of 50 px in the given order. A name with `*` has a new sort key. */
    const list = (...names: string[]) => names.map((name, index) => ({ id: name.replace('*', ''), key: name, top: index * 50, height: 50 }));

    it('stays at the top when a row is added there', () => {
        expect(keepListPlace(0, list('a', 'b', 'c'), list('new', 'a', 'b', 'c'))).toBe(0);
    });

    it('keeps the first visible row where it was when rows are added above or move up past it', () => {
        expect(keepListPlace(60, list('a', 'b', 'c', 'd'), list('new', 'a', 'b', 'c', 'd'))).toBe(110);
        expect(keepListPlace(60, list('a', 'b', 'c', 'd'), list('d*', 'a', 'b', 'c'))).toBe(110);
    });

    it('keeps the next row when the first visible one is the one that moves up', () => {
        // b (10 px cut off) was first and c came 40 px below the top edge. It still does.
        expect(keepListPlace(60, list('a', 'b', 'c', 'd'), list('b*', 'a', 'c', 'd'))).toBe(60);
    });

    it('does not move for changes below the view, or a row above it that moves within the part above', () => {
        expect(keepListPlace(60, list('a', 'b', 'c'), list('a', 'b', 'c', 'd'))).toBe(60);
        expect(keepListPlace(110, list('a', 'b', 'c', 'd'), list('b*', 'a', 'c', 'd'))).toBe(110);
    });

    it('passes over rows that are gone', () => {
        expect(keepListPlace(60, list('a', 'b', 'c', 'd'), list('a', 'd'))).toBe(0);
    });
});

describe('mergeStaffReaders', () => {
    const reader = (agentId: string, lastReadSequence: string, name = agentId) => ({ agentId, name, lastReadSequence });

    it('moves each mark only forward, takes a new name, keeps who is missing, newest mark first', () => {
        expect(mergeStaffReaders(undefined, [])).toEqual([]);
        expect(mergeStaffReaders([reader('a', 's5'), reader('b', 's2')], [reader('a', 's3', 'Anna'), reader('c', 's4')]))
            .toEqual([reader('a', 's5', 'Anna'), reader('c', 's4'), reader('b', 's2')]);
    });
});
