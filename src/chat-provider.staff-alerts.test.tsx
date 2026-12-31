import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Call } from '../test/chat-v2-backend.ts';
import type { ChatConversation, ChatEvent, ChatMessage, ChatTransport, ChatUser, StaffAlertSnapshot, StaffAlertStore } from './chat.type.ts';

import { API, conversation, FakeBackend, FakeWs, flush, ok, remoteMessage } from '../test/chat-v2-backend.ts';
import { ChatBox } from './chat-box.tsx';
import { ChatInbox } from './chat-inbox.tsx';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider, useChat } from './chat-provider.tsx';
import { ChatTransportError } from './chat-transport.error.ts';
import { ChatV2Transport } from './chat-v2.transport.ts';

const ME = { id: 'me', name: 'Me' };

function Total() {
    return <output>{useChat().totalUnread}</output>;
}

function createStore(status: StaffAlertSnapshot['status']) {
    const listeners = new Set<() => void>();
    let snapshot: StaffAlertSnapshot = { status, waiting: new Map(), unread: { order: 4, general: 3, total: 7 }, unreadChats: new Map(), clockOffsetMs: 0 };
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
        const notify = vi.fn(function (this: { close: () => void }) {
            this.close = () => undefined;
        });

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

describe('ChatProvider and the notifications it has shown', () => {
    const closed = vi.fn();

    beforeEach(() => {
        window.localStorage.setItem('cnl-chat-alerts', JSON.stringify({ sound: false, desktop: true }));
        vi.stubGlobal('Notification', class {
            static permission = 'granted';
            onclose: (() => void) | null = null;
            constructor(private readonly title: string) {}
            close = () => closed(this.title);
        });
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    });

    afterEach(() => {
        cleanup();
        closed.mockClear();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        window.localStorage.clear();
    });

    let retry: () => void;

    function Retry() {
        const { retryConnection } = useChat();

        retry = retryConnection;

        return null;
    }

    async function showOne(isStaff: boolean) {
        const mock = createMockChatTransport({ latencyMs: 0, autoReply: false });
        const listeners = new Set<(event: ChatEvent) => void>();
        const transport: ChatTransport = {
            ...mock,
            isStaff,
            connect: async () => undefined,
            listConversations: async () => [],
            subscribe: (listener) => {
                listeners.add(listener);

                return () => {
                    listeners.delete(listener);
                };
            },
        };
        const view = (me: ChatUser | null) => <ChatProvider transport={transport} me={me}><Retry /></ChatProvider>;
        const { rerender, unmount } = render(view(ME));

        await flush();
        act(() => listeners.forEach(listener => listener({
            type: 'message:new',
            message: { id: 'm1', conversationId: 'ORDER-1', senderId: 'customer', senderName: 'Customer', senderRole: isStaff ? 'customer' : 'staff', kind: 'text', text: 'Hello?', reactions: [], delivery: 'sent', createdAt: '2026-12-01T00:00:01.000Z' },
        })));

        return { signInAs: (me: ChatUser | null) => rerender(view(me)), unmount };
    }

    it('closes them once when a staff member signs out', async () => {
        const { signInAs } = await showOne(true);

        signInAs({ ...ME });
        act(() => retry());
        await flush();
        expect(closed).not.toHaveBeenCalled();

        signInAs(null);
        expect(closed.mock.calls).toEqual([['Customer']]);
        signInAs(ME);
        signInAs(null);
        expect(closed).toHaveBeenCalledTimes(1);
    });

    it('closes them for another agent, and when the chat is removed from the page', async () => {
        const { signInAs } = await showOne(true);

        signInAs({ id: 'other', name: 'Other' });
        expect(closed).toHaveBeenCalledTimes(1);
        cleanup();

        const { unmount } = await showOne(true);

        unmount();
        expect(closed).toHaveBeenCalledTimes(2);
    });

    it('leaves a customer\'s alone', async () => {
        const { signInAs } = await showOne(false);

        signInAs(null);
        cleanup();
        expect(closed).not.toHaveBeenCalled();
    });
});

describe('ChatProvider when the staff session ends (33, 78)', () => {
    const SECRET: ChatConversation = { id: 'ORDER-1', remoteId: 'r1', orderId: '1', kind: 'order', title: 'ORD-1', participants: [], unreadCount: 2, updatedAt: '2026-12-01T00:00:00.000Z' };
    const box = <ChatBox orderId="1" />;
    const inbox = <ChatInbox openGeneral={false} selectFirst onConversationSelected={conversation => shown.push(conversation?.id ?? null)} />;
    let shown: Array<string | null> = [];

    beforeEach(() => {
        window.matchMedia ??= vi.fn().mockImplementation(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
        }));
        globalThis.ResizeObserver ??= class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        shown = [];
    });

    /** A transport that keeps `rows` for one user, like the Chat v2 one. */
    async function open(children: React.ReactNode, staffAlerts = true) {
        const mock = createMockChatTransport({ latencyMs: 0, autoReply: false });
        const listeners = new Set<(event: ChatEvent) => void>();
        const connect = vi.fn(async (_me: ChatUser) => undefined as void);
        const forget = vi.fn();
        let rows = [SECRET];
        const transport: ChatTransport = {
            ...mock,
            isStaff: true,
            capabilities: { ...mock.capabilities, staffAlerts },
            connect,
            forget,
            disconnect: vi.fn(),
            openConversation: async () => {
                if (!rows[0]) {
                    throw new ChatTransportError('notStarted');
                }

                return rows[0];
            },
            listConversations: async () => rows,
            listMessages: async () => ({ messages: [], hasMore: false }),
            subscribe: (listener) => {
                listeners.add(listener);

                return () => {
                    listeners.delete(listener);
                };
            },
        };
        const view = (me: ChatUser | null) => <ChatProvider transport={transport} me={me} alerts={false}>{children}</ChatProvider>;
        const { rerender } = render(view(ME));
        const draft = await screen.findByRole('textbox', { name: /message/i }, { timeout: 10_000 });

        fireEvent.change(draft, { target: { value: 'Half a sentence' } });

        return {
            connect, forget,
            emit: (event: ChatEvent) => act(() => listeners.forEach(listener => listener(event))),
            show: (me: ChatUser | null) => act(async () => rerender(view(me))),
            setRows: (next: ChatConversation[]) => {
                rows = next;
            },
            loseCapabilities: () => {
                transport.capabilities = mock.capabilities;
            },
        };
    }

    const draftText = () => (screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement).value;

    it.each([['inbox', inbox], ['box', box]])('keeps the open chat and its draft in the %s until the same agent is back', async (_name, children) => {
        const { emit, connect } = await open(children);

        emit({ type: 'connection', status: 'failed' });
        expect(draftText()).toBe('Half a sentence');

        // Not signed in yet, then signed in.
        connect.mockRejectedValueOnce(new ChatTransportError('signedOut'));
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
        await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
        expect(draftText()).toBe('Half a sentence');

        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
        expect(connect).toHaveBeenCalledTimes(3);
        expect(draftText()).toBe('Half a sentence');
        expect(shown.includes(null)).toBe(false);
    }, 20_000);

    it.each([
        ['inbox', 'another agent', inbox, { id: 'other', name: 'Other' }],
        ['inbox', 'nobody', inbox, null],
        ['box', 'another agent', box, { id: 'other', name: 'Other' }],
        ['box', 'nobody', box, null],
    ])('leaves nothing in the %s for %s', async (name, _who, children, next) => {
        const { show, setRows, forget } = await open(children);

        if (name === 'inbox') {
            // Picked by hand, which the inbox remembers apart from the list.
            fireEvent.click(screen.getAllByText('ORD-1')[0]!);
        }

        setRows([]);
        await show(next);

        expect(screen.queryAllByText(/ORD-1/)).toEqual([]);
        expect(screen.queryByRole('textbox', { name: /message/i })).toBeNull();
        expect(shown).toEqual(name === 'inbox' ? ['ORDER-1', null] : []);
        expect(forget).toHaveBeenCalledTimes(next ? 0 : 1);

        // Back as the first agent: loaded again, not remembered.
        setRows([SECRET]);
        await show(ME);
        await waitFor(() => expect(draftText()).toBe(''));
    }, 20_000);

    it.each([['inbox', inbox], ['box', box]])('leaves nothing in the %s once the transport says another agent is signed in', async (name, children) => {
        const { emit, loseCapabilities } = await open(children);

        if (name === 'inbox') {
            fireEvent.click(screen.getAllByText('ORD-1')[0]!);
        }
        // What the Chat v2 transport does then; the app still names the former agent.
        loseCapabilities();
        emit({ type: 'conversation:removed', conversationIds: ['ORDER-1'] });
        emit({ type: 'connection', status: 'failed' });

        expect(screen.queryAllByText(/ORD-1/)).toEqual([]);
        expect(screen.queryByRole('textbox', { name: /message/i })).toBeNull();
    }, 20_000);

    it('shows the retry page as before without the capability (26)', async () => {
        const { emit } = await open(inbox, false);

        emit({ type: 'connection', status: 'failed' });
        expect(screen.queryByRole('textbox', { name: /message/i })).toBeNull();
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    }, 20_000);
});

describe('an Order chat opened from the bell before the list has loaded (Chat v2)', () => {
    const orderChat = (number: string) => conversation({
        id: `conv-${number}`, channel: 'ORDER', orderId: `o-${number}`, orderCode: `ORD-${number}`, customerName: `Customer ${number}`, latestMessageSequence: 's1', lastReadSequence: 's1', unreadCount: 0,
        peerLastReadSequence: '', followerNames: [], following: false, followVersion: 0, revision: 1, alert: null, agentUnreadCount: 0, agentUnreadVersion: 1,
    });
    let chats: Array<ReturnType<typeof conversation>>;
    let transport: ChatV2Transport;

    const pages = {
        start: null,
        bell: <ChatInbox openGeneral={false} kind="order" selectFirst focusConversationId="conv-2" />,
        chat: <ChatInbox openGeneral={false} kind="order" selectFirst />,
        order: <ChatBox orderId="o-2" orderCode="ORD-2" />,
    };
    const view = (page: keyof typeof pages) => <ChatProvider transport={transport} me={ME} alerts={false}>{pages[page]}</ChatProvider>;
    const box = () => screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement;
    const rows = () => screen.queryAllByRole('button').filter(button => button.textContent?.includes('ORD-2'));

    beforeEach(() => {
        window.matchMedia ??= vi.fn().mockImplementation(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
        }));
        globalThis.ResizeObserver ??= class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        chats = ['1', '2', '3'].map(orderChat);
        const backend = new FakeBackend();

        backend.setLevel('messageSendKey');
        backend.viewerId = ME.id;
        backend.on('GetChatV2ConversationWithReceipts', ({ variables: { input } }: Call) => ok('chatV2Conversation', chats.find(({ id, orderId }) => id === input?.['conversationId'] || orderId === input?.['orderId']) ?? null));
        backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: chats, nextCursor: null }));
        backend.on('GetChatV2MessagesWithReactions', () => ok('chatV2Messages', { items: [remoteMessage('m1', 's1', { kind: 'CUSTOMER', authorId: 'c' })], nextCursor: null }));
        backend.on('GetChatV2StaffWelcomeLines', () => ok('chatV2StaffWelcomeLines', null));
        backend.on('MarkChatV2Read', () => ok('markChatV2Read', { lastReadSequence: 's1' }));
        transport = new ChatV2Transport({ audience: 'STAFF', graphqlUrl: `${API}/graphql`, graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: API, fetch: backend.fetch, createWsClient: new FakeWs().create, sleep: async () => undefined });
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
    });

    async function open() {
        const { rerender } = render(view('start'));

        await act(flush);

        return async (page: keyof typeof pages) => {
            await act(async () => {
                rerender(view(page));
                await flush();
            });
            await waitFor(() => expect(box()).toBeTruthy(), { timeout: 5000 });
            await act(flush);
        };
    }

    it('is the same chat on its Order page: one row, and the unsent text stays', async () => {
        const go = await open();

        await go('bell');
        expect(rows()).toHaveLength(1);
        fireEvent.change(box(), { target: { value: 'half a reply' } });
        await go('order');
        expect(box().value).toBe('half a reply');
        await go('chat');
        expect(rows()).toHaveLength(1);
    }, 20_000);

    it('is the same chat when the Order page was first, also if the Order had no chat then', async () => {
        const chat = chats.splice(1, 1)[0]!;
        const go = await open();

        await go('order');
        fireEvent.change(box(), { target: { value: 'half a reply' } });
        // The customer writes first, and the signal about it is lost.
        chats.push(chat);
        await go('bell');
        expect(rows()).toHaveLength(1);
        expect(box().value).toBe('half a reply');
    }, 20_000);
});

describe('a customer who signs out (Chat v2)', () => {
    const CHAT = 'ORDER-o-1';
    const HELLO = 'Hi, how can we help?';
    const draft = { clientId: 'local-1', conversationId: CHAT, kind: 'text' as const, text: 'late' };
    let backend: FakeBackend;
    let ws: FakeWs;
    let transport: ChatV2Transport;
    /** Holds every answer until it settles. */
    let gate: Promise<void> | undefined;
    let isLost: boolean;

    const view = (me: ChatUser | null) => <ChatProvider transport={transport} me={me} alerts={false} loginPrompt="Log in"><ChatBox orderId="o-1" orderCode="ORD-1" /></ChatProvider>;
    const box = () => screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement;

    beforeEach(() => {
        window.matchMedia ??= vi.fn().mockImplementation(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
        }));
        globalThis.ResizeObserver ??= class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        gate = undefined;
        isLost = false;
        backend = new FakeBackend();
        ws = new FakeWs();
        const stored = [remoteMessage('m1', 's1', { body: HELLO })];

        backend.on('GetChatV2Conversation', ({ variables: { input } }: Call) => ok('chatV2Conversation', input?.['orderId'] || input?.['conversationId'] === 'conv-1'
            ? conversation({ id: 'conv-1', channel: 'ORDER', orderId: 'o-1', latestMessageSequence: stored.at(-1)!.sequence })
            : null));
        backend.on('GetChatV2Messages', () => ok('chatV2Messages', { items: [...stored], nextCursor: null }));
        backend.on('MarkChatV2Read', () => ok('markChatV2Read', { lastReadSequence: 's1' }));
        backend.on('SendChatV2Message', ({ variables: { input } }: Call) => {
            const sequence = `s${stored.length + 1}`;
            const sentAt = '2026-11-27T03:05:00.000Z';

            stored.push(remoteMessage(`m${stored.length + 1}`, sequence, { kind: 'CUSTOMER', authorId: ME.id, body: input?.['text'], sentAt }));

            return ok('sendChatV2Message', { kind: 'CREATED', conversationId: 'conv-1', messageId: stored.at(-1)!.id, sequence, sentAt });
        });
        transport = new ChatV2Transport({
            graphqlUrl: `${API}/graphql`,
            graphqlWsUrl: 'ws://api.test/graphql',
            apiOrigin: API,
            fetch: async (input, init) => {
                const held = gate;
                const response = await backend.fetch(input, init);

                await held;
                if (held && isLost) {
                    throw new TypeError('Failed to fetch');
                }

                return response;
            },
            createWsClient: ws.create,
            sleep: async () => undefined,
        });
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
    });

    async function open(me: ChatUser | null) {
        const { rerender } = render(view(me));

        await act(flush);

        return (next: ChatUser | null) => act(async () => {
            rerender(view(next));
            await flush();
        });
    }

    /** Sends from the message box, and gets a live message: the chat works. */
    async function expectWorkingChat(text: string) {
        await screen.findByText(HELLO, undefined, { timeout: 10_000 });
        fireEvent.change(box(), { target: { value: text } });
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Send' }));
            await flush();
        });
        expect(screen.getAllByText(text)).toHaveLength(1);
        expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
        expect(ws.active.filter(({ payload }) => payload.query.includes('chatV2Updates'))).toHaveLength(1);
    }

    const requests: Array<[string, string, () => Promise<unknown>]> = [
        ['read', 'GetChatV2Messages', () => transport.listMessages(CHAT)],
        ['"mark read"', 'MarkChatV2Read', () => transport.markRead(CHAT, { id: 'm1', createdAt: '2026-11-27T03:00:00.000Z', sequence: 's1' })],
        ['send', 'SendChatV2Message', () => transport.sendMessage(draft)],
    ];

    it.each(requests.flatMap(([name, operation, start]) => [false, true].map(lost => [name, lost ? 'gets lost' : 'arrives', operation, start, lost] as const)))(
        'E5 makes no request after a %s whose answer %s after the sign-out',
        async (_name, _answer, operation, start, lost) => {
            const show = await open(ME);

            await screen.findByText(HELLO, undefined, { timeout: 10_000 });
            await act(flush);

            let release = () => {};

            isLost = lost;
            gate = new Promise((resolve) => {
                release = resolve;
            });
            const before = backend.count(operation);
            const running = Promise.allSettled([start()]);

            await act(flush);
            expect(backend.count(operation)).toBe(before + 1);
            await show(null);
            const { length } = backend.calls;

            gate = undefined;
            release();
            await act(async () => {
                await running;
                await flush();
            });

            expect(backend.calls.slice(length).map(call => call.operationName)).toEqual([]);
            expect(ws.active).toHaveLength(0);
        },
        20_000,
    );

    it('E6 opens the chat when a guest signs in after the page has loaded', async () => {
        const show = await open(null);

        expect(screen.getByText('Log in')).toBeTruthy();
        expect(backend.calls).toEqual([]);
        await show(ME);

        await expectWorkingChat('first question');
    }, 20_000);

    it('E6 opens the chat again when the same customer signs in again', async () => {
        const show = await open(ME);

        await expectWorkingChat('first question');
        await show(null);
        expect(screen.queryByText(HELLO)).toBeNull();
        expect(ws.active).toHaveLength(0);
        await show(ME);

        expect(await screen.findAllByText('first question', undefined, { timeout: 10_000 })).toHaveLength(1);
        await expectWorkingChat('second question');
    }, 20_000);
});
