import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatEvent, ChatMessage, ChatTransport, StaffAlertSnapshot, StaffAlertStore } from './chat.type.ts';

import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider, useChat } from './chat-provider.tsx';

const ME = { id: 'me', name: 'Me' };

function Total() {
    return <output>{useChat().totalUnread}</output>;
}

function createStore(status: StaffAlertSnapshot['status']) {
    const listeners = new Set<() => void>();
    let snapshot: StaffAlertSnapshot = { status, waiting: new Map(), unread: { order: 4, general: 3, total: 7 }, clockOffsetMs: 0 };
    const store: StaffAlertStore = {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        onArrival: () => () => undefined,
        refresh: async () => undefined,
    };

    return {
        store,
        set(next: Partial<StaffAlertSnapshot>) {
            snapshot = { ...snapshot, ...next };
            listeners.forEach(listener => listener());
        },
    };
}

/** One row on screen with 2 unread messages. */
function setUp(isOn: boolean, staffAlerts?: StaffAlertStore) {
    const mock = createMockChatTransport({ latencyMs: 0, autoReply: false });
    const listeners = new Set<(event: ChatEvent) => void>();
    const emit = (event: ChatEvent) => act(() => listeners.forEach(listener => listener(event)));
    const transport: ChatTransport = {
        ...mock,
        capabilities: { ...mock.capabilities, staffAlerts: isOn },
        ...(staffAlerts ? { staffAlerts } : {}),
        connect: async () => undefined,
        listConversations: async () => [],
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
    };

    render(<ChatProvider transport={transport} me={ME} alerts><Total /></ChatProvider>);
    emit({
        type: 'conversation',
        conversation: { id: 'ORDER-1', remoteId: 'r1', kind: 'order', title: 'ORD-1', participants: [], unreadCount: 2, updatedAt: '2026-12-01T00:00:00.000Z' },
    });

    return emit;
}

const total = () => screen.getByRole('status').textContent;

describe('ChatProvider with staffAlerts', () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        window.localStorage.clear();
    });

    it('counts every chat\'s unread messages, loaded or not, and follows the store', async () => {
        const { store, set } = createStore('loading');

        setUp(true, store);
        expect(total()).toBe('2');

        act(() => set({ status: 'ready' }));
        expect(total()).toBe('7');

        act(() => set({ unread: { order: 0, general: 3, total: 3 } }));
        expect(total()).toBe('3');
    });

    it('sums the rows when the store is off or missing (26)', () => {
        setUp(false, createStore('off').store);
        expect(total()).toBe('2');
        cleanup();
        setUp(false);
        expect(total()).toBe('2');
    });

    it.each([[true, { tag: 'cnl-chat:ORDER-1' }], [false, {}]])('tags desktop notifications per chat only with staffAlerts (%s)', (isOn, tag) => {
        const notify = vi.fn();

        window.localStorage.setItem('cnl-chat-alerts', JSON.stringify({ sound: false, desktop: true }));
        vi.stubGlobal('Notification', Object.assign(notify, { permission: 'granted', requestPermission: vi.fn() }));
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

        const emit = setUp(isOn);
        const message: ChatMessage = {
            id: 'm1', conversationId: 'ORDER-1', senderId: 'customer', senderName: 'Customer', senderRole: 'customer', kind: 'text', text: 'Hello?', reactions: [], delivery: 'sent', createdAt: '2026-12-01T00:00:01.000Z',
        };

        emit({ type: 'message:new', message });

        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith('Customer', { body: 'Hello?', icon: '/favicon.ico', ...tag });
    });
});
