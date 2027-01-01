/**
 * Every feature is on when a chat starts. The transport asks what the backend supports only after
 * the backend rejected something as unknown. C1-C10, R1-R11 and F1-F9 are the rows and rules of the plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Call, Level } from '../test/chat-v2-backend.ts';
import type { ChatEvent, ChatMessage } from './chat.type.ts';

import { API, conversation, deferred, FakeBackend, FakeWs, graphqlError, holdNext, LEVELS, ok, REACTION_EMOJIS, remoteMessage } from '../test/chat-v2-backend.ts';
import { isChatCancelled } from './chat-transport.error.ts';
import { CHAT_V2_CAPABILITIES, ChatV2Transport } from './chat-v2.transport.ts';

type Audience = 'STAFF' | 'CUSTOMER';
type RemoteMessage = ReturnType<typeof remoteMessage>;

const ME = { id: 'user-1', name: 'Linh' };
const OTHER = { id: 'user-2', name: 'Bao' };
const AUDIENCES: Audience[] = ['STAFF', 'CUSTOMER'];
const EVERY_LEVEL: Level[] = [...LEVELS, 'sendKeyOnly', 'production'];
const NEWEST = 'staffReaders';

const CHAT = 'ORDER-o-7';
const LINES = ['Bonjour'];
const DONE_AT = '2026-12-27T01:05:00.000Z';
const QUOTE = { messageId: 'm0', available: true, sequence: 's0', authorName: 'An', kind: 'AGENT', body: 'Which one?', attachmentCount: 0 };
const GONE = { messageId: 'm0', available: false, sequence: null, authorName: null, kind: null, body: null, attachmentCount: 0 };
const HEART = { emoji: '❤️', count: 1, mine: false, names: ['An'] };

const INBOX = 'GetChatV2ConversationsWithReceipts';
const ALERTS = 'GetChatV2StaffAlerts';
const SEND = 'SendChatV2Message';
const SAVE = 'SetChatV2CustomerLocale';
const LOOK = { STAFF: 'GetChatV2CapabilitiesStaffReaders', CUSTOMER: 'GetChatV2CapabilitiesSendKey' } as const;

const busy = () => graphqlError('RETRYABLE_DEPENDENCY', 'busy');
const silent = () => new Promise<never>(() => undefined);
const notUnderstood = () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Unknown.');

let backend: FakeBackend;
let ws: FakeWs;
let events: ChatEvent[];
let transport: ChatV2Transport;
let chats: Array<ReturnType<typeof conversation>>;
let messages: RemoteMessage[];

/** Only the fields the query names, as GraphQL answers. */
function asked<T extends object>({ query = '' }: Call, row: T): T {
    return Object.fromEntries(Object.entries(row).filter(([field]) => new RegExp(`\\b${field}\\b`).test(query))) as T;
}

/** An Order chat with everything the newest backend tells about it. */
function orderChat(extra: Record<string, unknown> = {}) {
    return conversation({
        id: 'conv-7', channel: 'ORDER', orderId: 'o-7', orderCode: 'ORD-7', customerName: 'Cara', customerId: 'cust-1', peerLastReadSequence: 's1',
        latestMessageSequence: 's1', done: true, doneAt: DONE_AT, followerNames: ['An'], following: true, welcomeLines: LINES, ...extra,
    });
}

function serve() {
    const find = ({ variables: { input } }: Call) => chats.find(chat => (input?.['conversationId']
        ? chat.id === input['conversationId']
        : chat.orderId === (input?.['orderId'] ?? null) && chat.channel === input?.['channel']));
    const one = (field: string) => (call: Call) => {
        const chat = find(call);

        return ok(field, chat ? asked(call, chat) : null);
    };
    const page = (call: Call) => ok('chatV2Conversations', { items: chats.map(chat => asked(call, chat)), nextCursor: null });
    const history = (call: Call) => ok('chatV2Messages', { items: messages.map(message => asked(call, message)), nextCursor: null });

    backend.on('GetChatV2Conversation', one('chatV2Conversation'));
    backend.on('GetChatV2ConversationWithReceipts', one('chatV2Conversation'));
    backend.on('GetChatV2StaffConversation', one('chatV2StaffConversation'));
    backend.on('GetChatV2Conversations', page);
    backend.on(INBOX, page);
    backend.on('InboxOrderSearch', call => ok('chatV2InboxOrderSearch', {
        items: chats.map(chat => ({ orderId: 'o-7', orderCode: 'ORD-7', customerId: 'cust-1', customerName: 'Cara', conversation: asked(call, chat) })),
        nextCursor: null,
    }));
    backend.on('GetChatV2Messages', history);
    backend.on('GetChatV2MessagesWithReactions', history);
    backend.on('GetChatV2MessagesByIds', call => ok('chatV2MessagesByIds', messages.map(message => asked(call, message))));
    backend.on('GetChatV2CustomerUnread', () => ok('chatV2CustomerUnread', { unreadCount: 0, unreadCountCapped: false, items: [] }));
    backend.on('GetChatV2StaffWelcomeLines', () => ok('chatV2StaffWelcomeLines', { customerId: 'cust-1', lines: LINES }));
    backend.on('OpenChatV2Conversation', (call) => {
        const chat = orderChat({ id: 'conv-new', orderId: call.variables.input?.['orderId'], latestMessageSequence: '' });

        chats.push(chat);

        return ok('openChatV2Conversation', asked(call, chat));
    });
    backend.on(SEND, ({ variables: { input } }) => ok('sendChatV2Message', {
        kind: 'CREATED', conversationId: input?.['conversationId'] ?? 'conv-new', messageId: `sent-${String(input?.['sendKey'])}`, sequence: 's9', sentAt: '2026-12-29T03:00:00.000Z',
    }));
    backend.on('MarkChatV2Read', () => ok('markChatV2Read', { lastReadSequence: 's1' }));
    backend.on('SetChatV2Reaction', () => ok('setChatV2Reaction', { messageId: 'm1', reactions: [], consistencyToken: null }));
    backend.on('MarkChatV2Done', () => ok('markChatV2Done', { kind: 'COMPLETED', changed: true, done: true, doneRevision: 1 }));
    backend.on(SAVE, () => ok('setChatV2CustomerLocale', { changed: true }));
}

function create(audience: Audience, level: Level) {
    backend.setLevel(level);
    transport = new ChatV2Transport({
        audience,
        graphqlUrl: `${API}/graphql`,
        graphqlWsUrl: 'ws://api.test/graphql',
        apiOrigin: API,
        locale: 'fr',
        fetch: backend.fetch,
        createWsClient: ws.create,
        sleep: async () => undefined,
    });
    transport.subscribe(event => events.push(event));
}

/** Lets everything under way finish, on the fake clock. */
async function settle(ms = 0) {
    await vi.advanceTimersByTimeAsync(ms);
    for (let round = 0; round < 20; round += 1) {
        await vi.advanceTimersByTimeAsync(0);
    }
}

async function start(audience: Audience, level: Level) {
    create(audience, level);
    await connect(ME);
    await settle();
    // With alerts only the inbox on screen loads the list. Without them `connect` has.
    if (transport.capabilities.staffAlerts) {
        await transport.listConversationPage();
        await settle();
    }
}

/** Signs `user` in and connects, with the clock running: staff wait for their first alert snapshot. */
function connect(user: typeof ME): Promise<void> {
    backend.viewerId = user.id;

    const connected = transport.connect(user);

    // A timer set while the clock moves runs a millisecond later.
    void settle().then(() => settle(1)).catch(() => undefined);

    return connected;
}

/** The chat is on screen with its messages. */
async function show() {
    await transport.openConversation({ orderId: 'o-7' });

    const leave = transport.watch(CHAT);

    await transport.listMessages(CHAT);
    await settle();

    return leave;
}

/** From here on only what comes next counts. */
function forget() {
    backend.calls.length = 0;
    events.length = 0;
}

const names = (calls: Call[]) => calls.map(call => call.operationName);
const rejected = () => names(backend.calls.filter(call => call.isRejected));
const statuses = () => events.flatMap(event => (event.type === 'connection' ? [event.status] : []));
const updates = (): ChatMessage[] => events.flatMap(event => (event.type === 'message:updated' ? [event.message] : []));
const savedLocales = () => backend.answered.filter(call => call.operationName === SAVE).map(call => call.variables.input);
const text = (clientId: string, conversationId = CHAT) => ({ clientId, conversationId, kind: 'text' as const, text: 'hi' });
const reasonOf = (work: Promise<unknown>) => work.then(() => 'fine', (error: { reason?: string }) => error.reason);

/** Open subscriptions to `field`, e.g. `chatV2Updates`. */
const live = (field: string) => ws.active.filter(({ payload }) => payload.query.includes(`${field}(`));

async function hint(field: string, kind: string, extra: Record<string, unknown> = {}) {
    live(field)[0]!.sink.next({ data: { [field]: { kind, conversationId: 'conv-7', ...extra } } });
    await settle();
}

/** The connection drops and the subscription starts again; `hint(field, 'LISTENER_READY')` says it is back. */
async function drop(field: string) {
    live(field)[0]!.sink.complete();
    await settle(5000);
}

/** The names a look asks on a backend of `level`: the newest first, down to the first it knows. */
function lookAt(level: Level, audience: Audience) {
    const newestFirst = [
        ...(audience === 'STAFF'
            ? [['staffReaders', 'StaffReaders'], ['messageSendKey', 'StaffAlertsSendKey'], ['staffAlerts', 'StaffAlerts'], ['sendKeyOnly', 'SendKey'], ['doneAt', 'DoneAt']]
            : [['messageSendKey', 'SendKey']]),
        ['welcomeLinesFallback', 'WelcomeFallback'], ['welcomeLines', 'WelcomeLines'], ['customerId', 'CustomerId'],
        ['inboxOrderSearch', 'OrderSearch'], ['followerNames', 'Followers'], ['1D', 'Full'], ['1C', ''],
    ];
    const known = newestFirst.findIndex(([name]) => name === level);

    return newestFirst.slice(0, known < 0 ? undefined : known + 1).map(([, suffix]) => `GetChatV2Capabilities${suffix}`);
}

beforeEach(() => {
    vi.useFakeTimers();
    backend = new FakeBackend();
    ws = new FakeWs();
    events = [];
    chats = [orderChat()];
    messages = [remoteMessage('m1', 's1', { replyTo: QUOTE, reactions: [HEART] })];
    serve();
});

afterEach(() => {
    transport.disconnect();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('C1 an up-to-date backend', () => {
    it('is what the exported capabilities describe', () => {
        create('CUSTOMER', NEWEST);

        expect(CHAT_V2_CAPABILITIES).toMatchObject({ reply: true, reactions: true, reactionEmojis: REACTION_EMOJIS });
    });

    it.each(AUDIENCES)('%s: asks nothing about what is supported, and nothing is rejected', async (audience) => {
        await start(audience, NEWEST);
        await show();
        await transport.sendMessage({ ...text('c1'), replyToId: 'm1' });
        // The chat has it from then on. An open chat that lacks its row's newest message keeps asking for it.
        messages.push(remoteMessage('sent-c1', 's9', { kind: audience === 'STAFF' ? 'AGENT' : 'CUSTOMER', authorId: ME.id, sendKey: 'c1' }));
        await transport.toggleReaction(CHAT, 'm1', '👍');
        await settle(3_600_000);

        expect(backend.looks).toEqual([]);
        expect(rejected()).toEqual([]);
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, reactionEmojis: REACTION_EMOJIS });
        expect(backend.last(SEND).variables.input).toMatchObject({ replyToMessageId: 'm1' });
        expect(live('chatV2Updates')[0]?.payload.query).toContain('messageId');
        expect(statuses()).not.toContain('reconnecting');
    });

    it('staff: gets every staff feature with the first list', async () => {
        await start('STAFF', NEWEST);

        const [chat] = await transport.listConversations();

        expect(transport.capabilities.conversationSearch).toBe(true);
        expect(chat).toMatchObject({ orderCode: 'ORD-7', customerId: 'cust-1', doneAt: DONE_AT, followerNames: ['An'], following: true, welcomeLines: LINES, peerLastReadSequence: 's1' });
        expect(backend.looks).toEqual([]);

        // Order search, an Order with no chat (its fallback lines), and starting that chat.
        await transport.listConversationPage({ search: 'ORD-7', kind: 'order' });
        expect(backend.count('InboxOrderSearch')).toBe(1);
        expect(await transport.openConversation({ orderId: 'o-new' })).toMatchObject({ notStarted: true, welcomeLines: LINES });
        await transport.sendMessage(text('c1', 'ORDER-o-new'));
        expect(backend.count('OpenChatV2Conversation')).toBe(1);
        expect(live('chatV2Inbox')[0]?.payload.query).toContain('customerId');
        // R5: unread counts over all chats are the customer's.
        expect(backend.count('GetChatV2CustomerUnread')).toBe(0);
        expect(live('chatV2CustomerInbox')).toEqual([]);
        expect(rejected()).toEqual([]);
    });

    it('customer: gets unread counts and language saves, and never asks for what is only for staff', async () => {
        await start('CUSTOMER', NEWEST);
        await show();

        expect(events).toContainEqual({ type: 'unread', unread: { total: 0, isCapped: false, conversations: [] } });
        expect(live('chatV2CustomerInbox')).toHaveLength(1);
        expect(savedLocales()).toEqual([{ locale: 'fr' }, { conversationId: 'conv-7', locale: 'fr' }]);
        expect((await transport.listConversations()).find(chat => chat.id === CHAT)).toMatchObject({ followerNames: ['An'], peerLastReadSequence: 's1' });
        expect(backend.looks).toEqual([]);

        // R5
        expect(transport.capabilities.conversationSearch ?? false).toBe(false);
        await expect(transport.listConversationPage({ search: 'ORD-7', kind: 'order' })).rejects.toMatchObject({ reason: 'invalidInput' });
        const reads = backend.calls.filter(call => call.operationName !== SAVE);

        expect(reads.some(({ query }) => /\b(customerId|doneAt|welcomeLines)\b/.test(query ?? ''))).toBe(false);
        expect(names(reads)).not.toContain('InboxOrderSearch');
    });
});

describe('C2 the backend in production today', () => {
    it('staff: one rejected snapshot, one look, then everything but alerts and the welcome lines', async () => {
        await start('STAFF', 'production');

        expect(rejected()).toEqual([ALERTS, ...lookAt('doneAt', 'STAFF').slice(0, -1)]);
        expect(backend.looks).toEqual(lookAt('doneAt', 'STAFF'));
        const [list, ...more] = backend.calls.filter(call => call.operationName === INBOX);

        expect(more).toEqual([]);
        expect(list?.query).not.toContain('welcomeLines');
        for (const field of ['doneAt', 'customerId', 'followerNames', 'peerLastReadSequence']) {
            expect(list?.query).toContain(field);
        }

        const [chat] = await transport.listConversations();

        expect(chat).toMatchObject({ customerId: 'cust-1', doneAt: DONE_AT, followerNames: ['An'] });
        expect(chat?.welcomeLines).toBeUndefined();
        forget();
        await show();
        expect(await transport.sendMessage({ ...text('c1'), replyToId: 'm1' })).toMatchObject({ delivery: 'sent' });
        await transport.listConversationPage({ search: 'ORD-7', kind: 'order' });
        expect(backend.count('InboxOrderSearch')).toBe(1);
        expect((await transport.openConversation({ orderId: 'o-new' })).welcomeLines).toBeUndefined();
        await hint('chatV2Inbox', 'INBOX');
        await hint('chatV2Updates', 'MESSAGE');
        await settle(3_600_000);

        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, reactionEmojis: REACTION_EMOJIS, conversationSearch: true });
        expect(rejected()).toEqual([]);
        expect(backend.looks).toEqual([]);
        expect(backend.count('GetChatV2StaffWelcomeLines')).toBe(0);
        expect(statuses()).not.toContain('reconnecting');
        expect(live('chatV2Inbox')).toHaveLength(1);
    });

    it('customer: one rejected language save, one look, then no save ever again', async () => {
        await start('CUSTOMER', 'production');

        expect(rejected()).toEqual([SAVE, LOOK.CUSTOMER]);
        expect(backend.looks).toEqual(lookAt('welcomeLinesFallback', 'CUSTOMER'));
        forget();

        const leave = await show();

        transport.setLocale('ja');
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('online'));
        await settle();
        leave();
        transport.watch(CHAT);
        await settle(3_600_000);

        expect(backend.count(SAVE)).toBe(0);
        expect(backend.looks).toEqual([]);
        expect(rejected()).toEqual([]);
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true });
        expect(await transport.sendMessage(text('c1'))).toMatchObject({ delivery: 'sent' });
        expect(live('chatV2CustomerInbox')).toHaveLength(1);
        expect(statuses()).not.toContain('reconnecting');
    });

    it('staff: a subscription rejected without a code starts again without the unknown field', async () => {
        await start('STAFF', NEWEST);
        await hint('chatV2Inbox', 'LISTENER_READY');
        forget();
        backend.setLevel('production');
        await drop('chatV2Inbox');
        await settle(5000);

        expect(backend.looks).toEqual(lookAt('doneAt', 'STAFF'));
        expect(live('chatV2Inbox')).toHaveLength(1);
        expect(live('chatV2Inbox')[0]?.payload.query).not.toContain('customerId');
        await hint('chatV2Inbox', 'LISTENER_READY');
        expect(statuses().at(-1)).toBe('connected');
    });
});

describe('C3 several requests rejected at the same time', () => {
    beforeEach(async () => {
        await start('STAFF', NEWEST);
        forget();
        backend.setLevel('1D');
    });

    it('share one look, and all get their answer', async () => {
        const [page, opened, found] = await Promise.all([
            transport.listConversationPage(),
            transport.openConversation({ conversationId: 'conv-7' }),
            transport.listConversations({ search: 'ORD-7' }),
        ]);

        expect(rejected().filter(name => !name.startsWith('GetChatV2Capabilities'))).toHaveLength(3);
        expect(backend.looks).toEqual(lookAt('1D', 'STAFF'));
        expect([page.conversations[0]?.id, opened.id, found[0]?.id]).toEqual([CHAT, CHAT, CHAT]);
    });

    it('also when one is rejected while the look is under way', async () => {
        const look = holdNext(backend, 'GetChatV2CapabilitiesFull');
        const first = transport.listConversationPage();

        await look.arrived;

        const second = transport.openConversation({ conversationId: 'conv-7' });

        await settle();
        look.release();
        await Promise.all([first, second]);

        expect(backend.looks).toEqual(lookAt('1D', 'STAFF'));
    });
});

describe.each(EVERY_LEVEL)('C4 a backend of level %s ends up as after a look at the start', (level) => {
    const has = (name: typeof LEVELS[number]) => (level === 'production'
        ? !name.startsWith('welcomeLines')
        : LEVELS.indexOf(name) <= LEVELS.indexOf(level === 'sendKeyOnly' ? 'doneAt' : level));
    /** What only the levels from `name` on tell. */
    const from = <T>(name: typeof LEVELS[number], value: T) => (has(name) ? value : undefined);

    function expectCommon() {
        expect(transport.capabilities).toMatchObject({ reply: has('1C'), reactions: has('1C') });
        expect(live('chatV2Updates')).toHaveLength(1);
        expect(live('chatV2Updates')[0]?.payload.query.includes('messageId')).toBe(has('1C'));
        expect(statuses()).not.toContain('reconnecting');
    }

    async function expectThread() {
        const { messages: [message] } = await transport.listMessages(CHAT);

        expect(message).toMatchObject({ id: 'm1', reactions: has('1C') ? [{ emoji: '❤️' }] : [] });
        expect(message?.replyTo?.text).toBe(from('1C', QUOTE.body));
        expect(await transport.sendMessage({ ...text('c1'), replyToId: 'm1' })).toMatchObject({ id: 'sent-c1', delivery: 'sent' });
        expect(backend.last(SEND).variables.input?.['replyToMessageId']).toBe(from('1C', 'm1'));
        expect(backend.count(SEND)).toBe(1);
    }

    it('staff', async () => {
        await start('STAFF', level);
        forget();
        await show();

        const chat = (await transport.listConversations()).find(item => item.id === CHAT);

        expect(chat?.remoteId).toBe('conv-7');
        expect(chat?.orderCode).toBe(from('1D', 'ORD-7'));
        expect(chat?.peerLastReadSequence).toBe(from('1D', 's1'));
        expect(chat?.followerNames).toEqual(from('followerNames', ['An']));
        expect(chat?.customerId).toBe(from('customerId', 'cust-1'));
        expect(chat?.welcomeLines).toEqual(from('welcomeLines', LINES));
        expect(chat?.doneAt).toBe(from('doneAt', DONE_AT));
        await expectThread();

        // Search over every conversation came with 1D, over every Order later.
        expect(transport.capabilities.conversationSearch ?? false).toBe(has('1D'));
        const page = transport.listConversationPage({ search: 'ORD-7', kind: 'order' });

        if (has('1D')) {
            expect((await page).conversations.map(item => item.id)).toEqual([CHAT]);
        }
        else {
            await expect(page).rejects.toMatchObject({ reason: 'invalidInput' });
        }
        expect(backend.count('InboxOrderSearch')).toBe(has('inboxOrderSearch') ? 1 : 0);
        expect((await transport.listConversations({ search: 'ORD-7' })).map(item => item.id)).toEqual([CHAT]);

        // An Order nobody has written in: staff may start it from 1D on.
        const opening = transport.openConversation({ orderId: 'o-new' });

        if (has('1D')) {
            const opened = await opening;

            expect(opened.notStarted).toBe(true);
            expect(opened.welcomeLines).toEqual(from('welcomeLinesFallback', LINES));
            await transport.sendMessage(text('c2', opened.id));
            expect(backend.count('OpenChatV2Conversation')).toBe(1);
        }
        else {
            await expect(opening).rejects.toMatchObject({ reason: 'notStarted' });
        }
        await settle();

        expect(live('chatV2Inbox')).toHaveLength(1);
        expect(live('chatV2Inbox')[0]?.payload.query.includes('customerId')).toBe(has('welcomeLinesFallback'));
        expectCommon();
        // All of it was learned while connecting, but for what only an open chat asks: its readers and its messages' send key.
        const looks = level === 'staffAlerts' || level === 'messageSendKey' ? lookAt(level, 'STAFF') : [];

        expect(rejected()).toEqual(looks.length > 0 ? ['GetChatV2ConversationWithReceipts', ...looks.slice(0, -1)] : []);
        expect(backend.looks).toEqual(looks);
    });

    it('customer', async () => {
        await start('CUSTOMER', level);
        expect(events.some(event => event.type === 'unread')).toBe(has('1D'));
        expect(live('chatV2CustomerInbox')).toHaveLength(has('1D') ? 1 : 0);
        expect(savedLocales()).toEqual(has('welcomeLinesFallback') ? [{ locale: 'fr' }] : []);
        forget();
        await show();

        const chat = (await transport.listConversations()).find(item => item.id === CHAT);

        expect(chat?.remoteId).toBe('conv-7');
        expect(chat?.peerLastReadSequence).toBe(from('1D', 's1'));
        expect(chat?.followerNames).toEqual(from('followerNames', ['An']));
        expect(chat).not.toHaveProperty('welcomeLines');
        await expectThread();
        await settle();

        expect(savedLocales()).toEqual(has('welcomeLines') ? [{ conversationId: 'conv-7', locale: 'fr' }] : []);
        expectCommon();
        // Learned while connecting where something was rejected then. Otherwise by the first messages.
        const looks = level === 'welcomeLines' || level === 'welcomeLinesFallback' ? lookAt(level, 'CUSTOMER')
            : level === 'doneAt' || level === 'staffAlerts' ? lookAt('welcomeLinesFallback', 'CUSTOMER') : [];

        expect(backend.looks).toEqual(looks);
        // R8: at `welcomeLines` a save without a chat is refused for its variables, which tells nothing.
        expect(rejected().filter(name => level !== 'welcomeLines' || name !== SAVE)).toEqual(looks.length > 0 ? ['GetChatV2MessagesWithReactions', ...looks.slice(0, -1)] : []);
    });
});

describe('C5 a look that fails for a passing reason', () => {
    it.each(AUDIENCES)('%s: after an earlier look, changes nothing known; the request fails as temporary, and a later look helps', async (audience) => {
        await start(audience, '1D');
        await show();
        expect(backend.looks).toEqual(lookAt('1D', audience));
        const known = { ...transport.capabilities };

        forget();
        backend.setLevel('1C');
        backend.failLook = busy;

        expect(await reasonOf(transport.openConversation({ orderId: 'o-7' }))).toBe('temporary');
        expect(transport.capabilities).toEqual(known);
        expect(new Set(backend.looks)).toEqual(new Set([LOOK[audience]]));

        backend.failLook = undefined;
        await settle(10_000);
        forget();
        expect(await transport.openConversation({ orderId: 'o-7' })).toMatchObject({ id: CHAT });
        expect(rejected()).toEqual([]);
    });
});

describe('R2 a rejection, and no look has succeeded yet', () => {
    it.each(AUDIENCES.flatMap(audience => [
        [audience, 'a busy backend', busy, 0] as const,
        // Three tries of 30 seconds.
        [audience, 'no answer', silent, 90_000] as const,
    ]))('%s, %s: chat works with the least, and the rest turns on after a later look', async (audience, _name, failure, duration) => {
        // No reactions, so only the quote changes once it can be read.
        messages = [remoteMessage('m1', 's1', { replyTo: QUOTE, reactions: [] })];
        create(audience, '1D');
        backend.failLook = failure;

        const connected = connect(ME);

        await settle(duration);
        await connected;
        await settle();
        expect(backend.looks).toEqual([LOOK[audience], LOOK[audience], LOOK[audience]]);
        expect(transport.capabilities).toMatchObject({ reply: false, reactions: false });
        expect(transport.capabilities.conversationSearch ?? false).toBe(false);
        expect(live('chatV2CustomerInbox')).toEqual([]);
        await show();
        expect(await transport.sendMessage(text('c1'))).toMatchObject({ delivery: 'sent' });
        expect(live('chatV2Updates')[0]?.payload.query).not.toContain('messageId');

        backend.failLook = undefined;
        await settle(10_000);

        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, reactionEmojis: REACTION_EMOJIS });
        expect(transport.capabilities.conversationSearch ?? false).toBe(audience === 'STAFF');
        expect(live('chatV2Updates')).toHaveLength(1);
        expect(live('chatV2Updates')[0]?.payload.query).toContain('messageId');
        expect(live('chatV2CustomerInbox')).toHaveLength(audience === 'STAFF' ? 0 : 1);
        // C9: the message on screen was read without its quote.
        expect(updates()).toEqual([expect.objectContaining({ id: 'm1', replyTo: expect.objectContaining({ text: QUOTE.body }) })]);
    });
});

describe('C6 a backend known to lack something', () => {
    const field = { STAFF: 'chatV2Inbox', CUSTOMER: 'chatV2CustomerInbox' } as const;

    it.each(AUDIENCES)('%s: is asked again when a dropped connection is back, and what is new turns on', async (audience) => {
        await start(audience, '1D');
        await hint(field[audience], 'LISTENER_READY');
        forget();
        backend.setLevel(NEWEST);
        await drop(field[audience]);
        expect(backend.looks).toEqual([]);
        await hint(field[audience], 'LISTENER_READY');

        expect(backend.looks).toEqual([LOOK[audience]]);
        await show();
        const chat = (await transport.listConversations()).find(item => item.id === CHAT);

        expect(chat?.followerNames).toEqual(['An']);
        if (audience === 'STAFF') {
            expect(chat).toMatchObject({ welcomeLines: LINES, doneAt: DONE_AT, customerId: 'cust-1' });
            expect(live('chatV2Inbox')[0]?.payload.query).toContain('customerId');
        }
        else {
            expect(savedLocales()).toContainEqual({ conversationId: 'conv-7', locale: 'fr' });
        }
    });

    it.each(AUDIENCES)('%s: R3 is asked again when the same user connects again', async (audience) => {
        await start(audience, '1D');
        transport.disconnect();
        forget();
        backend.setLevel(NEWEST);
        await connect(ME);
        await settle();

        expect(backend.looks).toEqual([LOOK[audience]]);
        expect(names(backend.calls)[0]).toBe(LOOK[audience]);
        expect(rejected()).toEqual([]);
    });

    it.each(AUDIENCES)('%s: R2 keeps what is known when that look fails and nothing was rejected', async (audience) => {
        await start(audience, '1D');
        await hint(field[audience], 'LISTENER_READY');
        const known = { ...transport.capabilities };

        backend.failLook = busy;
        await drop(field[audience]);
        await hint(field[audience], 'LISTENER_READY');
        expect(transport.capabilities).toEqual(known);

        transport.disconnect();
        await connect(ME);
        await settle();
        expect(transport.capabilities).toEqual(known);
        expect(transport.capabilities.reply).toBe(true);
    });
});

describe('C7 everything is on', () => {
    const field = { STAFF: 'chatV2Inbox', CUSTOMER: 'chatV2CustomerInbox' } as const;

    it.each(AUDIENCES)('%s: R3 asks nothing when a dropped connection is back, nor when the same user connects again', async (audience) => {
        await start(audience, NEWEST);
        await show();
        for (const name of [field[audience], 'chatV2Updates']) {
            await hint(name, 'LISTENER_READY');
            await drop(name);
            await hint(name, 'LISTENER_READY');
        }
        transport.disconnect();
        await connect(ME);
        await settle();

        expect(backend.looks).toEqual([]);
        expect(rejected()).toEqual([]);
    });

    it('notices a rollback during the drop by the first rejected query', async () => {
        await start('STAFF', NEWEST);
        await hint('chatV2Inbox', 'LISTENER_READY');
        await drop('chatV2Inbox');
        forget();
        backend.setLevel('welcomeLinesFallback');
        await hint('chatV2Inbox', 'LISTENER_READY');
        // The snapshot after a drop is spread over 3 seconds.
        await settle(3000);

        expect(names(backend.calls).slice(0, 2)).toEqual([ALERTS, LOOK.STAFF]);
        expect(backend.looks).toEqual(lookAt('welcomeLinesFallback', 'STAFF'));
        expect(names(backend.answered)).toContain(INBOX);
        expect(events).toContainEqual({ type: 'conversation', conversation: expect.objectContaining({ id: CHAT }) });
    });
});

describe('C8 another user on the same transport', () => {
    it.each(AUDIENCES)('%s: starts with everything on, without a look and without the previous user\'s chats', async (audience) => {
        await start(audience, 'before1C');
        await show();
        expect(transport.capabilities.reply).toBe(false);
        backend.setLevel(NEWEST);
        chats = [orderChat({ id: 'conv-8', orderId: 'o-8', orderCode: 'ORD-8' })];
        transport.disconnect();
        forget();
        await connect(OTHER);
        await settle();

        expect(backend.looks).toEqual([]);
        expect(rejected()).toEqual([]);
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, reactionEmojis: REACTION_EMOJIS });
        expect(transport.capabilities.conversationSearch ?? false).toBe(audience === 'STAFF');
        expect((await transport.listConversations()).map(chat => chat.id)).not.toContain(CHAT);
    });

    it('is not asked about because the previous user\'s look failed', async () => {
        create('STAFF', '1D');
        backend.failLook = busy;
        await connect(ME);
        await settle();
        backend.failLook = undefined;
        backend.setLevel(NEWEST);
        transport.disconnect();
        forget();
        await connect(OTHER);
        await settle(3_600_000);

        expect(backend.looks).toEqual([]);
        expect(transport.capabilities.reply).toBe(true);
    });
});

describe('C9 a message read again', () => {
    type Read = { replyTo: typeof QUOTE | typeof GONE | null; reactions: Array<typeof HEART> };
    const quoted = { messageId: 'm0', text: QUOTE.body, available: true };

    /** The chat shows m1 as `before`; the backend then answers `after`. */
    async function readAgain(before: Read, after: Read, by: 'refetch' | 'hint for the message' = 'refetch') {
        messages = [remoteMessage('m1', 's1', before)];
        await start('CUSTOMER', NEWEST);
        await show();
        forget();
        messages = [remoteMessage('m1', 's1', after)];
        await (by === 'refetch' ? hint('chatV2Updates', 'MESSAGE') : hint('chatV2Updates', 'MESSAGE_UPDATED', { messageId: 'm1' }));

        return updates();
    }

    it.each([
        ['a new quote', null, QUOTE, quoted],
        ['a changed quote', QUOTE, { ...QUOTE, body: 'Which size?' }, { ...quoted, text: 'Which size?' }],
        ['a quote whose original is gone', QUOTE, GONE, { messageId: 'm0', available: false }],
    ])('is updated with %s', async (_name, before, after, expected) => {
        const [message, ...more] = await readAgain({ replyTo: before, reactions: [HEART] }, { replyTo: after, reactions: [HEART] });

        expect(message).toMatchObject({ id: 'm1', replyTo: expected, reactions: [{ emoji: '❤️' }] });
        expect(more).toEqual([]);
    });

    it('is updated with new reactions, as before', async () => {
        expect(await readAgain({ replyTo: QUOTE, reactions: [] }, { replyTo: QUOTE, reactions: [HEART] }))
            .toEqual([expect.objectContaining({ id: 'm1', replyTo: expect.objectContaining(quoted), reactions: [expect.objectContaining({ emoji: '❤️' })] })]);
    });

    it('tells nothing when nothing changed', async () => {
        const same = { replyTo: QUOTE, reactions: [HEART] };

        expect(await readAgain(same, same)).toEqual([]);
        expect(events.some(event => event.type === 'message:new')).toBe(false);
    });

    it('R7 keeps the known quote, and tells nothing, when read without one', async () => {
        expect(await readAgain({ replyTo: QUOTE, reactions: [HEART] }, { replyTo: null, reactions: [HEART] })).toEqual([]);
    });

    it.each(['refetch', 'hint for the message'] as const)('R7 keeps the known quote when new reactions come without one, by a %s', async (by) => {
        expect(await readAgain({ replyTo: QUOTE, reactions: [] }, { replyTo: null, reactions: [HEART] }, by))
            .toEqual([expect.objectContaining({ replyTo: expect.objectContaining(quoted), reactions: [expect.objectContaining({ emoji: '❤️' })] })]);
    });
});

describe('C10 a change the backend does not understand', () => {
    const changes = [
        ['a send', SEND, () => transport.sendMessage(text('c1'))],
        ['Done', 'MarkChatV2Done', () => transport.markDone(CHAT)],
    ] as const;

    it.each(changes)('%s: fails once as temporary, and has run nothing', async (_name, operation, change) => {
        await start('STAFF', NEWEST);
        await show();
        forget();
        backend.on(operation, notUnderstood);

        expect(await reasonOf(change())).toBe('temporary');
        await settle(60_000);
        expect(backend.count(operation)).toBeLessThanOrEqual(2);
        expect(backend.looks).toEqual([LOOK.STAFF]);
    });

    it.each(changes)('%s: runs at most once, with one key, when only the first try is rejected', async (_name, operation, change) => {
        await start('STAFF', NEWEST);
        await show();
        forget();
        const answer = backend.handlers.get(operation)!;
        let runs = 0;

        backend.on(operation, (call) => {
            if (backend.count(operation) === 1) {
                return notUnderstood();
            }
            runs += 1;

            return answer(call);
        });
        await reasonOf(change());
        await settle(60_000);

        const inputs = backend.calls.filter(call => call.operationName === operation).map(call => JSON.stringify(call.variables.input));

        expect(runs).toBeLessThanOrEqual(1);
        expect(new Set(inputs).size).toBe(1);
    });

    it('R1 a reaction stops when the look says reactions are off', async () => {
        await start('CUSTOMER', NEWEST);
        await show();
        forget();
        backend.setLevel('before1C');

        expect(await reasonOf(transport.toggleReaction(CHAT, 'm1', '👍'))).not.toBe('fine');
        expect(backend.count('SetChatV2Reaction')).toBe(1);
        expect(transport.capabilities).toMatchObject({ reply: false, reactions: false });
    });
});

describe('R1 a read picks its document again after a look', () => {
    it('an Order search becomes the plain conversation search', async () => {
        await start('STAFF', NEWEST);
        forget();
        backend.setLevel('followerNames');

        const page = await transport.listConversationPage({ search: 'ORD-7', kind: 'order' });

        expect(page.conversations.map(chat => chat.id)).toEqual([CHAT]);
        expect(backend.count('InboxOrderSearch')).toBe(1);
        expect(backend.last(INBOX).variables.input).toMatchObject({ search: 'ORD-7', channel: 'ORDER' });
        expect(backend.looks).toEqual(lookAt('followerNames', 'STAFF'));
    });

    it.each([
        ['messages', () => transport.listMessages(CHAT), 'GetChatV2MessagesWithReactions', 'GetChatV2Messages'],
        ['a conversation', () => transport.openConversation({ conversationId: 'conv-7' }), 'GetChatV2ConversationWithReceipts', 'GetChatV2Conversation'],
        ['a search', () => transport.listConversations({ search: 'ORD-7' }), INBOX, 'GetChatV2Conversations'],
    ])('%s: read as on the oldest backend', async (_name, read, before, after) => {
        await start('STAFF', NEWEST);
        forget();
        backend.setLevel('before1C');

        expect(await reasonOf(read())).toBe('fine');
        expect(backend.count(before)).toBe(1);
        expect(names(backend.answered)).toContain(after);
        expect(backend.looks).toEqual(lookAt('before1C', 'STAFF'));
    });

    it('a chat on screen goes live again without the unknown field', async () => {
        await start('STAFF', NEWEST);
        await show();
        await hint('chatV2Updates', 'LISTENER_READY');
        backend.setLevel('before1C');
        await drop('chatV2Updates');
        await settle(5000);

        expect(live('chatV2Updates')).toHaveLength(1);
        expect(live('chatV2Updates')[0]?.payload.query).not.toContain('messageId');
    });
});

it('R4 a look on an old backend turns off what it does not answer', async () => {
    await start('STAFF', NEWEST);
    backend.setLevel('before1C');
    await reasonOf(transport.openConversation({ conversationId: 'conv-7' }));

    expect(backend.looks.slice(-1)).toEqual(['GetChatV2Capabilities']);
    expect(transport.capabilities).toMatchObject({ reply: false, reactions: false });
    expect(transport.capabilities.conversationSearch ?? false).toBe(false);
    expect(transport.capabilities.reactionEmojis ?? []).toEqual([]);
});

describe('R6 the customer\'s unread listener stops when the backend has no unread counts', () => {
    beforeEach(async () => {
        await start('CUSTOMER', NEWEST);
        await hint('chatV2CustomerInbox', 'LISTENER_READY');
        forget();
        backend.setLevel('1C');
    });

    async function expectStopped() {
        expect(live('chatV2CustomerInbox')).toEqual([]);
        const started = ws.subscriptions.length;

        forget();
        await settle(3_600_000);
        expect(ws.subscriptions).toHaveLength(started);
        expect(names(backend.calls)).toEqual([]);
        expect(statuses()).toEqual([]);
    }

    it('after its subscription is rejected', async () => {
        await drop('chatV2CustomerInbox');
        await settle(5000);

        expect(backend.looks).toEqual(lookAt('1C', 'CUSTOMER'));
        expect(statuses().at(-1)).toBe('connected');
        await expectStopped();
    });

    it('after its read is rejected', async () => {
        await hint('chatV2CustomerInbox', 'INBOX');

        expect(backend.looks).toEqual(lookAt('1C', 'CUSTOMER'));
        expect(backend.count('GetChatV2CustomerUnread')).toBe(1);
        await expectStopped();
    });
});

describe('R9 a change that is not understood, and a look that fails', () => {
    beforeEach(() => {
        backend.failLook = busy;
    });

    const expectEverythingOn = () => {
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, reactionEmojis: REACTION_EMOJIS });
        expect(live('chatV2CustomerInbox')).toHaveLength(1);
    };

    it('a language save on the backend in production turns nothing else off, and the next one looks again', async () => {
        await start('CUSTOMER', 'production');

        expect(rejected()).toEqual([SAVE]);
        expect(new Set(backend.looks)).toEqual(new Set([LOOK.CUSTOMER]));
        expect(events).toContainEqual({ type: 'unread', unread: { total: 0, isCapped: false, conversations: [] } });
        expectEverythingOn();
        await show();
        expect(live('chatV2Updates')[0]?.payload.query).toContain('messageId');
        expect((await transport.listMessages(CHAT)).messages[0]).toMatchObject({ replyTo: { text: QUOTE.body }, reactions: [{ emoji: '❤️' }] });

        forget();
        backend.failLook = undefined;
        transport.setLocale('ja');
        await settle();
        expect(backend.looks).toEqual(lookAt('welcomeLinesFallback', 'CUSTOMER'));
        forget();
        transport.setLocale('ko');
        await settle(3_600_000);
        expect(backend.count(SAVE)).toBe(0);
        expect(backend.looks).toEqual([]);
        expectEverythingOn();
    });

    it('a reaction fails as temporary, and turns nothing off', async () => {
        await start('CUSTOMER', NEWEST);
        await show();
        forget();
        backend.on('SetChatV2Reaction', notUnderstood);

        expect(await reasonOf(transport.toggleReaction(CHAT, 'm1', '👍'))).toBe('temporary');
        expect(backend.count('SetChatV2Reaction')).toBe(1);
        expectEverythingOn();
    });

    it('is asked about when the same user connects again', async () => {
        await start('CUSTOMER', 'production');
        transport.disconnect();
        backend.failLook = undefined;
        forget();
        await connect(ME);
        await settle();

        expect(names(backend.calls)[0]).toBe(LOOK.CUSTOMER);
        expect(rejected()).toEqual([LOOK.CUSTOMER]);
        expectEverythingOn();
    });
});

describe('R11 the next page of an Order search that is off by then', () => {
    let cursor: string;

    beforeEach(async () => {
        backend.on('InboxOrderSearch', () => ok('chatV2InboxOrderSearch', { items: [], nextCursor: 'c2' }));
        await start('STAFF', NEWEST);
        cursor = (await transport.listConversationPage({ search: 'ORD-7', kind: 'order' })).nextCursor!;
        forget();
        backend.setLevel('followerNames');
    });

    const nextPage = () => transport.listConversationPage({ search: 'ORD-7', kind: 'order', cursor });

    it('has no more pages, and no plain results, after the look its rejection caused', async () => {
        expect(await nextPage()).toEqual({ conversations: [] });
        // Alerts are off by then too, so the inbox itself is read once.
        expect(names(backend.calls)).toEqual(['InboxOrderSearch', ...lookAt('followerNames', 'STAFF'), INBOX, 'GetChatV2MessagesWithReactions']);
        expect(backend.last(INBOX).variables.input).not.toHaveProperty('search');
    });

    it('asks nothing when an earlier look turned it off', async () => {
        await transport.openConversation({ conversationId: 'conv-7' });
        forget();

        expect(await nextPage()).toEqual({ conversations: [] });
        expect(backend.calls).toEqual([]);
    });

    it('F9 also ends when no search is left', async () => {
        backend.setLevel('1C');
        await transport.openConversation({ conversationId: 'conv-7' });
        expect(transport.capabilities.conversationSearch).toBe(false);

        expect(await nextPage()).toEqual({ conversations: [] });
    });

    it('fails as temporary when the look fails, so it can be asked again', async () => {
        // A look that succeeded before, and then everything is on again.
        await transport.openConversation({ conversationId: 'conv-7' });
        backend.setLevel(NEWEST);
        await drop('chatV2Inbox');
        await hint('chatV2Inbox', 'LISTENER_READY');
        backend.setLevel('followerNames');
        backend.failLook = busy;

        expect(await reasonOf(nextPage())).toBe('temporary');
    });
});

describe('a look and what happens meanwhile', () => {
    it('tells the next user nothing when it is answered after they connected', async () => {
        await start('STAFF', NEWEST);
        backend.setLevel('1C');

        const look = holdNext(backend, 'GetChatV2Capabilities');
        const reading = reasonOf(transport.openConversation({ conversationId: 'conv-7' }));

        await look.arrived;
        backend.setLevel(NEWEST);
        transport.disconnect();
        await connect(OTHER);
        await settle();
        forget();
        look.release();

        expect(await reading).not.toBe('fine');
        await settle(3_600_000);
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, conversationSearch: true });
        // Only the timed alert check of the next user.
        expect(new Set(names(backend.calls))).toEqual(new Set([ALERTS]));
        expect(rejected()).toEqual([]);
    });

    it('is enough for a read sent before it and rejected after it', async () => {
        await start('STAFF', NEWEST);
        forget();
        const read = 'GetChatV2ConversationWithReceipts';
        const answer = backend.handlers.get(read)!;

        backend.on(read, call => (call.query?.includes('doneAt') ? notUnderstood() : answer(call)));

        const late = holdNext(backend, read, { late: true });
        const reading = transport.openConversation({ conversationId: 'conv-7' });

        await late.arrived;
        backend.setLevel('followerNames');
        await transport.listConversationPage();
        late.release();

        expect(await reading).toMatchObject({ id: CHAT });
        expect(backend.count(read)).toBe(2);
        expect(backend.looks).toEqual(lookAt('followerNames', 'STAFF'));
    });
});

/** The socket says it doesn't know the document, as after a drop on another backend. */
const refuse = (field: string) => live(field)[0]!.sink.error([{ message: 'Cannot query field.' }]);

/** Runs `handler` once, inside the first event that `matches`. */
function during(matches: (event: ChatEvent) => boolean, handler: () => void) {
    let isDone = false;

    transport.subscribe((event) => {
        if (!isDone && matches(event)) {
            isDone = true;
            handler();
        }
    });
}

const isStatus = (status: string) => (event: ChatEvent) => event.type === 'connection' && event.status === status;

describe('F1 what a user asked for never reaches the next one', () => {
    const search = { search: 'A-private', kind: 'order' } as const;

    it.each([
        ['an Order search that becomes a plain one', () => transport.listConversationPage(search), INBOX],
        ['a search', () => transport.listConversations({ search: 'A-private' }), INBOX],
        ['a chat opened by its customer', () => transport.openConversation({ customerId: 'cust-1' }), 'GetChatV2StaffConversation'],
    ])('%s: a late answer is cancelled and files no chat', async (_name, ask, operation) => {
        await start('STAFF', NEWEST);
        backend.setLevel('followerNames');

        const answer = holdNext(backend, operation);
        const asking = ask().catch((error: unknown) => error);

        await answer.arrived;
        chats = [];
        await connect(OTHER);
        await settle();
        forget();
        answer.release();

        expect(isChatCancelled(await asking)).toBe(true);
        await settle();
        expect(await transport.listConversations()).toEqual([]);
        expect(backend.calls).toEqual([]);
    });

    it('an Order search sends no plain one for the next user when its look ends after the switch', async () => {
        await start('STAFF', NEWEST);
        backend.setLevel('followerNames');

        const look = holdNext(backend, 'GetChatV2CapabilitiesFollowers');
        const asking = transport.listConversationPage(search).catch((error: unknown) => error);

        await look.arrived;
        await connect(OTHER);
        await settle();
        forget();
        look.release();

        expect(isChatCancelled(await asking)).toBe(true);
        await settle();
        expect(backend.calls).toEqual([]);
    });

    it('a page of older messages leaves no cursor behind', async () => {
        await start('STAFF', NEWEST);
        await transport.openConversation({ orderId: 'o-7' });
        const read = 'GetChatV2MessagesWithReactions';

        backend.on(read, () => ok('chatV2Messages', { items: messages, nextCursor: 'older' }));

        const answer = holdNext(backend, read);
        const loading = transport.listMessages(CHAT).catch((error: unknown) => error);

        await answer.arrived;
        // The next user's own reads are answered without a page before them.
        backend.on(read, () => ok('chatV2Messages', { items: [], nextCursor: null }));
        await connect(OTHER);
        await transport.listConversationPage();
        await settle();
        answer.release();
        const result = await loading;

        expect(await reasonOf(transport.listMessages(CHAT, { beforeId: 'm1' }))).toBe('temporary');
        expect(isChatCancelled(result)).toBe(true);
    });

    it('the rest of a list is dropped when the app switches the user inside an event about its first chat', async () => {
        await start('STAFF', NEWEST);
        chats = [orderChat(), orderChat({ id: 'conv-8', orderId: 'o-8' })];
        let next: Promise<void> | undefined;

        during(event => event.type === 'conversation', () => {
            chats = [];
            next = connect(OTHER);
        });
        await reasonOf(transport.listConversationPage());
        await next;

        expect(next).toBeDefined();
        expect(await transport.listConversations()).toEqual([]);
    });
});

describe('F2 a subscription the look can\'t settle', () => {
    const inbox = () => live('chatV2Inbox');

    it('goes on with its minimum while the look is busy, changes nothing for requests, and is whole after a later look', async () => {
        await start('STAFF', NEWEST);
        await hint('chatV2Inbox', 'LISTENER_READY');
        forget();
        backend.failLook = busy;
        refuse('chatV2Inbox');
        await settle(2000);

        expect(inbox()).toHaveLength(1);
        expect(inbox()[0]?.payload.query).not.toContain('customerId');
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, conversationSearch: true });
        backend.failLook = undefined;
        await settle(10_000);
        expect(inbox()).toHaveLength(1);
        expect(inbox()[0]?.payload.query).toContain('customerId');
    });

    it('goes on with its minimum while the socket is on an older backend than the rest, and asks again only when it is back', async () => {
        const socketBackend = new FakeBackend();

        socketBackend.setLevel('production');
        ws = new FakeWs(socketBackend);
        create('STAFF', NEWEST);
        await connect(ME);
        await show();
        await settle(3_600_000);

        expect(inbox()).toHaveLength(1);
        expect(inbox()[0]?.payload.query).not.toContain('customerId');
        expect(live('chatV2Updates')[0]?.payload.query).toContain('messageId');
        expect(backend.looks).toEqual([LOOK.STAFF]);

        // The deploy is done.
        await hint('chatV2Inbox', 'LISTENER_READY');
        socketBackend.setLevel(NEWEST);
        await hint('chatV2Inbox', 'LISTENER_READY');
        expect(inbox()).toHaveLength(1);
        expect(inbox()[0]?.payload.query).toContain('customerId');
    });

    it('asks once, however often it is refused, when it has no smaller document', async () => {
        const socketBackend = new FakeBackend();

        socketBackend.setLevel('1C');
        ws = new FakeWs(socketBackend);
        await start('CUSTOMER', NEWEST);
        await settle(3_600_000);

        expect(backend.looks).toEqual([LOOK.CUSTOMER]);
        expect(transport.capabilities.reply).toBe(true);
    });
});

it('F3 a read rejected while the look is busy turns nothing off once the chat has started', async () => {
    await start('STAFF', NEWEST);
    await show();
    backend.setLevel('production');
    backend.failLook = busy;

    expect(await reasonOf(transport.openConversation({ orderId: 'o-7' }))).toBe('temporary');
    expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, conversationSearch: true });
    expect((await transport.listMessages(CHAT)).messages[0]).toMatchObject({ replyTo: { text: QUOTE.body } });
});

describe('F4 a read rejected again after a look', () => {
    it('is tried again during a rolling deploy, so the chat starts', async () => {
        const levels: Level[] = ['production', NEWEST, 'production'];
        const { fetch: answer } = backend;

        backend.fetch = (input, init) => {
            backend.setLevel(levels.shift() ?? NEWEST);

            return answer(input, init);
        };
        await start('STAFF', NEWEST);

        expect(rejected()).toEqual([ALERTS, ALERTS]);
        expect((await transport.listConversations()).map(chat => chat.id)).toEqual([CHAT]);
    });

    it('asks anew when the look it shared was older than the rollback', async () => {
        await start('STAFF', 'welcomeLinesFallback');
        await hint('chatV2Inbox', 'LISTENER_READY');
        backend.setLevel(NEWEST);

        const look = holdNext(backend, LOOK.STAFF);

        await hint('chatV2Inbox', 'LISTENER_READY');
        await look.arrived;
        backend.setLevel('production');

        const reading = reasonOf(transport.openConversation({ conversationId: 'conv-7' }));

        await settle();
        look.release();
        expect(await reading).toBe('fine');
    });

    it('gives up after the three tries of any read', async () => {
        const read = 'GetChatV2ConversationWithReceipts';

        await start('STAFF', NEWEST);
        forget();
        backend.on(read, notUnderstood);

        expect(await reasonOf(transport.openConversation({ conversationId: 'conv-7' }))).toBe('temporary');
        await settle(3_600_000);
        // Each try looks once and is sent once more.
        expect(backend.count(read)).toBe(6);
        expect(backend.looks).toHaveLength(3);
    });
});

describe('F5 a look brings everything in line', () => {
    it('customer: unread counts start when a chat\'s subscription is the one that is back', async () => {
        await start('CUSTOMER', '1C');
        await show();
        await hint('chatV2Updates', 'LISTENER_READY');
        backend.setLevel(NEWEST);
        await hint('chatV2Updates', 'LISTENER_READY');

        expect(live('chatV2CustomerInbox')).toHaveLength(1);
        expect(events.some(event => event.type === 'unread')).toBe(true);
        expect(savedLocales()).toEqual(expect.arrayContaining([{ locale: 'fr' }, { conversationId: 'conv-7', locale: 'fr' }]));
    });

    it('staff: the inbox subscribes again when a chat\'s subscription is the one that is back', async () => {
        await start('STAFF', 'production');
        await show();
        await transport.openConversation({ orderId: 'o-new' });
        transport.watch('ORDER-o-new');
        await hint('chatV2Updates', 'LISTENER_READY');
        backend.setLevel(NEWEST);
        await hint('chatV2Updates', 'LISTENER_READY');

        expect(live('chatV2Inbox')).toHaveLength(1);
        expect(live('chatV2Inbox')[0]?.payload.query).toContain('customerId');
        const listed = await transport.openConversation({ orderId: 'o-new' });

        expect(listed.welcomeLines).toEqual(LINES);
    });

    it('staff: the inbox subscribes again when the same user connects without a disconnect', async () => {
        await start('STAFF', 'production');
        await hint('chatV2Inbox', 'LISTENER_READY');
        backend.setLevel(NEWEST);
        await connect(ME);
        await settle();

        expect(live('chatV2Inbox')).toHaveLength(1);
        expect(live('chatV2Inbox')[0]?.payload.query).toContain('customerId');
    });

    it('also when it is answered before connect is done', async () => {
        create('STAFF', NEWEST);
        // Rejects the first snapshot only, so the look is asked and fails.
        backend.on(ALERTS, () => (backend.count(ALERTS) === 1 ? notUnderstood() : backend.staffAlerts()));
        backend.failLook = busy;

        const media = holdNext(backend, 'GetChatV2MediaCapabilities');
        const connecting = connect(ME);

        await media.arrived;
        expect(transport.capabilities.reply).toBe(false);
        backend.failLook = undefined;
        await settle(10_000);
        expect(transport.capabilities.reply).toBe(true);
        media.release();
        await connecting;
        await settle();
        // Alerts have only started now, so the inbox reads its rows again.
        expect(transport.staffAlerts!.getSnapshot().status).toBe('ready');
        expect(events).toContainEqual({ type: 'conversations:restart' });
        await transport.listConversationPage();

        expect(live('chatV2Inbox')).toHaveLength(1);
        expect(live('chatV2Inbox')[0]?.payload.query).toContain('customerId');
        expect((await transport.listConversations())[0]).toMatchObject({ doneAt: DONE_AT, customerId: 'cust-1', followerNames: ['An'] });
    });
});

describe('F6 the app ends the session inside an event', () => {
    it.each([
        ['reconnecting', NEWEST, (): void => refuse('chatV2Inbox')],
        ['connected', 'production', (): void => void hint('chatV2Inbox', 'LISTENER_READY')],
    ] as const)('%s: nothing is asked or scheduled any more', async (status, level, cause) => {
        await start('STAFF', level);
        await hint('chatV2Inbox', 'LISTENER_READY');
        forget();
        during(isStatus(status), () => transport.disconnect());
        cause();
        await settle(3_600_000);

        expect(backend.calls).toEqual([]);
        expect(ws.active).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('about lost welcome lines: the next session starts as if there had been no look', async () => {
        await start('STAFF', NEWEST);
        const { id } = await transport.openConversation({ orderId: 'o-new' });
        let next: Promise<unknown> | undefined;

        during(event => event.type === 'conversation' && event.conversation.id === id && !event.conversation.welcomeLines, () => {
            backend.failLook = busy;
            next = reasonOf(connect(OTHER));
        });
        backend.setLevel('production');
        await reasonOf(transport.listConversationPage());

        expect(await next).toBe('fine');
    });
});

describe('F7 the unread listener stops while', () => {
    beforeEach(async () => {
        await start('CUSTOMER', NEWEST);
        await show();
        await hint('chatV2CustomerInbox', 'LISTENER_READY');
        await hint('chatV2Updates', 'LISTENER_READY');
        forget();
    });

    it('a chat is still reconnecting: says nothing until that one is back', async () => {
        live('chatV2CustomerInbox')[0]!.sink.complete();
        live('chatV2Updates')[0]!.sink.complete();
        forget();
        backend.setLevel('1C');
        await transport.markRead(CHAT, { id: 'm1', createdAt: DONE_AT, sequence: 's1' });
        await settle();

        expect(live('chatV2CustomerInbox')).toEqual([]);
        expect(statuses()).toEqual([]);
        await settle(5000);
        await hint('chatV2Updates', 'LISTENER_READY');
        expect(statuses()).toEqual(['connected']);
    });

    it('it is subscribing again: ends its "reconnecting"', async () => {
        await drop('chatV2CustomerInbox');
        expect(statuses()).toEqual(['reconnecting']);
        backend.setLevel('1C');
        await transport.markRead(CHAT, { id: 'm1', createdAt: DONE_AT, sequence: 's1' });
        await settle();

        expect(live('chatV2CustomerInbox')).toEqual([]);
        expect(statuses()).toEqual(['reconnecting', 'connected']);
    });
});

it('F8 a refused subscription starts again without a second look when a request\'s look changed its document', async () => {
    await start('STAFF', NEWEST);
    await hint('chatV2Inbox', 'LISTENER_READY');
    forget();
    backend.setLevel('production');
    refuse('chatV2Inbox');
    await transport.listConversationPage();
    await settle(5000);

    expect(live('chatV2Inbox')[0]?.payload.query).not.toContain('customerId');
    await hint('chatV2Inbox', 'LISTENER_READY');
    expect(backend.looks).toEqual(lookAt('doneAt', 'STAFF'));
});

describe('F1 a session ends between a read and its caller', () => {
    it.each([
        ['search', () => transport.listConversations({ search: 'private' })],
        ['page', () => transport.listConversationPage()],
        ['inbox', () => hint('chatV2Inbox', 'INBOX')],
    ] as const)('%s: a simultaneous open switches accounts before the page is applied', async (_name, load) => {
        await start('STAFF', NEWEST);
        chats = [orderChat({ customerName: 'Private A', customerId: 'A-only' })];
        backend.on('GetChatV2ConversationWithReceipts', () => ok('chatV2Conversation', conversation({ id: 'conv-8' })));
        let next: Promise<void> | undefined;

        during(event => event.type === 'conversation' && event.conversation.id === 'GENERAL-conv-8', () => {
            chats = [];
            next = connect(OTHER);
        });
        const page = reasonOf(load());
        const open = reasonOf(transport.openConversation({ conversationId: 'conv-8' }));

        await Promise.all([page, open]);
        expect(next).toBeDefined();
        await next;
        await settle();

        expect(await transport.listConversations()).toEqual([]);
    });

    it.each([
        ['an open by ID', 'GetChatV2ConversationWithReceipts', () => transport.openConversation({ conversationId: 'conv-7' })],
        ['a state read', 'GetChatV2Conversation', () => transport.fetchConversationState('conv-7')],
        ['a history page', 'GetChatV2Messages', () => transport.fetchMessagePage('conv-7')],
    ] as const)('%s is cancelled when another staff member connects', async (_name, operation, read) => {
        await start('STAFF', NEWEST);
        const answer = holdNext(backend, operation);
        const pending = read().catch((error: unknown) => error);

        await answer.arrived;
        chats = [];
        await connect(OTHER);
        answer.release();

        expect(isChatCancelled(await pending)).toBe(true);
    });

    it('a staff open still waiting for upload limits cannot return the previous customer’s details', async () => {
        chats = [];
        await start('STAFF', NEWEST);
        chats = [orderChat({ channel: 'GENERAL', orderId: null })];
        const media = holdNext(backend, 'GetChatV2MediaCapabilities');
        const opening = transport.openConversation({ customerId: 'cust-1' }).catch((error: unknown) => error);

        await media.arrived;
        chats = [];
        await connect(OTHER);
        media.release();

        expect(isChatCancelled(await opening)).toBe(true);
    });

    it('an attachment that finishes after a switch is cancelled', async () => {
        const body = deferred<Blob>();
        const fetch = backend.fetch;

        backend.fetch = (url, init) => String(url).endsWith('/photo')
            ? Promise.resolve({ ok: true, blob: () => body.promise } as Response)
            : fetch(url, init);
        await start('CUSTOMER', NEWEST);

        const photo = transport.loadAttachment(`${API}/photo`).catch((error: unknown) => error);

        await settle();
        await connect(OTHER);
        body.resolve(new Blob(['Private A']));

        expect(isChatCancelled(await photo)).toBe(true);
    });

    it('a customer’s pending history cannot be attributed to the next customer', async () => {
        await start('CUSTOMER', NEWEST);
        await transport.openConversation({ orderId: 'o-7' });
        messages = [remoteMessage('m1', 's1', { kind: 'CUSTOMER', authorId: ME.id, body: 'Private A' })];
        const answer = holdNext(backend, 'GetChatV2MessagesWithReactions');
        const loading = transport.listMessages(CHAT).catch((error: unknown) => error);

        await answer.arrived;
        chats = [];
        await connect(OTHER);
        answer.release();

        expect(isChatCancelled(await loading)).toBe(true);
    });
});

it('F6 a listener registered by the next account never receives the previous account’s event', async () => {
    await start('STAFF', NEWEST);
    const received: ChatEvent[] = [];
    let next: Promise<void> | undefined;

    during(event => event.type === 'conversation', () => {
        chats = [];
        next = connect(OTHER);
        transport.subscribe(event => received.push(event));
    });
    await reasonOf(transport.listConversationPage());
    await next;

    expect(received.filter(event => event.type === 'conversation')).toEqual([]);
});

it('F4 a second rejection after disconnect does not start another read', async () => {
    await start('STAFF', NEWEST);
    forget();
    backend.on('InboxOrderSearch', notUnderstood);
    const look = holdNext(backend, LOOK.STAFF);
    const search = transport.listConversationPage({ search: 'A-private', kind: 'order' }).catch((error: unknown) => error);

    await look.arrived;
    const retry = holdNext(backend, 'InboxOrderSearch');

    look.release();
    await retry.arrived;
    transport.disconnect();
    forget();
    retry.release();

    const result = await search;

    expect(backend.calls).toEqual([]);
    expect(isChatCancelled(result)).toBe(true);
});

it('F2 a minimum inbox becoming ready cannot restart the same failed check indefinitely', async () => {
    const socket = new FakeBackend();

    socket.setLevel('production');
    ws = new FakeWs(socket);
    const fetch = backend.fetch;

    // A rolling deploy. The inbox and socket are on production, the capability answer on current.
    backend.fetch = (url, init) => {
        const { operationName } = JSON.parse(String(init?.body)) as { operationName: string };

        backend.setLevel(operationName === INBOX && backend.count(INBOX) > 0 ? 'production' : NEWEST);

        return fetch(url, init);
    };
    // Keep the transport's normal read backoff, with deterministic jitter.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    backend.setLevel(NEWEST);
    transport = new ChatV2Transport({
        audience: 'STAFF',
        graphqlUrl: `${API}/graphql`,
        graphqlWsUrl: 'ws://api.test/graphql',
        apiOrigin: API,
        fetch: backend.fetch,
        createWsClient: ws.create,
    });
    await connect(ME);
    const ready = new Set<object>();

    // Each accepted subscription gets exactly its first READY. No drop or user interaction.
    const runMinute = async () => {
        for (let second = 0; second < 60; second += 1) {
            await vi.advanceTimersByTimeAsync(1000);
            for (const entry of live('chatV2Inbox')) {
                if (!ready.has(entry)) {
                    ready.add(entry);
                    entry.sink.next({ data: { chatV2Inbox: { kind: 'LISTENER_READY' } } });
                }
            }
        }
    };

    const counts = () => ({ accepted: ready.size, looks: backend.looks.length, reads: backend.count(INBOX) });

    await runMinute();
    const first = counts();

    await runMinute();
    expect(counts()).toEqual(first);
});

/** Cases A1-A9 of the 0.7.24 plan. */
describe('staff alerts are on from the start', () => {
    const WAITING = { conversationId: 'conv-7', channel: 'ORDER', orderId: 'o-7', orderCode: 'ORD-7', customerName: 'Cara', waitingSince: DONE_AT, isNewSession: true, revision: 1 };
    const alerts = () => transport.staffAlerts!.getSnapshot();
    const inbox = () => live('chatV2Inbox').map(({ payload }) => payload.query);

    beforeEach(() => {
        backend.on(ALERTS, () => backend.staffAlerts({ waiting: [WAITING] }));
    });

    /**
     * Works like on a backend without alerts: a hint reloads the list, and no snapshot is asked. Only alerts
     * that failed (`isFailing`) are asked for again, at most as often as a snapshot is tried again.
     */
    async function expectPlainInbox(isFailing = false) {
        expect(alerts()).toMatchObject({ status: 'off', unread: { total: 0 } });
        expect(alerts().waiting.size).toBe(0);
        expect(transport.capabilities.staffAlerts).toBe(false);
        expect(inbox()).toEqual([expect.not.stringContaining('withNotices')]);
        expect((await transport.listConversations()).map(chat => chat.id)).toEqual([CHAT]);
        forget();
        await settle(3_600_000);
        expect(names(backend.calls).filter(name => !isFailing || name !== ALERTS)).toEqual([]);
        expect(backend.count(ALERTS) > 0).toBe(isFailing);
        // One a minute at most, once the wait has grown.
        expect(backend.count(ALERTS)).toBeLessThan(66);
        backend.calls.length = 0;
        await hint('chatV2Inbox', 'INBOX');
        expect(names(backend.calls)).toContain(INBOX);
        expect(backend.count(ALERTS)).toBe(0);
        expect(rejected()).toEqual([]);
        expect(statuses()).toEqual([]);
    }

    it('A1 switched on: rings after one request, without asking what is supported', async () => {
        create('STAFF', NEWEST);
        await connect(ME);

        expect(names(backend.calls)).toEqual([ALERTS]);
        expect(backend.last(ALERTS).query).toContain('chatV2Capabilities');
        expect(alerts().status).toBe('ready');
        expect([...alerts().waiting.keys()]).toEqual(['conv-7']);
        expect(transport.capabilities.staffAlerts).toBe(true);
        expect(inbox()).toEqual([expect.stringContaining('withNotices')]);
        expect(statuses()).toEqual(['connected']);
    });

    it('A2 switched off: the normal inbox, after one request, and nothing of its answer is used', async () => {
        backend.hasAlertsOn = false;
        create('STAFF', NEWEST);

        const seen: string[] = [];

        transport.staffAlerts!.subscribe(() => seen.push(`${alerts().status} ${alerts().waiting.size}`));
        await connect(ME);
        await settle();

        expect(backend.count(ALERTS)).toBe(1);
        expect(backend.looks).toEqual([]);
        expect(rejected()).toEqual([]);
        expect(seen.filter(state => !/^(loading|off) 0$/.test(state))).toEqual([]);
        expect(backend.last(INBOX).variables.input).toEqual({ audience: 'STAFF', filter: 'ALL', limit: 50 });
        expect(backend.count('GetChatV2MediaCapabilities')).toBe(1);
        expect(statuses()).toEqual(['connected']);
        await expectPlainInbox();
    });

    it('A3 a backend without alerts: one rejected request, one look, then the normal inbox', async () => {
        create('STAFF', 'doneAt');
        await connect(ME);
        await settle();

        expect(backend.count(ALERTS)).toBe(1);
        expect(backend.looks).toEqual(lookAt('doneAt', 'STAFF'));
        expect(statuses()).toEqual(['connected']);
        await expectPlainInbox();
    });

    it.each([
        ['switched on', () => { backend.hasAlertsOn = true; }],
        ['deployed', () => backend.setLevel(NEWEST)],
    ])('A4 %s while the chat is open: on after the next reconnect', async (change, turnOn) => {
        if (change === 'switched on') {
            backend.hasAlertsOn = false;
        }
        create('STAFF', change === 'switched on' ? NEWEST : 'doneAt');
        await connect(ME);
        await hint('chatV2Inbox', 'LISTENER_READY');
        turnOn();
        await settle(600_000);
        expect(alerts().status).toBe('off');
        forget();

        await drop('chatV2Inbox');
        await hint('chatV2Inbox', 'LISTENER_READY');
        await settle(3000);

        expect(backend.looks).toEqual([LOOK.STAFF]);
        expect(alerts().status).toBe('ready');
        expect(alerts().waiting.size).toBe(1);
        expect(transport.capabilities.staffAlerts).toBe(true);
        expect(inbox()).toEqual([expect.stringContaining('withNotices')]);
        expect(events).toContainEqual({ type: 'conversations:restart' });
        expect((await transport.listConversationPage()).conversations.map(chat => chat.id)).toEqual([CHAT]);
    });

    it.each([
        ['switched off', () => { backend.hasAlertsOn = false; }],
        ['rolled back', () => backend.setLevel('doneAt')],
    ])('A5 %s while the chat is open: off at the next check, and the inbox still works', async (_name, turnOff) => {
        await start('STAFF', NEWEST);
        expect(alerts().waiting.size).toBe(1);
        forget();
        turnOff();
        await settle(150_000);

        expect(backend.count(ALERTS)).toBe(1);
        expect(names(backend.answered)).toContain(INBOX);
        expect(events).toContainEqual({ type: 'conversations:restart' });
        await expectPlainInbox();
    });

    it('A7 a customer\'s requests never name them', async () => {
        await start('CUSTOMER', NEWEST);
        await show();
        await transport.sendMessage(text('c1'));
        // Also when it asks what is supported.
        backend.on(SAVE, notUnderstood);
        transport.setLocale('ja');
        await settle();

        expect(backend.looks).toEqual([LOOK.CUSTOMER]);
        const asked = [...backend.calls.map(call => call.query), ...ws.subscriptions.map(({ payload }) => payload.query)];

        expect(asked.filter(query => /staffAlerts|StaffAlerts|withNotices|agentUnread/.test(query ?? ''))).toEqual([]);
        expect(transport.staffAlerts).toBeUndefined();
    });

    it.each([
        ['chat is switched off', 'chatUnavailable', () => graphqlError('CHAT_V2_DISABLED', 'off')],
        ['nobody is signed in', 'signedOut', () => graphqlError('UNAUTHENTICATED', 'Sign in.')],
        ['there is no network', 'temporary', () => { throw new TypeError('Failed to fetch'); }],
    ])('A8 connect fails when %s, and leaves nothing running', async (_name, reason, answer) => {
        create('STAFF', NEWEST);
        backend.on(ALERTS, answer);
        backend.failLook = answer;
        expect(await reasonOf(connect(ME))).toBe(reason);

        expect(statuses()).not.toContain('connected');
        expect(alerts().status).toBe(reason === 'signedOut' ? 'signedOut' : 'loading');
        expect(ws.active).toEqual([]);
        forget();
        await settle(3_600_000);
        expect(backend.calls).toEqual([]);

        // The app connects again, as its Retry does.
        backend.failLook = undefined;
        backend.on(ALERTS, () => backend.staffAlerts({ waiting: [WAITING] }));
        expect(await reasonOf(connect(ME))).toBe('fine');
        expect(alerts().waiting.size).toBe(1);
        expect(inbox()).toHaveLength(1);
    });

    it('A8 also when live updates are refused before the snapshot says that chat is switched off', async () => {
        ws.isAlertsReady = false;
        create('STAFF', NEWEST);
        backend.on(ALERTS, () => graphqlError('CHAT_V2_DISABLED', 'off'));
        backend.failLook = () => graphqlError('CHAT_V2_DISABLED', 'off');

        const connected = reasonOf(transport.connect(ME));

        await settle();
        live('chatV2Inbox')[0]!.sink.next({ errors: [{ message: 'off', extensions: { code: 'CHAT_V2_DISABLED' } }] as never });
        // At once: nothing waits three seconds for a subscription that has failed.
        await settle();

        expect(await connected).toBe('chatUnavailable');
        expect(statuses()).not.toContain('connected');
    });

    it('A9 a snapshot that fails while the switch is off: one look, then the normal inbox', async () => {
        backend.hasAlertsOn = false;
        create('STAFF', NEWEST);
        backend.on(ALERTS, busy);
        await connect(ME);
        await settle();

        expect(backend.count(ALERTS)).toBe(1);
        expect(backend.looks).toEqual([LOOK.STAFF]);
        await expectPlainInbox();
    });

    it.each([['once', 'ready', 2], ['again', 'off', 2]] as const)('A9 a snapshot that fails %s while the switch is on: ends as %s, never waiting', async (times, status, requests) => {
        create('STAFF', NEWEST);
        backend.on(ALERTS, () => (times === 'again' || backend.count(ALERTS) === 1 ? busy() : backend.staffAlerts({ waiting: [WAITING] })));
        await connect(ME);
        await settle();

        expect(alerts().status).toBe(status);
        expect(backend.count(ALERTS)).toBe(requests);
        expect(backend.looks).toEqual([LOOK.STAFF]);
        if (status === 'off') {
            await expectPlainInbox(true);
            backend.on(ALERTS, () => backend.staffAlerts({ waiting: [WAITING] }));
            await drop('chatV2Inbox');
            await hint('chatV2Inbox', 'LISTENER_READY');
            await settle(3000);
            expect(alerts().status).toBe('ready');
        }
    });

    it('a subscription on its minimum still rings: its hints bring a snapshot', async () => {
        const socketBackend = new FakeBackend();

        socketBackend.setLevel('production');
        ws = new FakeWs(socketBackend);
        create('STAFF', NEWEST);
        backend.on(ALERTS, () => backend.staffAlerts());
        await connect(ME);
        await settle(5000);
        // With a list on screen the hint reloads that list too.
        await transport.listConversationPage();
        expect(alerts()).toMatchObject({ status: 'ready' });
        expect(inbox()).toEqual([expect.not.stringContaining('withNotices')]);
        backend.on(ALERTS, () => backend.staffAlerts({ waiting: [WAITING] }));
        await hint('chatV2Inbox', 'INBOX');

        expect(alerts().waiting.size).toBe(1);
    });
});

describe('an Order chat opened by its id before its row is loaded', () => {
    const READ = 'GetChatV2ConversationWithReceipts';
    const byId = () => transport.openConversation({ conversationId: 'conv-7' });
    const byOrder = () => transport.openConversation({ orderId: 'o-7' });
    const filed = async () => (await transport.listConversations()).map(({ id, remoteId }) => [id, remoteId]);
    const told = () => new Set(events.flatMap(event => (event.type === 'conversation' ? [event.conversation.id] : [])));

    /** Connected with alerts on, which loads no list. */
    async function begin(audience: Audience = 'STAFF') {
        create(audience, NEWEST);
        await connect(ME);
        await settle();
        forget();
    }

    async function expectOne(...opened: Array<{ id: string }>) {
        expect(opened.map(({ id }) => id)).toEqual(opened.map(() => CHAT));
        expect(told()).toEqual(new Set([CHAT]));
        await transport.listConversationPage();
        await settle();
        expect(await filed()).toEqual([[CHAT, 'conv-7']]);
        expect(told()).toEqual(new Set([CHAT]));
    }

    it.each([
        ['by its id, then by its Order', [byId, byOrder]],
        ['by its Order, then by its id', [byOrder, byId]],
        ['by its id twice, then by its Order', [byId, byId, byOrder]],
    ])('is one chat when opened %s', async (_name, steps) => {
        await begin();
        const opened = [];

        for (const step of steps) {
            opened.push(await step());
        }
        await expectOne(...opened);
    });

    it.each([
        ['its id', [byId, byOrder]],
        ['its Order', [byOrder, byId]],
    ])('is one chat when the read by %s is answered last', async (_name, [slow, fast]) => {
        await begin();
        const answer = holdNext(backend, READ);
        const first = slow!();

        await answer.arrived;
        const second = await fast!();

        answer.release();
        await expectOne(await first, second);
    });

    it('is one chat when the first read by its id failed', async () => {
        await begin();
        const answer = backend.handlers.get(READ)!;

        backend.on(READ, () => graphqlError('FORBIDDEN', 'no'));
        await reasonOf(byId());
        expect(await filed()).toEqual([]);
        backend.on(READ, answer);
        await expectOne(await byOrder(), await byId());
    });

    it('is the open Order that had no chat before', async () => {
        chats = [];
        await begin();
        const before = await byOrder();

        transport.watch(CHAT);
        expect(before).toMatchObject({ id: CHAT, notStarted: true });
        // Its first message, whose signal is lost.
        chats = [orderChat()];
        const after = await byId();

        expect(after).toMatchObject({ id: CHAT, remoteId: 'conv-7' });
        expect(live('chatV2Updates')).toHaveLength(1);
        await expectOne(after, await byOrder());
    });

    it('for a customer too, and their general chat by its id is the one they have', async () => {
        const general = conversation({ id: 'conv-g' });

        chats = [orderChat()];
        await begin('CUSTOMER');
        chats = [orderChat(), general];
        const opened = [await byId(), await byOrder(), await transport.openConversation({ conversationId: 'conv-g' }), await transport.openConversation({})];

        expect(opened.map(({ id }) => id)).toEqual([CHAT, CHAT, `GENERAL-${ME.id}`, `GENERAL-${ME.id}`]);
        expect((await filed()).map(([id]) => id).sort()).toEqual([`GENERAL-${ME.id}`, CHAT]);
    });
});

/** Cases A6, C6 and C7 of the 0.7.24 plan. */
describe('messages are read with their send key', () => {
    const history = () => backend.answered.filter(call => call.operationName === 'GetChatV2MessagesWithReactions').at(-1);
    const mine = (sendKey: string, extra: Record<string, unknown> = {}) => remoteMessage('m2', 's2', { kind: 'CUSTOMER', authorId: ME.id, sendKey, ...extra });

    it.each([
        ['doneAt', false, false],
        ['staffAlerts', true, false],
        ['sendKeyOnly', false, true],
        ['messageSendKey', true, true],
        ['staffReaders', true, true],
    ] as const)('A6 staff on %s: alerts %s and send key %s are told apart by one look', async (level, hasAlerts, hasKey) => {
        create('STAFF', level);
        // Something is rejected on each of them, so each is asked what it has.
        backend.on(ALERTS, () => (backend.count(ALERTS) === 1 ? notUnderstood() : backend.staffAlerts()));
        await connect(ME);
        await settle();
        await show();

        expect(backend.looks).toEqual(lookAt(level, 'STAFF'));
        expect(transport.staffAlerts!.getSnapshot().status).toBe(hasAlerts ? 'ready' : 'off');
        expect(history()?.query?.includes('sendKey')).toBe(hasKey);
        expect(live('chatV2Inbox')[0]?.payload.query.includes('withNotices')).toBe(hasAlerts);
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, conversationSearch: true });
    });

    it.each([['sendKeyOnly'], ['messageSendKey']] as const)('A6 a customer on %s asks nothing', async (level) => {
        await start('CUSTOMER', level);
        await show();

        expect(history()?.query).toContain('sendKey');
        expect(backend.looks).toEqual([]);
        expect(rejected()).toEqual([]);
    });

    it('gives my message back its client id, also when the key had to differ from it', async () => {
        await start('CUSTOMER', NEWEST);
        await show();
        await transport.sendMessage(text('my id/1'));
        const { sendKey } = backend.last(SEND).variables.input!;

        expect(sendKey).toBe('my_id_1');
        messages = [mine(String(sendKey)), remoteMessage('m3', 's3', { sendKey: null })];

        expect((await transport.listMessages(CHAT)).messages.map(({ id, clientId }) => [id, clientId])).toEqual([['m2', 'my id/1'], ['m3', undefined]]);
    });

    it('C6 matches nothing the previous user sent, and still what the same user sent before a reconnect', async () => {
        const read = async () => (await transport.listMessages(CHAT)).messages[0];

        await start('CUSTOMER', NEWEST);
        await show();
        backend.on(SEND, busy);
        await reasonOf(transport.sendMessage(text('c1')));
        messages = [mine('c1')];
        transport.disconnect();
        await connect(ME);
        await transport.openConversation({ orderId: 'o-7' });
        expect((await read())?.clientId).toBe('c1');

        await connect(OTHER);
        messages = [mine('c1', { authorId: OTHER.id })];
        await transport.openConversation({ orderId: 'o-7' });
        const other = await read();

        expect(other).toMatchObject({ id: 'm2', senderId: OTHER.id });
        expect(other).not.toHaveProperty('clientId');
    });

    it('C7 turns on with a later look on a backend that has it by then', async () => {
        await start('CUSTOMER', 'doneAt');
        await show();
        await hint('chatV2Updates', 'LISTENER_READY');
        expect(history()?.query).not.toContain('sendKey');
        backend.setLevel(NEWEST);
        await drop('chatV2Updates');
        await hint('chatV2Updates', 'LISTENER_READY');

        expect(history()?.query).toContain('sendKey');
    });

    it('C7 a chat still loads when the look after the rejected key is busy', async () => {
        await start('CUSTOMER', NEWEST);
        backend.setLevel('doneAt');
        backend.failLook = busy;
        await transport.openConversation({ orderId: 'o-7' });
        const reads = await Promise.all([transport.listMessages(CHAT), transport.listMessages(CHAT)]);

        expect(reads.map(({ messages: [message] }) => message?.id)).toEqual(['m1', 'm1']);
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true });
    });
});

/** Cases W1-W3 of the 0.7.24 plan. */
describe('the welcome text of an open Order with no messages', () => {
    const WELCOME = 'GetChatV2StaffWelcomeLines';
    const lines = () => events.flatMap(event => (event.type === 'conversation' && event.conversation.id === 'ORDER-o-new' ? [event.conversation.welcomeLines] : []));

    async function openOn(level: Level) {
        await start('STAFF', level);
        await transport.openConversation({ orderId: 'o-new' });
        transport.watch('ORDER-o-new');
        await hint('chatV2Inbox', 'LISTENER_READY');
        await settle();
        ws.isAlertsReady = false;
        forget();
    }

    /** Each new inbox subscription says once that it listens. A look can replace the first one. */
    async function listenAgain() {
        const heard = new Set<unknown>();

        for (let [inbox] = live('chatV2Inbox'); inbox && !heard.has(inbox); [inbox] = live('chatV2Inbox')) {
            heard.add(inbox);
            await hint('chatV2Inbox', 'LISTENER_READY');
        }
        await settle(3000);
    }

    it.each([
        ...(['1D', 'production', 'welcomeLines', 'doneAt', 'staffAlerts', 'sendKeyOnly'] as const).map(level => [level, true] as const),
        ...(['1D', 'production', 'doneAt'] as const).map(level => [level, false] as const),
    ])('W1 is asked once after a reconnect that turns features on, from %s, with alerts switched on: %s', async (level, hasAlertsOn) => {
        backend.hasAlertsOn = hasAlertsOn;
        await openOn(level);
        backend.setLevel(NEWEST);
        await drop('chatV2Inbox');
        await listenAgain();

        expect(backend.count(WELCOME)).toBe(1);
        expect(lines().at(-1)).toEqual(LINES);
    });

    it('W1 also when another chat is the first to be back after the whole connection dropped', async () => {
        await openOn('doneAt');
        await show();
        await hint('chatV2Updates', 'LISTENER_READY');
        forget();
        backend.setLevel('sendKeyOnly');
        (ws.options!.on!.closed as (event: unknown) => void)({});
        await hint('chatV2Updates', 'LISTENER_READY');
        await listenAgain();

        expect(live('chatV2Updates')).toHaveLength(1);
        expect(backend.count(WELCOME)).toBe(1);
        expect(lines().at(-1)).toEqual(LINES);
    });

    it.each(['doneAt', NEWEST] as const)('W2 is asked once after a reconnect that turns nothing on, on %s', async (level) => {
        await openOn(level);
        await drop('chatV2Inbox');
        await listenAgain();

        expect(backend.count(WELCOME)).toBe(1);
    });

    it.each(['1D', 'production', 'welcomeLines', 'doneAt', 'staffAlerts'] as const)('W3 is asked once when a look turns features on without a reconnect, from %s', async (level) => {
        await openOn(level);
        await show();
        await hint('chatV2Updates', 'LISTENER_READY');
        forget();
        backend.setLevel(NEWEST);
        // The other chat's subscription is the one that is back.
        const [before] = live('chatV2Inbox');

        await hint('chatV2Updates', 'LISTENER_READY');
        if (live('chatV2Inbox')[0] !== before) {
            await listenAgain();
        }
        await settle(3000);

        expect(backend.count(WELCOME)).toBe(1);
        expect(lines().at(-1)).toEqual(LINES);
    });
});

describe('staff readers: which other agents have opened a chat', () => {
    const MINH = { agentId: 'a-1', name: 'Minh', lastReadSequence: 's1' };
    const LAN = { agentId: 'a-2', name: 'Lan', lastReadSequence: 's0' };
    const ONE = 'GetChatV2StaffConversation';
    const readers = async () => (await transport.listConversations()).find(chat => chat.id === CHAT)?.staffReaders;
    const queriesWithReaders = () => new Set(names(backend.calls.filter(({ query }) => query?.includes('staffReaders {'))));

    it('asks only where one chat is read, and shows them', async () => {
        chats = [orderChat({ staffReaders: [MINH, LAN] })];
        await start('STAFF', NEWEST);
        expect(await readers()).toBeUndefined();
        await show();
        await transport.listConversationPage({ search: 'ORD-7', kind: 'order' });
        await transport.openConversation({ orderId: 'o-new' });
        await transport.sendMessage(text('c1', 'ORDER-o-new'));
        await reasonOf(transport.openConversation({ customerId: 'cust-1' }));

        expect(await readers()).toEqual([{ id: 'a-1', name: 'Minh', lastReadSequence: 's1' }, { id: 'a-2', name: 'Lan', lastReadSequence: 's0' }]);
        expect([...queriesWithReaders()].sort()).toEqual(['GetChatV2ConversationWithReceipts', ONE]);
        expect(rejected()).toEqual([]);
    });

    it('a customer never asks, and gets none even from a backend that says them', async () => {
        backend.on('GetChatV2ConversationWithReceipts', () => ok('chatV2Conversation', orderChat({ staffReaders: [MINH] })));
        await start('CUSTOMER', NEWEST);
        await show();
        await hint('chatV2Updates', 'PEER_READ');

        expect(await readers()).toBeUndefined();
        expect(queriesWithReaders().size).toBe(0);
    });

    it('a colleague opening the chat shows live, without reading the messages again', async () => {
        chats = [orderChat({ staffReaders: [] })];
        await start('STAFF', NEWEST);
        await show();
        expect(await readers()).toEqual([]);
        forget();
        chats = [orderChat({ staffReaders: [LAN] })];
        await hint('chatV2Updates', 'PEER_READ', { sequence: 's0' });

        expect(await readers()).toEqual([{ id: 'a-2', name: 'Lan', lastReadSequence: 's0' }]);
        expect(events).toContainEqual(expect.objectContaining({ type: 'conversation', conversation: expect.objectContaining({ staffReaders: [expect.objectContaining({ name: 'Lan' })] }) }));
        expect(backend.count('GetChatV2MessagesWithReactions')).toBe(0);

        // An older answer and the list, which has no readers, take nothing back.
        chats = [orderChat({ staffReaders: [{ ...LAN, lastReadSequence: 'r9' }] })];
        await hint('chatV2Updates', 'PEER_READ', { sequence: 's0' });
        await transport.listConversationPage();
        expect(await readers()).toEqual([{ id: 'a-2', name: 'Lan', lastReadSequence: 's0' }]);
    });

    it('the next person to sign in starts with none', async () => {
        chats = [orderChat({ staffReaders: [MINH] })];
        await start('STAFF', NEWEST);
        await show();
        chats = [orderChat()];
        await connect(OTHER);
        await transport.listConversationPage();

        expect(await readers()).toBeUndefined();
    });

    it('an older backend rejects it once, and the chat opens without them', async () => {
        await start('STAFF', 'messageSendKey');
        await show();
        expect(rejected()).toEqual(['GetChatV2ConversationWithReceipts', LOOK.STAFF]);
        forget();
        await hint('chatV2Updates', 'PEER_READ');
        await show();

        expect(await readers()).toBeUndefined();
        expect(queriesWithReaders().size).toBe(0);
        expect(backend.count('GetChatV2ConversationWithReceipts')).toBeGreaterThan(0);
        expect(rejected()).toEqual([]);
    });

    it('a look that fails does not keep the chat closed, and a later look turns them on', async () => {
        chats = [orderChat({ staffReaders: [MINH] })];
        await start('STAFF', NEWEST);
        backend.setLevel('messageSendKey');
        backend.failLook = busy;

        expect(await reasonOf(show())).toBe('fine');
        expect(await readers()).toBeUndefined();

        backend.setLevel(NEWEST);
        backend.failLook = undefined;
        await settle(60_000);
        await hint('chatV2Updates', 'PEER_READ');
        expect((await readers())?.map(({ name }) => name)).toEqual(['Minh']);
    });
});
