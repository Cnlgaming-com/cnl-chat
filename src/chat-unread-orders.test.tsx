import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatEventListener } from './chat.type.ts';

import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider, useChat } from './chat-provider.tsx';
import { ChatUnreadOrders } from './chat-unread-orders.tsx';

const ME = { id: 'me', name: 'Me' };

function Total() {
    return <output>{useChat().totalUnread}</output>;
}

describe('ChatUnreadOrders', () => {
    afterEach(cleanup);

    it('lists Order chats with unread messages, opens one, and goes back', async () => {
        const transport = createMockChatTransport({ latencyMs: 0, autoReply: false });
        const listeners = new Set<ChatEventListener>();
        const subscribe = transport.subscribe;
        const onSelect = vi.fn();

        transport.subscribe = (listener) => {
            listeners.add(listener);

            return subscribe(listener);
        };

        const view = (activeOrderId?: string) => (
            <ChatProvider transport={transport} me={ME}>
                <Total />
                <ChatUnreadOrders activeOrderId={activeOrderId} onSelect={onSelect} />
            </ChatProvider>
        );
        const { rerender } = render(view());

        expect(screen.queryByRole('navigation')).toBeNull();
        act(() => listeners.forEach(listener => listener({
            type: 'unread',
            unread: {
                total: 7,
                isCapped: false,
                conversations: [
                    { remoteId: 'r1', kind: 'order', orderId: 'o1', orderCode: 'ORD-1', unreadCount: 3 },
                    { remoteId: 'r2', kind: 'general', unreadCount: 4 },
                ],
            },
        })));

        // Counts chats this page never opened.
        expect(screen.getByRole('status').textContent).toBe('7');
        expect(screen.getAllByRole('button')).toHaveLength(1);
        fireEvent.click(screen.getByText('ORD-1'));
        expect(onSelect).toHaveBeenCalledWith({ orderId: 'o1', orderCode: 'ORD-1' });

        rerender(view('o1'));
        expect(screen.queryByText('ORD-1')).toBeNull();
        fireEvent.click(screen.getByText('Back to general chat'));
        expect(onSelect).toHaveBeenLastCalledWith(null);
        transport.disconnect();
    });
});
