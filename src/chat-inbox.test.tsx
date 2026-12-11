import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatConversation } from './chat.type.ts';

import { ChatInbox } from './chat-inbox.tsx';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider } from './chat-provider.tsx';
import { ChatTransportError } from './chat-transport.error.ts';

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

    function renderInbox(props: React.ComponentProps<typeof ChatInbox>, appearance: 'dark' | 'classic' = 'dark') {
        return render(
            <ChatProvider transport={transport} me={ME} appearance={appearance}>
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

    it('keeps the classic look: browser notifications switch on top, no title or search', async () => {
        renderInbox({ kind: 'order' }, 'classic');

        await screen.findAllByText('CNL-48213', undefined, { timeout: 10_000 });
        expect(screen.getByRole('switch')).toBeTruthy();
        expect(screen.getByText('Browser notifications')).toBeTruthy();
        expect(screen.queryByPlaceholderText('Search conversations')).toBeNull();
    }, 15_000);

    it('remembers the browser notifications choice once the browser allows it', async () => {
        vi.stubGlobal('Notification', Object.assign(vi.fn(), { permission: 'granted', requestPermission: vi.fn() }));
        renderInbox({ kind: 'order' }, 'classic');

        fireEvent.click(await screen.findByRole('switch'));

        await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'));
        expect(JSON.parse(window.localStorage.getItem('cnl-chat-alerts') ?? '{}')).toMatchObject({ desktop: true });
        vi.unstubAllGlobals();
        window.localStorage.clear();
    });

    it('shows migrating copy and retries when connect fails with migrating', async () => {
        vi.spyOn(transport, 'connect')
            .mockRejectedValueOnce(new ChatTransportError('migrating'))
            .mockResolvedValueOnce(undefined);
        renderInbox({ kind: 'order' });

        expect(await screen.findByText('Chat is moving, back in a few minutes.')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findAllByText('CNL-48213', undefined, { timeout: 10_000 })).toBeTruthy();
    }, 15_000);

    it('calls listConversations with the staff search query on submit and restores on clear', async () => {
        const listSpy = vi.spyOn(transport, 'listConversations');

        renderInbox({}, 'classic');
        await screen.findAllByText('CNL-48213');

        const input = screen.getByPlaceholderText('Order code or email');

        fireEvent.change(input, { target: { value: 'CNL-47120' } });
        fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });

        await waitFor(() => expect(listSpy).toHaveBeenCalledWith({ search: 'CNL-47120' }));
        await waitFor(() => expect(screen.queryByText('CNL-48213')).toBeNull());
        expect(screen.getByText('CNL-47120')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'close-circle' }));

        expect(await screen.findByText('CNL-48213')).toBeTruthy();
    });

    it('ignores whitespace-only search input in staff mode', async () => {
        const listSpy = vi.spyOn(transport, 'listConversations');

        renderInbox({}, 'classic');
        await screen.findAllByText('CNL-48213');
        const initialCalls = listSpy.mock.calls.length;

        const input = screen.getByPlaceholderText('Order code or email');

        fireEvent.change(input, { target: { value: '   ' } });
        fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });

        expect(listSpy).toHaveBeenCalledTimes(initialCalls);
    });
});
