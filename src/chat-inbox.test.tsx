import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatConversation, ChatEvent, ChatTransport } from './chat.type.ts';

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

    it('reports the open chat again when a new message moves its latest activity', async () => {
        const shown = vi.fn<(conversation: ChatConversation | null) => void>();

        renderInbox({ kind: 'order', selectFirst: true, onConversationSelected: shown });
        await waitFor(() => expect(shown).toHaveBeenCalledTimes(1));
        const first = shown.mock.calls[0]![0]!;

        await act(async () => {
            await transport.sendMessage({ clientId: 'c-activity', conversationId: first.id, kind: 'text', text: 'New order question' });
        });

        await waitFor(() => expect(shown).toHaveBeenCalledTimes(2));
        expect(shown.mock.calls[1]![0]).toMatchObject({ id: first.id });
        expect(shown.mock.calls[1]![0]!.updatedAt).not.toBe(first.updatedAt);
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

    it('names the General chat supportTeamName on the customer side', async () => {
        render(
            <ChatProvider transport={transport} me={ME} supportTeamName="Acme Help">
                <ChatInbox openGeneral={false} />
            </ChatProvider>,
        );

        await screen.findAllByText('CNL-48213');
        expect(rowTitles().some(title => title.includes('Acme Help'))).toBe(true);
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
            .mockRejectedValueOnce(new ChatTransportError('migrating'));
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

    it('opens a server search result absent from ChatProvider conversations and keeps it open after clearing search', async () => {
        const recentConv: ChatConversation = {
            id: 'ORDER-recent',
            kind: 'order',
            title: 'CNL-RECENT',
            orderCode: 'CNL-RECENT',
            participants: [ME],
            unreadCount: 0,
            updatedAt: new Date(2000).toISOString(),
        };
        const oldConv: ChatConversation = {
            id: 'ORDER-old',
            kind: 'order',
            title: 'CNL-OLD',
            orderCode: 'CNL-OLD',
            participants: [ME],
            unreadCount: 0,
            updatedAt: new Date(1000).toISOString(),
        };
        const selectedSpy = vi.fn<(conversation: ChatConversation | null) => void>();

        vi.spyOn(transport, 'listConversations').mockImplementation(async (params) => {
            return params?.search === 'CNL-OLD' ? [oldConv] : [recentConv];
        });
        vi.spyOn(transport, 'listMessages').mockResolvedValue({ messages: [], hasMore: false });

        renderInbox({ onConversationSelected: selectedSpy }, 'classic');
        await screen.findByText('CNL-RECENT');

        const input = screen.getByPlaceholderText('Order code or email');

        fireEvent.change(input, { target: { value: 'CNL-OLD' } });
        fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });

        fireEvent.click((await screen.findByText('CNL-OLD')).closest('button')!);

        await waitFor(() => expect(selectedSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'ORDER-old' })));
        expect(screen.getByText('Your order was created: CNL-OLD.')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'close-circle' }));

        expect(await screen.findByText('CNL-RECENT')).toBeTruthy();
        expect(screen.getByText('Your order was created: CNL-OLD.')).toBeTruthy();
        expect(selectedSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'ORDER-old' }));
    });

    it('shows migrating copy and retries when inbox search fails with migrating', async () => {
        const originalList = transport.listConversations.bind(transport);
        let failSearch = true;

        vi.spyOn(transport, 'listConversations').mockImplementation(async (params) => {
            if (params?.search && failSearch) {
                throw new ChatTransportError('migrating');
            }

            return originalList(params);
        });

        renderInbox({}, 'classic');
        await screen.findAllByText('CNL-48213');

        const input = screen.getByPlaceholderText('Order code or email');

        fireEvent.change(input, { target: { value: 'CNL-47120' } });
        fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });

        expect(await screen.findByText('Chat is moving, back in a few minutes.')).toBeTruthy();

        failSearch = false;
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

        expect(await screen.findByText('CNL-47120')).toBeTruthy();
        expect(screen.queryByText('Chat is moving, back in a few minutes.')).toBeNull();
    });

    describe('with server search', () => {
        function chat(index: number, extra: Partial<ChatConversation> = {}): ChatConversation {
            return { id: `ORDER-${index}`, kind: 'order', title: `ORD-${index}`, participants: [ME, { id: `c${index}`, name: `Customer ${index}` }], unreadCount: 0, updatedAt: new Date(Date.UTC(2026, 10, 1) - index * 1000).toISOString(), ...extra };
        }

        function withSearch(page: NonNullable<MockChatTransport['listConversationPage']>) {
            const emitters = new Set<Parameters<MockChatTransport['subscribe']>[0]>();
            const subscribe = transport.subscribe;

            transport.capabilities = { ...transport.capabilities, conversationSearch: true };
            transport.listConversations = async () => [chat(1), chat(2, { notStarted: true })];
            transport.subscribe = (listener) => {
                const release = subscribe(listener);

                emitters.add(listener);

                return () => {
                    emitters.delete(listener);
                    release();
                };
            };
            transport.listConversationPage = vi.fn<typeof page>(async (options) => {
                const result = await page(options);

                result.conversations.forEach(conversation => emitters.forEach(listener => listener({ type: 'conversation', conversation })));

                return result;
            });

            return transport.listConversationPage;
        }

        it('finds an old chat the inbox has not loaded, in the classic look', async () => {
            const page = withSearch(async ({ search }) => ({ conversations: search ? [chat(900)].filter(item => item.title === search) : [chat(1)] }));

            renderInbox({ kind: 'order' }, 'classic');
            await screen.findByText('ORD-1');
            expect(screen.queryByText('ORD-2')).toBeNull();

            const box = screen.getByLabelText('Order code or email');

            fireEvent.change(box, { target: { value: 'ORD-900' } });
            await screen.findByText('ORD-900');
            expect(screen.queryByText('ORD-1')).toBeNull();
            expect(page).toHaveBeenLastCalledWith({ search: 'ORD-900', kind: 'order' });

            fireEvent.change(box, { target: { value: 'nothing' } });
            await screen.findByText('No conversations found.');

            fireEvent.change(box, { target: { value: '' } });
            await screen.findByText('ORD-1');
        }, 15_000);

        it.each(['dark', 'classic'] as const)('shows no date for a chat nobody has written in yet (%s)', async (appearance) => {
            // Search also finds chats with no message; the transport gives them the epoch so they sort last.
            withSearch(async ({ search }) => ({ conversations: search ? [chat(7, { updatedAt: new Date(0).toISOString() })] : [chat(1)] }));

            renderInbox({ kind: 'order' }, appearance);
            await screen.findByText('ORD-1');
            fireEvent.change(screen.getByLabelText('Order code or email'), { target: { value: 'ORD-7' } });

            // The time sits next to the title in both looks. Checking it is empty works in any timezone
            // and locale (the epoch reads "Jan 1" east of UTC and "Dec 31" west of it).
            const time = (await screen.findByText('ORD-7')).nextElementSibling;

            expect(time?.textContent).toBe('');
        }, 15_000);

        it('lists an Order nobody has written in yet when search finds it', async () => {
            withSearch(async ({ search }) => ({ conversations: search ? [chat(2, { notStarted: true, isOutsideInbox: true })] : [chat(1)] }));

            renderInbox({ kind: 'order' }, 'dark');
            await screen.findByText('ORD-1');
            expect(screen.queryByText('ORD-2')).toBeNull();

            fireEvent.change(screen.getByLabelText('Order code or email'), { target: { value: 'ORD-2' } });

            expect(await screen.findByText('ORD-2')).toBeTruthy();
            expect(screen.queryByText('ORD-1')).toBeNull();
        }, 15_000);

        it('loads the next page, and offers Retry when that fails', async () => {
            let fail = true;

            withSearch(async ({ cursor }) => {
                if (cursor && fail) {
                    fail = false;
                    throw new Error('busy');
                }

                return cursor ? { conversations: [chat(51)] } : { conversations: [chat(1)], nextCursor: 'p2' };
            });
            renderInbox({ kind: 'order' }, 'classic');

            fireEvent.click(await screen.findByText('Show more'));
            fireEvent.click(await screen.findByText('Retry'));
            await screen.findByText('ORD-51');
            expect(screen.getByText('ORD-1')).toBeTruthy();
            await waitFor(() => expect(screen.queryByText('Show more')).toBeNull());
        }, 15_000);

        it.each(['dark', 'classic'] as const)('labels the General tab search "Customer email", the Order tab "Order code or email" (%s)', async (appearance) => {
            const page = withSearch(async () => ({ conversations: [chat(1)] }));
            const view = renderInbox({ kind: 'general' }, appearance);

            const general = await screen.findByLabelText('Customer email');

            expect(general.getAttribute('placeholder')).toBe('Customer email');
            expect(screen.queryByLabelText('Order code or email')).toBeNull();
            fireEvent.change(general, { target: { value: 'cara@example' } });
            await waitFor(() => expect(page).toHaveBeenLastCalledWith({ search: 'cara@example', kind: 'general' }));

            view.unmount();
            renderInbox({ kind: 'order' }, appearance);

            expect((await screen.findByLabelText('Order code or email')).getAttribute('placeholder')).toBe('Order code or email');
            expect(screen.queryByLabelText('Customer email')).toBeNull();
        }, 15_000);

        it('switches the label with the All / Orders / General filter', async () => {
            withSearch(async () => ({ conversations: [chat(1)] }));
            renderInbox({}, 'classic');

            await screen.findByLabelText('Order code or email');
            fireEvent.click(screen.getByText('General'));
            await screen.findByLabelText('Customer email');
            fireEvent.click(screen.getByText('Orders'));
            await screen.findByLabelText('Order code or email');
            expect(screen.queryByLabelText('Customer email')).toBeNull();
        }, 15_000);
    });
});

describe('ChatInbox with staffAlerts', () => {
    const chat = (index: number, extra: Partial<ChatConversation> = {}): ChatConversation => ({
        id: `ORDER-${index}`, remoteId: `r${index}`, kind: 'order', title: `ORD-${index}`, participants: [ME], unreadCount: 0,
        updatedAt: new Date(Date.UTC(2026, 11, 1) - index * 60_000).toISOString(), ...extra,
    });

    let emit: (event: ChatEvent) => void;
    let page: ReturnType<typeof vi.fn<NonNullable<ChatTransport['listConversationPage']>>>;

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    async function open(isOn = true) {
        const transport: MockChatTransport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
        const listeners = new Set<(event: ChatEvent) => void>();
        const first = [1, 2, 3, 4].map(index => chat(index));

        emit = event => listeners.forEach(listener => listener(event));
        page = vi.fn(async () => {
            first.forEach(conversation => emit({ type: 'conversation', conversation }));

            return { conversations: first };
        });
        render(
            <ChatProvider
                transport={{
                    ...transport,
                    capabilities: { ...transport.capabilities, conversationSearch: true, staffAlerts: isOn },
                    connect: async () => undefined,
                    listConversations: async () => [],
                    listConversationPage: page,
                    listMessages: async () => ({ messages: [], hasMore: false }),
                    subscribe: (listener) => {
                        listeners.add(listener);

                        return () => {
                            listeners.delete(listener);
                        };
                    },
                }}
                me={ME}
                appearance="classic"
            >
                <ChatInbox openGeneral={false} kind="order" />
            </ChatProvider>,
        );
        await screen.findByText('ORD-4');

        return document.querySelector<HTMLElement>('[data-row-id="ORDER-1"]')!.parentElement!;
    }

    const titles = () => [...document.querySelectorAll('[data-row-id]')].map(row => row.getAttribute('data-row-id'));

    /** jsdom has no layout: every row is 50 px, in document order. */
    function layOut() {
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(50);
        vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
            return Math.max(0, titles().indexOf(this.dataset['rowId'] ?? '')) * 50;
        });
    }

    it('keeps the agent\'s place, the open chat and its draft while its row moves to the top (45, 46, 47)', async () => {
        layOut();

        const list = await open();

        fireEvent.click(screen.getByText('ORD-3'));

        const draft = await screen.findByRole('textbox', { name: /message/i });

        fireEvent.change(draft, { target: { value: 'Half a sentence' } });
        list.scrollTop = 60;
        act(() => emit({ type: 'conversation', conversation: chat(3, { updatedAt: new Date(Date.UTC(2026, 11, 2)).toISOString() }) }));

        expect(titles()).toEqual(['ORDER-3', 'ORDER-1', 'ORDER-2', 'ORDER-4']);
        // ORD-2 was the first row in view. It moved down one row, and the list with it.
        expect(list.scrollTop).toBe(110);
        expect(document.querySelector('[data-row-id="ORDER-3"]')!.getAttribute('aria-current')).toBe('true');
        expect((screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement).value).toBe('Half a sentence');
        expect(list.getAttribute('style')).toContain('overflow-anchor: none');
    }, 15_000);

    it('leaves scrolling to the browser without the capability (26)', async () => {
        layOut();

        const list = await open(false);

        list.scrollTop = 60;
        act(() => emit({ type: 'conversation', conversation: chat(3, { updatedAt: new Date(Date.UTC(2026, 11, 2)).toISOString() }) }));

        expect(titles()[0]).toBe('ORDER-3');
        expect(list.scrollTop).toBe(60);
        expect(list.getAttribute('style')).toBeNull();
    }, 15_000);

    it('loads the first page again when told to, drops rows, and keeps the open chat and its draft (43)', async () => {
        await open();
        fireEvent.click(screen.getByText('ORD-3'));
        fireEvent.change(await screen.findByRole('textbox', { name: /message/i }), { target: { value: 'Half a sentence' } });

        const before = page.mock.calls.length;
        let answer!: (value: Awaited<ReturnType<typeof page>>) => void;

        page.mockImplementationOnce(() => new Promise((resolve) => {
            answer = resolve;
        }));
        act(() => emit({ type: 'conversations:restart' }));

        expect(page).toHaveBeenCalledTimes(before + 1);
        expect(page).toHaveBeenLastCalledWith({ kind: 'order' });
        // Nothing flashes away while the first page loads.
        expect(titles()).toHaveLength(4);

        await act(async () => {
            emit({ type: 'conversation:removed', conversationIds: ['ORDER-4'] });
            answer({ conversations: [chat(1), chat(2)] });
        });

        // The open chat is below the first page now, and stays.
        expect(titles()).toEqual(['ORDER-1', 'ORDER-2', 'ORDER-3']);
        expect((screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement).value).toBe('Half a sentence');
    }, 15_000);
});
