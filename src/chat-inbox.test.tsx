import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatConversation } from './chat.type.ts';

import { ChatInbox } from './chat-inbox.tsx';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider } from './chat-provider.tsx';

const ME = { id: 'me', name: 'Me' };

describe('ChatInbox', () => {
    let transport: MockChatTransport;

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
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
    });

    function renderInbox(props: React.ComponentProps<typeof ChatInbox>) {
        return render(
            <ChatProvider transport={transport} me={ME}>
                <ChatInbox openGeneral={false} {...props} />
            </ChatProvider>,
        );
    }

    function rowTitles(): string[] {
        return screen.getAllByRole('button').flatMap(button => (button.closest('nav') ? [button.textContent ?? ''] : []));
    }

    it('shows only one kind of chat, without the filter, when given a kind', async () => {
        renderInbox({ kind: 'order' });

        await screen.findAllByText('CNL-48213', undefined, { timeout: 10_000 });
        expect(rowTitles().every(title => title.includes('CNL-'))).toBe(true);
        expect(screen.queryByText('All')).toBeNull();
    }, 15_000);

    it('opens the newest chat and reports it when told to select first', async () => {
        const shown = vi.fn<(conversation: ChatConversation | null) => void>();

        renderInbox({ kind: 'order', selectFirst: true, onConversationSelected: shown });

        await waitFor(() => expect(shown).toHaveBeenCalledWith(expect.objectContaining({ id: 'ORDER-48213' })));
        expect(shown).toHaveBeenCalledTimes(1);
    });

    it('opens the conversation it is pointed at', async () => {
        const older: ChatConversation = { id: 'ORDER-47120', kind: 'order', title: 'CNL-47120', participants: [ME], unreadCount: 0, updatedAt: new Date(0).toISOString() };
        const open = vi.spyOn(transport, 'openConversation').mockResolvedValue(older);
        const shown = vi.fn<(conversation: ChatConversation | null) => void>();

        renderInbox({ kind: 'order', selectFirst: true, focusConversationId: 'remote-47120', onConversationSelected: shown });

        await waitFor(() => expect(shown).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'ORDER-47120' })));
        expect(open).toHaveBeenCalledWith({ conversationId: 'remote-47120' });
        // The link wins over "select first": the newest chat never opened on the way.
        expect(shown).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'ORDER-48213' }));
    });

    it('reports a chat the user picks', async () => {
        const picked = vi.fn<(conversation: ChatConversation) => void>();

        renderInbox({ kind: 'order', onSelectConversation: picked });
        fireEvent.click((await screen.findAllByText('CNL-47120'))[0]!.closest('button')!);

        expect(picked).toHaveBeenCalledWith(expect.objectContaining({ id: 'ORDER-47120' }));
    });
});
