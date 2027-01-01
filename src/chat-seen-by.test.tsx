import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { ChatConversation, ChatEvent, ChatMessage, ChatStaffReader, ChatTransport } from './chat.type.ts';

import { ChatInbox } from './chat-inbox.tsx';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider } from './chat-provider.tsx';

const ME = { id: 'me', name: 'Me' };
const MINH: ChatStaffReader = { id: 'a-1', name: 'Minh', lastReadSequence: 's3' };
const LAN: ChatStaffReader = { id: 'a-2', name: 'Lan', lastReadSequence: 's1' };

function chat(staffReaders?: ChatStaffReader[]): ChatConversation {
    return {
        id: 'c', remoteId: 'r', kind: 'general', title: 'Cara', participants: [], unreadCount: 0, updatedAt: '2026-12-01T00:00:03.000Z',
        peerLastReadSequence: 's2', ...(staffReaders ? { staffReaders } : {}),
    };
}

function message(id: string, sequence: string, extra: Partial<ChatMessage>): ChatMessage {
    return {
        id, conversationId: 'c', senderId: 'cust', senderName: 'Cara', senderRole: 'customer', kind: 'text', text: id, reactions: [], delivery: 'sent',
        createdAt: `2026-12-01T00:00:0${sequence.slice(1)}.000Z`, sequence, ...extra,
    };
}

const MINE = { senderId: 'me', senderName: 'Me', senderRole: 'staff' as const };
const MESSAGES = [message('asks', 's1', {}), message('mine', 's2', MINE), message('asks again', 's3', {}), message('mine again', 's4', MINE)];

async function open(readers: ChatStaffReader[] | undefined, isStaff = true) {
    const mock = createMockChatTransport({ latencyMs: 0, autoReply: false });
    const listeners = new Set<(event: ChatEvent) => void>();
    const transport: ChatTransport = {
        ...mock,
        isStaff,
        connect: async () => undefined,
        listConversations: async () => [chat(readers)],
        listMessages: async () => ({ messages: MESSAGES, hasMore: false }),
        markRead: async () => undefined,
        subscribe: (listener) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };

    window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
    render(<ChatProvider transport={transport} me={ME} alerts={false}><ChatInbox openGeneral={false} selectFirst /></ChatProvider>);
    await screen.findByText('mine again');

    return (next: ChatStaffReader[]) => act(() => listeners.forEach(listener => listener({ type: 'conversation', conversation: chat(next) })));
}

const bubble = (text: string) => within(screen.getByText(text).closest<HTMLElement>('[data-message-id]')!);

describe('who of the staff has seen a message', () => {
    afterEach(cleanup);

    it('shows an eye on the customer\'s messages, with the names on hover', async () => {
        await open([MINH, LAN]);

        expect(bubble('asks').getByTestId('seen-by').getAttribute('aria-label')).toBe('Seen by Minh, Lan');
        const mark = bubble('asks again').getByTestId('seen-by');

        fireEvent.mouseEnter(mark);
        expect((await screen.findByRole('tooltip')).textContent).toBe('Seen by Minh');
    });

    it('tells a colleague and the customer apart on my own messages', async () => {
        await open([MINH]);

        fireEvent.mouseEnter(bubble('mine').getByTestId('tick-read'));
        expect((await screen.findByRole('tooltip')).textContent).toBe('Read by the customer\nSeen by Minh');
        // Minh has not got this far, so the tick is as it always was.
        const last = bubble('mine again').getByTestId('tick-sent');

        expect(last.getAttribute('title')).toBeTruthy();
        expect(last.getAttribute('aria-label')).not.toContain('Minh');
    });

    it('follows a colleague live', async () => {
        const update = await open([]);

        expect(screen.queryAllByTestId('seen-by')).toEqual([]);
        update([{ ...MINH, lastReadSequence: 's4' }]);
        expect(screen.getAllByTestId('seen-by')).toHaveLength(2);
        expect(bubble('mine again').getByTestId('tick-sent').getAttribute('aria-label')).toBe('Not read by the customer yet. Seen by Minh');
    });

    it('shows nothing on an older backend, and never to a customer', async () => {
        await open(undefined);
        expect(screen.queryAllByTestId('seen-by')).toEqual([]);
        cleanup();
        await open([MINH, LAN], false);
        expect(screen.queryAllByTestId('seen-by')).toEqual([]);
        expect(document.body.innerHTML).not.toContain('Minh');
    });
});
