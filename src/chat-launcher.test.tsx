import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatConversation, ChatEventListener } from './chat.type.ts';

import { ChatInbox } from './chat-inbox.tsx';
import { ChatLauncher } from './chat-launcher.tsx';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider } from './chat-provider.tsx';

const ME = { id: 'me', name: 'Me' };

describe('unread counts for screen readers', () => {
    let transport: MockChatTransport;
    const listeners = new Set<ChatEventListener>();

    beforeEach(() => {
        window.matchMedia ??= vi.fn().mockImplementation(() => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
        }));
        globalThis.ResizeObserver ??= class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });

        const subscribe = transport.subscribe;

        transport.subscribe = (listener) => {
            listeners.add(listener);

            return subscribe(listener);
        };
    });

    afterEach(() => {
        cleanup();
        listeners.clear();
        transport.disconnect();
    });

    function setUnread(total: number) {
        act(() => listeners.forEach(listener => listener({
            type: 'unread',
            unread: { total, isCapped: false, conversations: [{ remoteId: 'r1', kind: 'general', unreadCount: total }] },
        })));
    }

    describe('the launcher button', () => {
        it('names the unread count, in the singular too, and goes back to its plain name at zero', () => {
            render(<ChatProvider transport={transport} me={ME}><ChatLauncher /></ChatProvider>);

            expect(screen.getByRole('button', { name: 'Live Support' })).toBeTruthy();

            setUnread(6);
            expect(screen.getByRole('button', { name: 'Live Support, 6 unread' })).toBeTruthy();

            setUnread(1);
            expect(screen.getByRole('button', { name: 'Live Support, 1 unread' })).toBeTruthy();

            setUnread(0);
            expect(screen.getByRole('button', { name: 'Live Support' })).toBeTruthy();
        });

        it('keeps the badge number from being read a second time', async () => {
            const { container } = render(<ChatProvider transport={transport} me={ME}><ChatLauncher /></ChatProvider>);

            setUnread(6);

            await waitFor(() => {
                const badges = container.querySelectorAll('sup');

                expect(badges.length).toBeGreaterThan(0);
                badges.forEach(badge => expect(badge.getAttribute('aria-hidden')).toBe('true'));
            });
        });

        it('uses the host app\'s translation for the count', () => {
            const translate = (key: string, values?: Record<string, string | number>) => (key === 'liveSupportUnread' ? `Hỗ trợ, ${values?.count} chưa đọc` : undefined);

            render(<ChatProvider transport={transport} me={ME} translate={translate as never}><ChatLauncher /></ChatProvider>);
            setUnread(3);
            expect(screen.getByRole('button', { name: 'Hỗ trợ, 3 chưa đọc' })).toBeTruthy();
        });
    });

    describe('inbox rows', () => {
        const conversation = (id: string, title: string, unreadCount: number): ChatConversation => ({
            id,
            kind: 'order',
            title,
            orderCode: title,
            participants: [ME],
            unreadCount,
            updatedAt: new Date(2000).toISOString(),
        });

        it.each(['dark', 'classic'] as const)('announces the unread count of a conversation (%s look)', async (appearance) => {
            vi.spyOn(transport, 'listConversations').mockResolvedValue([conversation('ORDER-1', 'CNL-1', 6), conversation('ORDER-2', 'CNL-2', 1), conversation('ORDER-3', 'CNL-3', 0)]);
            vi.spyOn(transport, 'listMessages').mockResolvedValue({ messages: [], hasMore: false });

            const { container } = render(<ChatProvider transport={transport} me={ME} appearance={appearance}><ChatInbox openGeneral={false} /></ChatProvider>);

            const row = async (title: string) => (await screen.findByText(title)).closest('button')!;

            expect((await row('CNL-1')).textContent).toContain('6 unread');
            expect((await row('CNL-2')).textContent).toContain('1 unread');
            expect((await row('CNL-3')).textContent).not.toContain('unread');
            // The number drawn on the row is hidden from screen readers: said once, in words.
            await waitFor(() => {
                expect(container.querySelectorAll('sup').length).toBeGreaterThan(0);
                container.querySelectorAll('sup').forEach(badge => expect(badge.getAttribute('aria-hidden')).toBe('true'));
            });
        });
    });
});
