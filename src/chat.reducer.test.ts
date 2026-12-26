import { describe, expect, it } from 'vitest';

import type { ChatConversation, ChatMessage } from './chat.type.ts';

import { createThreadState, threadReducer, upsertConversation } from './chat.reducer.ts';

function message(id: string, createdAt: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return {
        id,
        conversationId: 'c',
        senderId: 'me',
        senderName: 'Me',
        kind: 'text',
        text: id,
        reactions: [],
        createdAt,
        delivery: 'sent',
        ...extra,
    };
}

const user = { id: 'them', name: 'Them' };

describe('threadReducer', () => {
    it('replaces the optimistic copy instead of duplicating it when the server echoes', () => {
        const optimistic = message('local-1', '2026-11-01T10:00:00Z', { clientId: 'local-1', delivery: 'sending' });
        const saved = message('server-1', '2026-11-01T10:00:01Z', { clientId: 'local-1' });
        const state = threadReducer(
            threadReducer(createThreadState(), { type: 'upsert', message: optimistic }),
            { type: 'upsert', message: saved },
        );

        expect(state.messages).toEqual([saved]);
    });

    it('keeps messages that arrived while the first page loaded, and prefers the loaded copy', () => {
        const early = message('local-1', '2026-11-01T10:00:05Z', { clientId: 'local-1', delivery: 'sending' });
        const live = message('m2', '2026-11-01T10:00:02Z', { text: 'old copy' });
        const loading = [early, live].reduce((state, next) => threadReducer(state, { type: 'upsert', message: next }), createThreadState());
        const page = [message('m1', '2026-11-01T10:00:00Z'), message('m2', '2026-11-01T10:00:02Z')];
        const state = threadReducer(loading, { type: 'load-success', messages: page, hasMore: false });

        expect(state.messages.map(item => [item.id, item.text])).toEqual([['m1', 'm1'], ['m2', 'm2'], ['local-1', 'local-1']]);
    });

    it('keeps one copy when the live refetch delivers my message before its send returns', () => {
        const optimistic = message('local-1', '2026-11-01T10:00:00Z', { clientId: 'local-1', delivery: 'sending' });
        const fromRefetch = message('server-1', '2026-11-01T10:00:01Z');
        const fromSend = message('server-1', '2026-11-01T10:00:01Z', { clientId: 'local-1' });
        const afterRefetch = threadReducer(
            threadReducer(createThreadState(), { type: 'upsert', message: optimistic }),
            { type: 'upsert', message: fromRefetch },
        );
        const state = threadReducer(afterRefetch, { type: 'upsert', message: fromSend });

        expect(state.messages).toEqual([fromSend]);
    });

    it('keeps the client id when a later update of the same message lacks it', () => {
        const saved = message('server-1', '2026-11-01T10:00:00Z', { clientId: 'local-1' });
        const state = threadReducer(
            threadReducer(createThreadState(), { type: 'upsert', message: saved }),
            { type: 'upsert', message: message('server-1', '2026-11-01T10:00:00Z') },
        );

        expect(state.messages[0]?.clientId).toBe('local-1');
    });

    it('clears the failure reason when a message is resent', () => {
        const failed = message('local-1', '2026-11-01T10:00:00Z', { clientId: 'local-1', delivery: 'failed', failureReason: 'temporary' });
        const state = threadReducer(
            threadReducer(createThreadState(), { type: 'upsert', message: failed }),
            { type: 'resend', clientId: 'local-1' },
        );

        expect(state.messages[0]?.delivery).toBe('sending');
        expect(state.messages[0]).not.toHaveProperty('failureReason');
    });

    it('applies a repeated event only once', () => {
        const incoming = message('a', '2026-11-01T10:00:00Z');
        const state = threadReducer(
            threadReducer(createThreadState(), { type: 'upsert', message: incoming }),
            { type: 'upsert', message: incoming },
        );

        expect(state.messages).toHaveLength(1);
    });

    it('keeps messages in time order when one arrives late', () => {
        const state = threadReducer(
            threadReducer(createThreadState(), { type: 'upsert', message: message('later', '2026-11-01T11:00:00Z') }),
            { type: 'upsert', message: message('earlier', '2026-11-01T10:00:00Z') },
        );

        expect(state.messages.map(item => item.id)).toEqual(['earlier', 'later']);
    });

    it('prepends history without duplicates and clears the loading flag', () => {
        const existing = message('b', '2026-11-01T11:00:00Z');
        const loading = threadReducer(
            { ...createThreadState(), messages: [existing], hasMore: true },
            { type: 'older-start' },
        );
        const state = threadReducer(loading, {
            type: 'older-success',
            messages: [message('a', '2026-11-01T10:00:00Z'), existing],
            hasMore: false,
        });

        expect(state.messages.map(item => item.id)).toEqual(['a', 'b']);
        expect(state.hasMore).toBe(false);
        expect(state.isLoadingOlder).toBe(false);
    });

    it('marks a send as failed and can discard it', () => {
        const optimistic = message('local-1', '2026-11-01T10:00:00Z', { clientId: 'local-1', delivery: 'sending' });
        const failed = threadReducer(
            threadReducer(createThreadState(), { type: 'upsert', message: optimistic }),
            { type: 'patch', clientId: 'local-1', patch: { delivery: 'failed' } },
        );

        expect(failed.messages[0]?.delivery).toBe('failed');
        expect(threadReducer(failed, { type: 'remove', clientId: 'local-1' }).messages).toEqual([]);
    });

    it('clears a typing indicator when that person\'s message arrives', () => {
        const typing = threadReducer(createThreadState(), { type: 'typing', user, isTyping: true });

        expect(typing.typingUsers).toEqual([user]);
        expect(threadReducer(typing, {
            type: 'upsert',
            message: message('a', '2026-11-01T10:00:00Z', { senderId: 'them' }),
        }).typingUsers).toEqual([]);
    });

    it('doesn\'t list someone twice for repeated typing events', () => {
        const once = threadReducer(createThreadState(), { type: 'typing', user, isTyping: true });

        expect(threadReducer(once, { type: 'typing', user, isTyping: true }).typingUsers).toEqual([user]);
    });

    it('moves a read sequence forward only', () => {
        const state = threadReducer(createThreadState({ peerLastReadSequence: '01B' }), { type: 'read', sequence: '01A' });

        expect(state.peerLastReadSequence).toBe('01B');
        expect(threadReducer(state, { type: 'read', sequence: '01C' }).peerLastReadSequence).toBe('01C');
    });

    it('never moves a read receipt backwards', () => {
        const state = threadReducer(createThreadState({ peerLastReadAt: '2026-11-01T12:00:00Z' }), { type: 'read', readAt: '2026-11-01T10:00:00Z' });

        expect(state.peerLastReadAt).toBe('2026-11-01T12:00:00Z');
    });

    it('keeps the unread divider where it was set when the thread opened', () => {
        const loaded = threadReducer(createThreadState(), { type: 'load-success', messages: [], hasMore: false, unreadAnchorId: 'a' });

        expect(threadReducer(loaded, { type: 'upsert', message: message('b', '2026-11-01T10:00:00Z') }).unreadAnchorId).toBe('a');
    });

    it('stores loadFailure on load-error and clears it on load-start', () => {
        const failed = threadReducer(createThreadState(), { type: 'load-error', reason: 'migrating' });

        expect(failed.status).toBe('error');
        expect(failed.loadFailure).toBe('migrating');

        const reloading = threadReducer(failed, { type: 'load-start' });

        expect(reloading.status).toBe('loading');
        expect(reloading.loadFailure).toBeUndefined();
    });
});

describe('upsertConversation', () => {
    const conversation = (id: string, updatedAt: string): ChatConversation => ({
        id,
        kind: 'order',
        title: id,
        participants: [],
        unreadCount: 0,
        updatedAt,
    });

    it('moves an updated conversation to the top without duplicating it', () => {
        const list = [conversation('a', '2026-11-01T12:00:00Z'), conversation('b', '2026-11-01T11:00:00Z')];
        const next = upsertConversation(list, conversation('b', '2026-11-01T13:00:00Z'));

        expect(next.map(item => item.id)).toEqual(['b', 'a']);
    });

    it('puts chats with the same time in the backend\'s order only when asked (44)', () => {
        const at = '2026-11-01T12:00:00Z';
        const [a, b, c] = ['a', 'b', 'c'].map(id => ({ ...conversation(id, at), remoteId: id })) as [ChatConversation, ChatConversation, ChatConversation];

        for (const order of [[a, b, c], [c, a, b], [b, c, a]]) {
            expect(order.reduce<ChatConversation[]>((list, item) => upsertConversation(list, item, true), []).map(item => item.id)).toEqual(['c', 'b', 'a']);
        }
        // As before: the latest update first.
        expect([c, b, a].reduce<ChatConversation[]>((list, item) => upsertConversation(list, item), []).map(item => item.id)).toEqual(['a', 'b', 'c']);
    });
});
