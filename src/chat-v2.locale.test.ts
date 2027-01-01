import type { ClientOptions, Sink } from 'graphql-ws';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatV2SignalKind } from './chat-v2.operations.ts';
import type { ChatEvent } from './chat.type.ts';

import { createChatV2Transport } from './chat-v2.transport.ts';

const ME = { id: 'user-1', name: 'Linh' };
const REMOTE_ID = '11111111-1111-4111-8111-111111111111';
const ORDER = { orderId: 'o-9' };
const SEARCH = { kind: 'order', search: 'CNL-9' } as const;
const CAPS = 'GetChatV2CapabilitiesWelcomeFallback';
const SAVE = 'SetChatV2CustomerLocale';
const READ = 'GetChatV2ConversationWithReceipts';
const PAGE = 'GetChatV2ConversationsWithReceipts';
const FALLBACK = 'GetChatV2StaffWelcomeLines';
const FR = ['Bonjour'];
const JA = ['こんにちは'];
const customer = (locale: string) => ({ locale });
const chat = (locale: string) => ({ conversationId: REMOTE_ID, locale });

interface Call {
    operationName: string;
    query: string;
    variables: { input?: Record<string, unknown> };
    headers: Record<string, string>;
}

function ok(field: string, result: unknown) {
    return { data: { [field]: { success: true, message: 'OK', result } } };
}

function graphqlError(code: string) {
    return { errors: [{ message: code, extensions: { code } }] };
}

const saved = ok('setChatV2CustomerLocale', { changed: true });
const busy = graphqlError('RETRYABLE_DEPENDENCY');

function capabilities(welcomeLinesFallback = true, welcomeLines = true) {
    return ok('chatV2Capabilities', {
        reply: true, reactions: false, reactionEmojis: [], staffStart: true, inboxSearch: true,
        readReceipts: true, customerUnread: true, followerNames: true, inboxOrderSearch: true,
        customerId: true, welcomeLines, welcomeLinesFallback,
    });
}

function conversation(welcomeLines?: string[]) {
    return {
        ...ORDER, id: REMOTE_ID, channel: 'ORDER', customerId: ME.id, latestMessageSequence: null,
        lastMessageAt: null, lastReadSequence: null, unreadCount: 0, unreadCountCapped: false,
        done: false, doneRevision: 0, markDoneAvailable: true, welcomeLines,
    };
}

function searchResult(remote: ReturnType<typeof conversation> | null) {
    return ok('chatV2InboxOrderSearch', {
        items: [{ ...ORDER, orderCode: 'CNL-9', customerId: ME.id, customerName: ME.name, conversation: remote }],
        nextCursor: null,
    });
}

function fallback(lines: string[]) {
    return ok('chatV2StaffWelcomeLines', { customerId: ME.id, lines });
}

function deferred() {
    let resolve!: (answer: unknown) => void;
    const promise = new Promise<unknown>(done => { resolve = done; });

    return { promise, resolve };
}

class FakeBackend {
    calls: Call[] = [];
    handlers = new Map<string, (call: Call) => unknown>();

    constructor() {
        this.on(CAPS, () => capabilities());
        // This backend has no staff alerts and no send keys, so it rejects their fields.
        this.on('GetChatV2StaffAlerts', () => graphqlError('GRAPHQL_VALIDATION_FAILED'));
        for (const name of ['StaffReaders', 'StaffAlertsSendKey', 'StaffAlerts', 'SendKey']) {
            this.on(`GetChatV2Capabilities${name}`, () => graphqlError('GRAPHQL_VALIDATION_FAILED'));
        }
        this.on('GetChatV2CapabilitiesDoneAt', () => graphqlError('GRAPHQL_VALIDATION_FAILED'));
        this.on(SAVE, () => saved);
        this.on(READ, ({ variables }) => ok('chatV2Conversation', variables.input?.['channel'] === 'GENERAL' ? null : conversation()));
        this.on(PAGE, () => ok('chatV2Conversations', { items: [], nextCursor: null }));
        this.on('InboxOrderSearch', () => searchResult(null));
        this.on(FALLBACK, () => fallback(FR));
        this.on('GetChatV2CustomerUnread', () => ok('chatV2CustomerUnread', { items: [], unreadCount: 0, unreadCountCapped: false }));
        this.on('GetChatV2MediaCapabilities', () => ok('chatV2MediaCapabilities', {
            uploadAvailable: false, formats: [], maxAttachments: 0, maxBytes: 0, maxEdge: 0, maxPixels: 0,
        }));
    }

    on(operationName: string, handler: (call: Call) => unknown) {
        this.handlers.set(operationName, handler);
    }

    /** Doesn't understand the next `operationName`, so the transport asks what is supported. */
    rejectNext(operationName: string) {
        const answer = this.handlers.get(operationName)!;

        this.on(operationName, () => {
            this.on(operationName, answer);

            return graphqlError('GRAPHQL_VALIDATION_FAILED');
        });
    }

    count(name: string) {
        return this.calls.filter(call => call.operationName === name).length;
    }

    get saves() {
        return this.calls.filter(call => call.operationName === SAVE).map(call => call.variables.input);
    }

    fetch: typeof fetch = async (_, init) => {
        const call: Call = { ...JSON.parse(String(init?.body)), headers: init?.headers };

        this.calls.push(call);
        const handler = this.handlers.get(call.operationName);

        if (!handler) {
            throw new Error(`No handler for ${call.operationName}`);
        }

        return new Response(JSON.stringify(await handler(call)), { headers: { 'Content-Type': 'application/json' } });
    };
}

class FakeWs {
    subscriptions: Array<{ query: string; sink: Sink; disposed: boolean }> = [];

    create = (_options: ClientOptions) => ({
        subscribe: ({ query }: { query: string }, sink: Sink) => {
            const entry = { query, sink, disposed: false };

            this.subscriptions.push(entry);
            if (query.includes('withNotices')) {
                void Promise.resolve().then(() => !entry.disposed && sink.error([{ message: 'Unknown argument "withNotices".' }]));
            }

            return () => { entry.disposed = true; };
        },
        dispose: async () => {
            this.subscriptions.forEach(entry => { entry.disposed = true; });
        },
    });

    active(field: string) {
        return this.subscriptions.filter(entry => !entry.disposed && entry.query.includes(field));
    }

    signal(field: string, kind: ChatV2SignalKind) {
        const entries = this.active(field);

        expect(entries).toHaveLength(1);
        const signal = field === 'chatV2Inbox' && kind === 'CUSTOMER_LOCALE'
            ? { kind, customerId: ME.id }
            : { kind, conversationId: REMOTE_ID };

        entries[0]!.sink.next({ data: { [field]: signal } });
    }

    async recoverInbox() {
        this.active('chatV2Inbox')[0]!.sink.complete();
        await vi.advanceTimersByTimeAsync(5000);
        this.signal('chatV2Inbox', 'LISTENER_READY');
        await flush();
    }
}

// Drain pending fetch/json continuations without advancing backoff or quota time.
async function flush() {
    await vi.advanceTimersByTimeAsync(0);
}

async function fire(type: 'online' | 'focus') {
    window.dispatchEvent(new Event(type));
    await flush();
}

describe('chat v2 locale', { timeout: 1500 }, () => {
    let backend: FakeBackend;
    let ws: FakeWs;
    let events: ChatEvent[];
    let transport: ReturnType<typeof createChatV2Transport>;
    const clients: Array<typeof transport> = [];
    const sleep = vi.fn((_ms: number) => new Promise<void>(resolve => setTimeout(resolve, 100)));

    function client(locale?: string, audience: 'STAFF' | 'CUSTOMER' = 'CUSTOMER', socket = ws) {
        const instance = createChatV2Transport({
            graphqlUrl: 'http://api.test/graphql', graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: 'http://api.test',
            fetch: backend.fetch, createWsClient: socket.create, sleep, audience, ...(locale ? { locale } : {}),
        });

        clients.push(instance);
        instance.subscribe(event => events.push(event));

        return instance;
    }

    beforeEach(() => {
        vi.useFakeTimers();
        sleep.mockClear();
        backend = new FakeBackend();
        ws = new FakeWs();
        events = [];
        transport = client('fr');
    });

    afterEach(() => {
        clients.splice(0).forEach(instance => instance.disconnect());
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    async function watchOrder(instance = transport) {
        const opened = await instance.openConversation(ORDER);
        const leave = instance.watch(opened.id);

        await flush();

        return leave;
    }

    async function staff() {
        transport = client('fr', 'STAFF');

        const connected = transport.connect(ME);

        await flush();
        await connected;
    }

    function lines() {
        return events.flatMap(event => event.type === 'conversation' && event.conversation.orderId === ORDER.orderId
            ? [event.conversation.welcomeLines] : []);
    }

    it('C1 routes both French saves to the write origin', async () => {
        await transport.connect(ME);
        await watchOrder();

        expect(backend.saves).toEqual([customer('fr'), chat('fr')]);
        expect(backend.calls.filter(call => call.operationName === SAVE).map(call => call.headers['X-Chat-Route']))
            .toEqual(['write', 'write']);
    });

    it('C2 skips the obsolete French retry when Japanese is requested during backoff', async () => {
        backend.on(SAVE, () => backend.count(SAVE) === 1 ? busy : saved);
        await transport.connect(ME);
        await flush();
        expect(sleep).toHaveBeenCalledTimes(1);
        transport.setLocale('ja');
        await vi.advanceTimersByTimeAsync(500);

        expect(backend.saves).toEqual([customer('fr'), customer('ja')]);
    });

    it('C3 waits for French to settle before sending Japanese', async () => {
        const first = deferred();
        backend.on(SAVE, () => backend.count(SAVE) === 1 ? first.promise : saved);
        await transport.connect(ME);
        transport.setLocale('ja');
        await flush();
        expect.soft(backend.saves).toEqual([customer('fr')]);
        first.resolve(saved);
        await flush();

        expect(backend.saves).toEqual([customer('fr'), customer('ja')]);
    });

    it('C4 coalesces fr → ja → fr while the first save is pending', async () => {
        const first = deferred();
        let stored: unknown;
        backend.on(SAVE, async call => {
            if (backend.count(SAVE) === 1) {
                await first.promise;
            }
            stored = call.variables.input?.['locale'];

            return saved;
        });
        await transport.connect(ME);
        transport.setLocale('ja');
        transport.setLocale('fr');
        first.resolve(saved);
        await flush();

        expect(stored).toBe('fr');
        expect(backend.saves).toEqual([customer('fr')]);
    });

    it('C5 cancels A’s French backoff across disconnect and B’s Japanese connect', async () => {
        backend.on(SAVE, () => backend.count(SAVE) === 1 ? busy : saved);
        await transport.connect(ME);
        await flush();
        expect(sleep).toHaveBeenCalledTimes(1);
        transport.disconnect();
        const connecting = transport.connect({ id: 'user-2', name: 'An' });
        transport.setLocale('ja');
        await connecting;
        await vi.advanceTimersByTimeAsync(500);

        expect(backend.saves).toEqual([customer('fr'), customer('ja')]);
    });

    it('C6 defers Korean until the next connect', async () => {
        await transport.connect(ME);
        transport.disconnect();
        transport.setLocale('ko');
        await flush();
        expect.soft(backend.saves).toEqual([customer('fr')]);
        const start = backend.count(SAVE);
        await transport.connect(ME);
        await flush();

        expect(backend.saves.slice(start)).toEqual([customer('ko')]);
    });

    it('C7 disconnect during capabilities prevents saves, subscriptions and connected events', async () => {
        const probe = deferred();
        backend.on(CAPS, () => probe.promise);
        backend.rejectNext(READ);
        const connecting = transport.connect(ME).catch(() => undefined);
        await flush();
        expect(backend.count(CAPS)).toBe(1);
        transport.disconnect();
        probe.resolve(capabilities());
        await connecting;
        await flush();

        expect.soft(backend.saves).toEqual([]);
        expect.soft(ws.subscriptions).toHaveLength(0);
        expect(events).not.toContainEqual({ type: 'connection', status: 'connected' });
    });

    it('C8 retries three failed attempts once on online, never on PEER_READ or after success', async () => {
        await transport.connect(ME);
        let failures = 3;
        backend.on(SAVE, () => failures-- > 0 ? busy : saved);
        await watchOrder();
        await vi.advanceTimersByTimeAsync(500);
        const failed = [customer('fr'), chat('fr'), chat('fr'), chat('fr')];
        expect(backend.saves).toEqual(failed);
        for (let i = 0; i < 2; i++) {
            ws.signal('chatV2Updates', 'PEER_READ');
            await flush();
        }
        expect.soft(backend.saves).toEqual(failed);
        const beforeOnline = backend.count(SAVE);
        await fire('online');
        expect.soft(backend.saves.slice(beforeOnline)).toEqual([chat('fr')]);
        const afterOnline = backend.count(SAVE);
        await fire('online');
        expect(backend.saves.slice(afterOnline)).toEqual([]);
    });

    it('C9 suppresses four hints and focus during quota cooldown, then saves on focus', async () => {
        await transport.connect(ME);
        const perChat = () => backend.saves.filter(input => input?.['conversationId']);
        backend.on(SAVE, call => call.variables.input?.['conversationId'] ? graphqlError('QUOTA_EXCEEDED') : saved);
        await watchOrder();
        for (let i = 0; i < 4; i++) {
            ws.signal('chatV2Updates', 'PEER_READ');
            await flush();
        }
        await vi.advanceTimersByTimeAsync(59_999);
        await fire('focus');
        expect.soft(perChat()).toEqual([chat('fr')]);
        const beforeFocus = perChat().length;
        backend.on(SAVE, () => saved);
        await vi.advanceTimersByTimeAsync(2);
        await fire('focus');
        expect(perChat().slice(beforeFocus)).toEqual([chat('fr')]);
    });

    it.each(['reopen', 'focus', 'hidden online then focus'])('C10 restores A’s French after B’s Japanese on %s', async (trigger) => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        const hiddenRetry = trigger === 'hidden online then focus';
        await transport.connect(ME);
        if (hiddenRetry) {
            backend.on(SAVE, () => graphqlError('INTERNAL_SERVER_ERROR'));
        }
        const leave = await watchOrder();
        if (trigger === 'reopen') {
            leave();
        }
        backend.on(SAVE, () => saved);
        const other = client('ja', 'CUSTOMER', new FakeWs());
        await other.connect(ME);
        await watchOrder(other);
        // Only A receives this window's events.
        other.disconnect();
        const initial = [customer('fr'), chat('fr'), customer('ja'), chat('ja')];
        expect(backend.saves).toEqual(initial);

        if (trigger === 'reopen') {
            await watchOrder();
            expect(backend.saves).toEqual([...initial, chat('fr')]);

            return;
        }
        if (hiddenRetry) {
            visibility.mockReturnValue('hidden');
            await fire('online');
            expect.soft(backend.saves).toEqual(initial);
            visibility.mockReturnValue('visible');
        }
        else {
            ws.signal('chatV2Updates', 'PEER_READ');
            await flush();
            expect(backend.saves).toEqual(initial);
        }
        const beforeFocus = backend.count(SAVE);
        await fire('focus');
        expect(backend.saves.slice(beforeFocus).filter(input => input?.['conversationId'])).toEqual([chat('fr')]);
    });

    it.each(['search', 'openConversation'])('C11 loads and emits fallback lines once for %s then watch', async (path) => {
        backend.on(READ, () => ok('chatV2Conversation', null));
        await staff();
        const order = path === 'search'
            ? (await transport.listConversationPage(SEARCH)).conversations[0]!
            : await transport.openConversation(ORDER);
        transport.watch(order.id);
        await flush();

        expect.soft(backend.count(FALLBACK)).toBe(1);
        expect(lines()).toContainEqual(FR);
    });

    it.each(['inbox page', 'order search'])('C12 a late %s cannot restore older lines after a single read', async (path) => {
        await staff();
        await watchOrder();
        const pending = deferred();
        const search = path === 'order search';
        const operation = search ? 'InboxOrderSearch' : PAGE;
        const before = backend.count(operation);
        backend.on(operation, () => pending.promise);
        const page = transport.listConversationPage(search ? SEARCH : {});
        expect(backend.count(operation)).toBe(before + 1);
        backend.on(READ, () => ok('chatV2Conversation', conversation(JA)));
        expect((await transport.openConversation(ORDER)).welcomeLines).toEqual(JA);
        events.length = 0;
        pending.resolve(search ? searchResult(conversation(FR)) : ok('chatV2Conversations', { items: [conversation(FR)], nextCursor: null }));
        const result = await page;
        await flush();

        expect.soft(lines()).not.toContainEqual(FR);
        expect(result.conversations.map(item => item.welcomeLines)).not.toContainEqual(FR);
    });

    async function startFallback() {
        backend.on(READ, () => ok('chatV2Conversation', null));
        await staff();
        const order = (await transport.listConversationPage(SEARCH)).conversations[0]!;
        const pending = deferred();
        backend.on(FALLBACK, () => backend.count(FALLBACK) === 1 ? pending.promise : fallback(JA));
        const opening = transport.openConversation(ORDER);
        await flush();
        expect(backend.count(FALLBACK)).toBe(1);
        transport.watch(order.id);

        return { opening, pending };
    }

    it('C12 ignores a late fallback after a real conversation appears', async () => {
        const { opening, pending } = await startFallback();
        backend.on(READ, () => ok('chatV2Conversation', conversation(JA)));
        expect((await transport.openConversation(ORDER)).welcomeLines).toEqual(JA);
        events.length = 0;
        pending.resolve(fallback(FR));
        const result = await opening;
        await flush();

        expect(result.welcomeLines).toEqual(JA);
        expect(lines()).toEqual([]);
    });

    it('C13 serializes customer and chat hints with at most one repeat', async () => {
        await staff();
        await watchOrder();
        const first = deferred();
        const before = backend.count(READ);
        backend.on(READ, () => backend.count(READ) === before + 1 ? first.promise : ok('chatV2Conversation', conversation(JA)));
        ws.signal('chatV2Inbox', 'CUSTOMER_LOCALE');
        await flush();
        expect(backend.count(READ) - before).toBe(1);
        ws.signal('chatV2Updates', 'CUSTOMER_LOCALE');
        await flush();
        expect.soft(backend.count(READ) - before).toBe(1);
        first.resolve(ok('chatV2Conversation', conversation(JA)));
        await flush();

        expect(backend.count(READ) - before).toBeLessThanOrEqual(2);
    });

    it('C14 repeats the first fallback load once for a hint before the customer is known', async () => {
        const { opening, pending } = await startFallback();
        ws.signal('chatV2Inbox', 'CUSTOMER_LOCALE');
        await flush();
        expect(backend.count(FALLBACK)).toBe(1);
        pending.resolve(fallback(FR));
        await opening;
        await flush();

        expect.soft(backend.count(FALLBACK)).toBe(2);
        expect(lines().at(-1)).toEqual(JA);
    });

    it.each(['focus', 'inbox recovery', 'focus after failure'])('C14 reloads fallback lines on %s', async (trigger) => {
        backend.on(READ, () => ok('chatV2Conversation', null));
        await staff();
        if (trigger === 'focus after failure') {
            backend.on(FALLBACK, () => graphqlError('INTERNAL_SERVER_ERROR'));
        }
        await watchOrder();
        backend.on(FALLBACK, () => fallback(JA));
        const before = backend.count(FALLBACK);

        if (trigger === 'inbox recovery') {
            await ws.recoverInbox();
        }
        else {
            await fire('focus');
        }
        expect.soft(backend.count(FALLBACK) - before).toBe(1);
        expect(lines().at(-1)).toEqual(JA);
    });

    it('C15 retries a rejected inbox without customerId and processes normal hints', async () => {
        await staff();
        const inbox = ws.active('chatV2Inbox')[0]!;
        expect(inbox.query).toContain('customerId');
        const asked = backend.count(CAPS);
        backend.on(CAPS, () => capabilities(false));
        inbox.sink.error(graphqlError('GRAPHQL_VALIDATION_FAILED').errors);
        await vi.advanceTimersByTimeAsync(5000);
        expect.soft(backend.count(CAPS)).toBe(asked + 1);
        expect.soft(ws.subscriptions.at(-1)?.query).not.toContain('customerId');
        ws.signal('chatV2Inbox', 'LISTENER_READY');
        await flush();
        const before = backend.count(PAGE);
        ws.signal('chatV2Inbox', 'INBOX');
        await flush();
        expect(backend.count(PAGE)).toBe(before + 1);
    });

    it.each(['gained', 'lost'])('C15 updates the live inbox document when fallback is %s during a drop', async (change) => {
        const gained = change === 'gained';
        backend.on(CAPS, () => capabilities(!gained));
        backend.rejectNext(PAGE);
        await staff();
        expect(ws.active('chatV2Inbox').map(entry => entry.query.includes('customerId'))).toEqual([!gained]);
        backend.on(CAPS, () => capabilities(gained));
        await ws.recoverInbox();

        expect(ws.active('chatV2Inbox').map(entry => entry.query.includes('customerId'))).toEqual([gained]);
    });

    it('C16 without either capability there are no saves or welcome lines', async () => {
        backend.on(CAPS, () => capabilities(false, false));
        backend.rejectNext(READ);
        await transport.connect(ME);
        await watchOrder();
        transport.setLocale('ja');
        await flush();
        backend.rejectNext(PAGE);
        await staff();
        const order = await transport.openConversation(ORDER);

        expect(backend.saves).toEqual([]);
        expect(order.welcomeLines).toBeUndefined();
        expect(backend.calls.filter(call => call.operationName === READ).every(call => !call.query.includes('welcomeLines'))).toBe(true);
    });

    it('C16 welcomeLines alone enables only per-chat saves', async () => {
        backend.on(CAPS, () => capabilities(false));
        backend.rejectNext(READ);
        await transport.connect(ME);
        await watchOrder();
        transport.setLocale('ja');
        await flush();

        expect(backend.saves).toEqual([chat('fr'), chat('ja')]);
    });

    it.each(['staff', 'customer without locale'])('C17 %s never saves', async (role) => {
        if (role === 'staff') {
            await staff();
        }
        else {
            transport = client();
            await transport.connect(ME);
        }
        await watchOrder();
        if (role === 'staff') {
            transport.setLocale('ja');
        }
        await fire('focus');
        expect(backend.saves).toEqual([]);
    });

    it('C18 same-user reconnect resumes the watched order and saves its language again', async () => {
        await transport.connect(ME);
        await watchOrder();
        expect(ws.active('chatV2Updates')).toHaveLength(1);
        transport.disconnect();
        await transport.connect(ME);
        await flush();

        expect.soft(ws.active('chatV2Updates')).toHaveLength(1);
        expect(backend.saves.filter(input => input?.['conversationId'])).toEqual([chat('fr'), chat('fr')]);
    });

    it('C18 a late first capability answer cannot disable the second session’s saves', async () => {
        const probe = deferred();
        backend.on(CAPS, () => backend.count(CAPS) === 1 ? probe.promise : capabilities());
        backend.rejectNext(READ);
        const first = transport.connect(ME).catch(() => undefined);
        await flush();
        expect(backend.count(CAPS)).toBe(1);
        transport.disconnect();
        await transport.connect(ME);
        probe.resolve(capabilities(false, false));
        await first;
        await watchOrder();
        transport.setLocale('ja');
        await flush();

        expect.soft(backend.saves.filter(input => !input?.['conversationId'])).toEqual([customer('fr'), customer('ja')]);
        expect(backend.saves.filter(input => input?.['conversationId'])).toEqual([chat('fr'), chat('ja')]);
    });

    it.each(['first send', 'unread refresh'])('C19 saves once when %s supplies the watched order’s id', async (path) => {
        backend.on(READ, () => ok('chatV2Conversation', null));
        await transport.connect(ME);
        const order = await transport.openConversation(ORDER);
        transport.watch(order.id);
        await flush();
        expect(backend.saves).toEqual([customer('fr')]);
        backend.on(READ, () => ok('chatV2Conversation', conversation()));

        if (path === 'first send') {
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', {
                kind: 'CREATED', conversationId: REMOTE_ID, messageId: 'm1', sequence: 's1', sentAt: '2026-11-27T03:00:00.000Z',
            }));
            await transport.sendMessage({ clientId: 'local-1', conversationId: order.id, kind: 'text', text: 'hi' });
        }
        else {
            backend.on('GetChatV2CustomerUnread', () => ok('chatV2CustomerUnread', {
                items: [{ ...ORDER, conversationId: REMOTE_ID, channel: 'ORDER', unreadCount: 1 }],
                unreadCount: 1, unreadCountCapped: false,
            }));
            ws.signal('chatV2CustomerInbox', 'INBOX');
        }
        await flush();

        expect(backend.saves).toEqual([customer('fr'), chat('fr')]);
    });

    it('C20 a retried page updates the conversation and preview but keeps the newer read’s lines', async () => {
        const previous = {
            ...conversation(FR), latestMessageSequence: 's2', lastReadSequence: 's1', peerLastReadSequence: 's1',
            done: true, doneRevision: 1, following: false,
        };
        const latest = {
            ...conversation(FR), latestMessageSequence: 's3', lastReadSequence: 's2', peerLastReadSequence: 's3',
            unreadCount: 1, done: false, doneRevision: 2, following: true,
        };
        let message = {
            id: 'm2', sequence: 's2', authorId: ME.id, authorName: ME.name, kind: 'CUSTOMER',
            sentAt: '2026-11-27T03:00:00.000Z', contentFormat: 'PLAIN', body: 'Previous', attachments: [],
        };
        backend.on('GetChatV2MessagesWithReactions', () => ok('chatV2Messages', { items: [message], nextCursor: null }));
        backend.on(PAGE, () => ok('chatV2Conversations', { items: [previous], nextCursor: null }));
        await staff();
        await flush();
        const before = backend.count(PAGE);
        backend.on(PAGE, () => backend.count(PAGE) === before + 1
            ? busy : ok('chatV2Conversations', { items: [latest], nextCursor: null }));
        const pending = transport.listConversationPage();
        await flush();
        expect(sleep).toHaveBeenCalledTimes(1);
        backend.on(READ, () => ok('chatV2Conversation', { ...previous, welcomeLines: JA }));
        const opened = await transport.openConversation(ORDER);
        expect(opened).toMatchObject({ welcomeLines: JA, lastMessage: { text: 'Previous' } });

        const afterSingleRead = lines().length;
        message = { ...message, id: 'm3', sequence: 's3', body: 'New message', sentAt: '2026-11-27T03:01:00.000Z' };
        await vi.advanceTimersByTimeAsync(100);
        const page = await pending;
        await flush();
        const shown = events.flatMap(event => event.type === 'conversation' && event.conversation.id === opened.id
            ? [event.conversation] : []).at(-1);
        const fields = { unreadCount: 1, done: false, myLastReadSequence: 's2', peerLastReadSequence: 's3', following: true };

        expect(backend.count(PAGE) - before).toBe(2);
        expect(page.conversations[0]?.welcomeLines).toEqual(JA);
        expect(lines().slice(afterSingleRead)).not.toContainEqual(FR);
        expect.soft(page.conversations[0]).toMatchObject(fields);
        expect(shown).toMatchObject({ ...fields, welcomeLines: JA, lastMessage: { text: 'New message', sequence: 's3' } });
    });

    it.each(['leave before success', 'leave before temporary failure', 'disconnect'])('C21 queued Japanese while French is in flight — %s', async (outcome) => {
        await transport.connect(ME);
        const first = deferred();
        backend.on(SAVE, ({ variables }) => variables.input?.['conversationId'] && variables.input['locale'] === 'fr'
            ? first.promise : saved);
        const leave = await watchOrder();
        transport.setLocale('ja');
        if (outcome === 'disconnect') {
            transport.disconnect();
        }
        else {
            leave();
        }
        await flush();
        const before = [customer('fr'), chat('fr'), customer('ja')];
        expect(backend.saves).toEqual(before);
        first.resolve(outcome === 'leave before temporary failure' ? busy : saved);
        await vi.advanceTimersByTimeAsync(500);

        expect(backend.saves).toEqual(outcome === 'disconnect' ? before : [...before, chat('ja')]);
    });

    it('C22 a hidden unread refresh discovers the id but waits for focus to save the chat once', async () => {
        backend.on(READ, () => ok('chatV2Conversation', null));
        await transport.connect(ME);
        await watchOrder();
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        backend.on(READ, () => ok('chatV2Conversation', conversation()));
        backend.on('GetChatV2CustomerUnread', () => ok('chatV2CustomerUnread', {
            items: [{ ...ORDER, conversationId: REMOTE_ID, channel: 'ORDER', unreadCount: 1 }],
            unreadCount: 1, unreadCountCapped: false,
        }));
        ws.signal('chatV2CustomerInbox', 'INBOX');
        await flush();

        expect(events).toContainEqual(expect.objectContaining({
            type: 'conversation', conversation: expect.objectContaining({ orderId: ORDER.orderId, remoteId: REMOTE_ID }),
        }));
        expect.soft(backend.saves).toEqual([customer('fr')]);
        visibility.mockReturnValue('visible');
        await fire('focus');
        expect(backend.saves.filter(input => input?.['conversationId'])).toEqual([chat('fr')]);
    });

    it('C22 opening a chat and switching language still save while hidden', async () => {
        await transport.connect(ME);
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        await watchOrder();
        expect(backend.saves).toEqual([customer('fr'), chat('fr')]);
        transport.setLocale('ja');
        await flush();

        expect(backend.saves).toEqual([customer('fr'), chat('fr'), customer('ja'), chat('ja')]);
    });

    it.each(['request', 'subscription'])('C23 UNAUTHENTICATED on a %s stops saves until reconnect', async (source) => {
        // Leave a failed customer save for online to retry if sign-out is ignored.
        backend.on(SAVE, () => graphqlError('INTERNAL_SERVER_ERROR'));
        // It lacks something, so the same user connecting again looks first.
        backend.rejectNext(READ);
        await transport.connect(ME);
        const order = await transport.openConversation(ORDER);
        await flush();
        backend.on(SAVE, () => saved);
        const unauthorized = graphqlError('UNAUTHENTICATED');
        if (source === 'request') {
            const read = backend.handlers.get(READ)!;
            backend.on(READ, () => unauthorized);
            await expect(transport.openConversation(ORDER)).rejects.toMatchObject({ reason: 'signedOut' });
            backend.on(READ, read);
        }
        else {
            ws.active('chatV2CustomerInbox')[0]!.sink.error(unauthorized.errors);
        }
        await flush();
        await fire('online');
        await fire('focus');
        transport.watch(order.id);
        await flush();
        transport.setLocale('ja');
        await flush();
        expect.soft(backend.saves).toEqual([customer('fr')]);

        const probe = deferred();
        backend.on(CAPS, () => probe.promise);
        const before = backend.count(SAVE);
        const connecting = transport.connect(ME);
        await flush();
        expect(backend.count(SAVE)).toBe(before);
        probe.resolve(capabilities());
        await connecting;
        await flush();

        expect(backend.saves.slice(before)).toEqual([customer('ja'), chat('ja')]);
    });

    it('C24 one inbox recovery settles within three new subscriptions despite alternating capabilities', async () => {
        backend.on(CAPS, () => capabilities(backend.count(CAPS) % 2 === 1));
        backend.rejectNext(PAGE);
        await staff();
        ws.signal('chatV2Inbox', 'LISTENER_READY');
        await flush();
        const inboxes = () => ws.subscriptions.filter(entry => entry.query.includes('chatV2Inbox'));
        const before = inboxes().length;
        ws.active('chatV2Inbox')[0]!.sink.complete();
        await vi.advanceTimersByTimeAsync(5000);

        // Give each replacement one READY. A fourth replacement already exceeds the limit.
        for (let index = before; index < before + 3 && index < inboxes().length; index++) {
            inboxes()[index]!.sink.next({ data: { chatV2Inbox: { kind: 'LISTENER_READY' } } });
            await vi.advanceTimersByTimeAsync(5000);
        }
        expect(ws.active('chatV2Inbox')).toHaveLength(1);
        expect(inboxes().length - before).toBeLessThanOrEqual(3);
    });

    async function watchSearchResult() {
        const order = (await transport.listConversationPage(SEARCH)).conversations[0]!;
        const leave = transport.watch(order.id);
        await flush();
        expect(lines().at(-1)).toEqual(FR);

        return leave;
    }

    it('C25 first inbox READY reloads watched fallback lines once after a missed language switch', async () => {
        await staff();
        await watchSearchResult();
        expect(backend.count(FALLBACK)).toBe(1);
        backend.on(FALLBACK, () => fallback(JA));
        ws.signal('chatV2Inbox', 'LISTENER_READY');
        await flush();

        expect.soft(backend.count(FALLBACK)).toBe(2);
        expect(lines().at(-1)).toEqual(JA);
    });

    it('C25 first inbox READY reads only the inbox page with no fallback order watched', async () => {
        await staff();
        const leave = await watchSearchResult();
        leave();
        const before = backend.calls.length;
        ws.signal('chatV2Inbox', 'LISTENER_READY');
        await flush();

        expect(backend.calls.slice(before).map(call => call.operationName)).toEqual([PAGE]);
    });

    it('C26 reopening an order after leaving reads fresh fallback lines', async () => {
        backend.on(READ, () => ok('chatV2Conversation', null));
        await staff();
        const leave = await watchOrder();
        expect(lines().at(-1)).toEqual(FR);
        leave();
        backend.on(FALLBACK, () => fallback(JA));
        const reopened = await transport.openConversation(ORDER);

        expect.soft(backend.count(FALLBACK)).toBe(2);
        expect(reopened.welcomeLines).toEqual(JA);
    });

    it('C26 openConversation followed by watch still reads the fallback exactly once', async () => {
        backend.on(READ, () => ok('chatV2Conversation', null));
        await staff();
        await watchOrder();

        expect(backend.count(FALLBACK)).toBe(1);
        expect(lines().at(-1)).toEqual(FR);
    });

    it('C26 losing fallback support clears stored lines and emits the order without them', async () => {
        backend.rejectNext(PAGE);
        await staff();
        await watchSearchResult();
        events.length = 0;
        backend.on(CAPS, () => capabilities(false));
        await ws.recoverInbox();

        expect(backend.count(CAPS)).toBeGreaterThan(1);
        expect.soft(lines()).toContain(undefined);
        const page = await transport.listConversationPage(SEARCH);
        expect(page.conversations[0]?.welcomeLines).toBeUndefined();
    });

    it('C27 reopening a watched chat while hidden, as after a reconnect, waits for focus to save', async () => {
        await transport.connect(ME);
        await watchOrder();
        backend.on(SAVE, () => busy);
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        transport.setLocale('ja');
        await vi.advanceTimersByTimeAsync(20_000);
        backend.on(SAVE, () => saved);
        const before = backend.count(SAVE);
        visibility.mockReturnValue('hidden');
        await transport.openConversation(ORDER);
        await flush();

        expect.soft(backend.count(SAVE)).toBe(before);
        visibility.mockReturnValue('visible');
        await fire('focus');
        expect(backend.saves.slice(before).filter(input => input?.['conversationId'])).toEqual([chat('ja')]);
    });

    it.each(['left', 'on screen', 'still loading'])('C28 a search row with a new owner replaces the former owner\'s lines — %s', async (state) => {
        const first = deferred();
        backend.on(FALLBACK, () => state === 'still loading' ? first.promise : fallback(FR));
        await staff();
        const order = (await transport.listConversationPage(SEARCH)).conversations[0]!;
        const leave = transport.watch(order.id);
        await flush();
        if (state === 'left') {
            leave();
        }
        backend.on(FALLBACK, () => ok('chatV2StaffWelcomeLines', { customerId: 'user-2', lines: JA }));
        backend.on('InboxOrderSearch', () => ok('chatV2InboxOrderSearch', {
            items: [{ ...ORDER, orderCode: 'CNL-9', customerId: 'user-2', customerName: 'Aiko', conversation: null }],
            nextCursor: null,
        }));
        const row = (await transport.listConversationPage(SEARCH)).conversations[0]!;
        first.resolve(fallback(FR));
        expect.soft(row.welcomeLines).toBeUndefined();
        if (state === 'left') {
            transport.watch(order.id);
        }
        await flush();

        expect(backend.count(FALLBACK)).toBe(2);
        expect(lines().at(-1)).toEqual(JA);
    });

    it('C28 a search row with the same owner keeps the loaded lines', async () => {
        await staff();
        await watchSearchResult();
        const row = (await transport.listConversationPage(SEARCH)).conversations[0]!;
        await flush();

        expect(row.welcomeLines).toEqual(FR);
        expect(backend.count(FALLBACK)).toBe(1);
    });

    it.each(['settled', 'in flight'])('C29 a chat save finishing after a later switch is followed by the current customer language — %s', async (korean) => {
        await transport.connect(ME);
        const french = deferred();
        const account = deferred();
        backend.on(SAVE, ({ variables: { input } }) => {
            if (input?.['conversationId']) {
                return input['locale'] === 'fr' ? french.promise : saved;
            }

            return input?.['locale'] === 'ko' && korean === 'in flight' ? account.promise : saved;
        });
        const leave = await watchOrder();
        transport.setLocale('ja');
        leave();
        transport.setLocale('ko');
        await flush();
        french.resolve(saved);
        await flush();
        account.resolve(saved);
        await flush();

        expect(backend.saves).toEqual([
            customer('fr'), chat('fr'), customer('ja'), customer('ko'), chat('ja'), customer('ko'),
        ]);
    });
});
