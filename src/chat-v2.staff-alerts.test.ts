import type { ClientOptions, Sink } from 'graphql-ws';

import { buildSchema, parse, validate } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatV2Conversation, ChatV2Signal, ChatV2UnreadChat, ChatV2WaitingChat } from './chat-v2.operations.ts';
import type { ChatConversation, ChatEvent, StaffAlertArrival } from './chat.type.ts';

import { isChatCancelled } from './chat-transport.error.ts';
import { GET_CAPABILITIES_STAFF_ALERTS, GET_CONVERSATION_1D, GET_CONVERSATIONS_1D, GET_STAFF_ALERTS, INBOX_UPDATES_STAFF_ALERTS, withStaffAlertConversationFields } from './chat-v2.operations.ts';
import { ChatV2Transport } from './chat-v2.transport.ts';
import { upsertConversation } from './chat.reducer.ts';

// Case numbers are the alert plan's (section 9).

const ME = { id: 'agent-1', name: 'Linh' };
const START = Date.parse('2026-12-27T03:00:00.000Z');
const LIST = 'GetChatV2ConversationsWithReceipts';
const ALERTS = 'GetChatV2StaffAlerts';
/** The first question about what the backend supports. */
const LOOK = 'GetChatV2CapabilitiesStaffReaders';
const FLAGS = {
    reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: true,
    followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true, welcomeLinesFallback: true,
};

type Input = Record<string, unknown>;

interface Call {
    name: string;
    query: string;
    input: Input;
    route?: string | undefined;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ok = (field: string, result: unknown) => ({ data: { [field]: { success: true, message: 'OK', result } } });
const failed = (code: string) => ({ errors: [{ message: code, extensions: { code } }] });

/** The staff side of a backend: chats with versions, their list, and the snapshot. */
class FakeBackend {
    calls: Call[] = [];
    chats = new Map<string, ChatV2Conversation>();
    changedAt = new Map<string, number>();
    readonly notices = new Map<string, ChatV2UnreadChat>();
    staffAlerts: boolean | 'unknown' = true;
    /** Snapshot page size, per list. */
    page = 500;
    override = new Map<string, (call: Call) => unknown>();
    /** Who the session cookie says is asking. */
    viewer: (input: Input) => string = () => ME.id;
    private sequence = 1000;
    private version = 1;

    /** A chat whose newest message is `minutesAgo` old. */
    add(id: string, minutesAgo: number, extra: Partial<ChatV2Conversation> = {}): ChatV2Conversation {
        const at = iso(START - minutesAgo * 60_000);
        const sequence = this.nextSequence();
        const chat: ChatV2Conversation = {
            id, channel: 'ORDER', orderId: `o-${id}`, orderCode: `ORD-${id}`, customerName: `Customer ${id}`, latestMessageSequence: sequence, lastMessageAt: at,
            lastReadSequence: '', done: false, doneRevision: 0, markDoneAvailable: true, following: false, followVersion: 0, followerNames: [], peerLastReadSequence: '',
            revision: 1, alert: null, lastMessage: { id: `m-${sequence}`, kind: 'CUSTOMER', sequence, sentAt: at, preview: `Hi from ${id}`, hasAttachment: false },
            ...extra,
        } as ChatV2Conversation;

        this.chats.set(id, chat);

        return chat;
    }

    nextSequence(): string {
        this.sequence += 1;

        return `s${this.sequence}`;
    }

    change(id: string, patch: Partial<ChatV2Conversation>): ChatV2Conversation {
        const known = this.chats.get(id)!;
        const chat = { ...known, revision: known.revision! + 1, ...patch };

        this.chats.set(id, chat);
        this.changedAt.set(id, Date.now());

        return chat;
    }

    /** A customer message, and the two signals about it. */
    write(id: string, text: string, { quiet = false, kind = 'CUSTOMER' as 'CUSTOMER' | 'AGENT' } = {}): { inbox: ChatV2Signal; notice: ChatV2Signal } {
        const sequence = this.nextSequence();
        const sentAt = iso(Date.now());
        const known = this.chats.get(id) ?? this.add(id, 0, { revision: 0 });
        const isCustomer = kind === 'CUSTOMER';
        const chat = this.change(id, {
            latestMessageSequence: sequence, lastMessageAt: sentAt, done: isCustomer ? false : known.done,
            alert: isCustomer ? known.alert ?? (quiet ? null : { waitingSince: sentAt, isNewSession: true }) : null,
            lastMessage: { id: `m-${sequence}`, kind, sequence, sentAt, preview: text, hasAttachment: false },
        });

        if (isCustomer) {
            const notice = this.notices.get(id);

            this.version += 1;
            this.notices.set(id, {
                conversationId: id, channel: chat.channel, count: (notice?.count ?? 0) + 1, version: this.version, lastSequence: sequence,
                audibleSequence: quiet ? notice?.audibleSequence ?? null : sequence,
            });
        }

        return { inbox: this.inboxSignal(id), notice: this.noticeSignal(id, sequence, quiet ? null : sequence, text) };
    }

    markDone(id: string): ChatV2Signal {
        this.change(id, { done: true, alert: null });
        this.notices.delete(id);

        return this.inboxSignal(id);
    }

    inboxSignal(id: string): ChatV2Signal {
        const { channel, orderId, orderCode, customerName, done, alert, lastMessage, revision } = this.chats.get(id)!;

        return { kind: 'INBOX', conversationId: id, channel, orderId: orderId ?? null, orderCode: orderCode ?? null, customerName: customerName ?? null, done, alert: alert ?? null, lastMessage: lastMessage ?? null, revision: revision! };
    }

    noticeSignal(id: string, sequence: string, audibleSequence: string | null, preview: string | null): ChatV2Signal {
        const notice = this.notices.get(id);

        return { kind: 'NEW_NOTICE', conversationId: id, channel: 'ORDER', unreadCount: notice?.count ?? 0, unreadVersion: notice?.version ?? this.version, arrival: { sequence, audibleSequence, preview } };
    }

    /** As the API answers a row: the notice's numbers on it. */
    view(chat: ChatV2Conversation): ChatV2Conversation {
        const notice = this.notices.get(chat.id);

        return { ...chat, agentUnreadCount: notice?.count ?? 0, agentUnreadVersion: notice?.version ?? null };
    }

    count(name: string): number {
        return this.calls.filter(call => call.name === name).length;
    }

    /** Requests for alerts, badge and list since the last `calls.length = 0`. */
    get names(): string[] {
        return this.calls.map(({ name }) => name);
    }

    private sorted(channel?: unknown): ChatV2Conversation[] {
        return [...this.chats.values()]
            .filter(chat => !channel || chat.channel === channel)
            .sort((a, b) => Date.parse(b.lastMessageAt!) - Date.parse(a.lastMessageAt!) || (a.id < b.id ? 1 : -1));
    }

    private list({ channel, limit, cursor, search }: Input) {
        const rows = this.sorted(channel).filter(chat => !search || chat.orderCode === search);
        const [at, id] = String(cursor ?? '').split('|');
        const from = cursor ? rows.filter(chat => chat.lastMessageAt! < at! || (chat.lastMessageAt === at && chat.id < id!)) : rows;
        const items = from.slice(0, Number(limit));
        const last = items.at(-1);

        return ok('chatV2Conversations', { items: items.map(chat => this.view(chat)), nextCursor: from.length > items.length && last ? `${last.lastMessageAt}|${last.id}` : null });
    }

    private alerts({ since, cursor }: Input) {
        const from = Number(cursor ?? 0);
        const waiting: ChatV2WaitingChat[] = this.sorted().filter(chat => chat.alert).map(chat => ({
            conversationId: chat.id, channel: chat.channel, orderId: chat.orderId ?? null, orderCode: chat.orderCode ?? null, customerName: chat.customerName ?? null,
            ...chat.alert!, revision: chat.revision!,
        }));
        const unread = [...this.notices.values()];
        const changed = since && !cursor ? this.sorted().filter(chat => (this.changedAt.get(chat.id) ?? 0) >= Date.parse(String(since)) - 10_000) : [];
        const hasMore = Math.max(waiting.length, unread.length) > from + this.page;

        const answer = ok('chatV2StaffAlerts', {
            waiting: waiting.slice(from, from + this.page), unread: unread.slice(from, from + this.page),
            changed: changed.length > 100 ? [] : changed.map(chat => this.view(chat)), tooManyChanged: changed.length > 100,
            nextCursor: hasMore ? String(from + this.page) : null, watermark: iso(Date.now()), serverTime: iso(Date.now()), viewerId: this.viewer({ since, cursor }),
        });

        // With the switch off the backend answers all the same.
        return { data: { ...answer.data, ...ok('chatV2Capabilities', { staffAlerts: this.staffAlerts }).data } };
    }

    private answer(call: Call): unknown {
        const override = this.override.get(call.name);

        return override ? override(call) : this.defaultAnswer(call);
    }

    private defaultAnswer({ name, input }: Call): unknown {
        switch (name) {
            case LOOK:
                return this.staffAlerts === 'unknown' ? failed('GRAPHQL_VALIDATION_FAILED') : ok('chatV2Capabilities', { ...FLAGS, staffAlerts: this.staffAlerts });
            case 'GetChatV2CapabilitiesStaffAlertsSendKey':
            case 'GetChatV2CapabilitiesStaffAlerts':
            case 'GetChatV2CapabilitiesSendKey':
                return failed('GRAPHQL_VALIDATION_FAILED');
            case 'GetChatV2CapabilitiesDoneAt':
                return this.staffAlerts === 'unknown' ? failed('GRAPHQL_VALIDATION_FAILED') : ok('chatV2Capabilities', FLAGS);
            case 'GetChatV2CapabilitiesWelcomeFallback':
                return ok('chatV2Capabilities', FLAGS);
            case LIST:
                return this.list(input);
            case ALERTS:
                return this.staffAlerts === 'unknown' ? failed('GRAPHQL_VALIDATION_FAILED') : this.alerts(input);
            case 'GetChatV2ConversationWithReceipts': {
                const chat = this.chats.get(String(input['conversationId'])) ?? [...this.chats.values()].find(({ orderId }) => orderId === input['orderId']);

                return ok('chatV2Conversation', chat ? this.view(chat) : null);
            }
            case 'GetChatV2MessagesWithReactions': {
                const last = this.chats.get(String(input['conversationId']))!.lastMessage!;

                return ok('chatV2Messages', { items: [{ id: last.id, authorId: 'c', authorName: null, kind: last.kind, sequence: last.sequence, sentAt: last.sentAt, contentFormat: 'PLAIN', body: last.preview ?? '', attachments: [] }], nextCursor: null });
            }
            case 'GetChatV2MediaCapabilities':
                return ok('chatV2MediaCapabilities', { uploadAvailable: true, formats: ['JPEG'], maxAttachments: 3, maxBytes: 1, maxEdge: 1, maxPixels: 1 });
            case 'GetChatV2StaffWelcomeLines':
                return ok('chatV2StaffWelcomeLines', null);
            default:
                throw new Error(`No handler for ${name}`);
        }
    }

    /** Answers `name` as things are when it is asked, but only once released. */
    hold(name: string): () => void {
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
            release = resolve;
        });

        const before = this.override.get(name);

        this.override.set(name, async (call) => {
            const answer = structuredClone(before ? before(call) : this.defaultAnswer(call));

            await released;

            return answer;
        });

        return () => {
            this.override.delete(name);
            release();
        };
    }

    fetch: typeof fetch = async (_url, init) => {
        const { operationName, query, variables } = JSON.parse(String(init?.body)) as { operationName: string; query: string; variables: { input: Input } };
        const call: Call = { name: operationName, query, input: variables.input };

        this.calls.push(call);

        const answer = await this.answer(call);

        return answer instanceof Response ? answer : new Response(JSON.stringify(answer), { headers: { 'Content-Type': 'application/json' } });
    };
}

class FakeWs {
    entries: Array<{ query: string; sink: Sink; disposed: boolean }> = [];

    options: ClientOptions | undefined;

    create = (options: ClientOptions) => ({
        ...(this.options = options, {}),
        subscribe: ({ query }: { query: string }, sink: Sink) => {
            const entry = { query, sink, disposed: false };

            this.entries.push(entry);

            return () => {
                entry.disposed = true;
            };
        },
        dispose: async () => {
            this.entries.forEach((entry) => {
                entry.disposed = true;
            });
        },
    });

    get active() {
        return this.entries.filter(entry => !entry.disposed);
    }

    get inbox() {
        return this.active.find(entry => entry.query.includes('chatV2Inbox('))!;
    }

    send(...signals: ChatV2Signal[]) {
        signals.forEach(signal => this.inbox.sink.next({ data: { chatV2Inbox: signal } }));
    }
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

describe('ChatV2Transport with staffAlerts', () => {
    let backend: FakeBackend;
    let ws: FakeWs;
    let transport: ChatV2Transport;
    let events: ChatEvent[];
    let arrivals: StaffAlertArrival[];
    /** The rows as `ChatProvider` keeps them. */
    let rows: ChatConversation[];

    beforeEach(() => {
        vi.useFakeTimers({ now: START });
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        backend = new FakeBackend();
        ws = new FakeWs();
        events = [];
        arrivals = [];
        rows = [];
        transport = new ChatV2Transport({ audience: 'STAFF', graphqlUrl: 'http://api.test/graphql', graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: 'http://api.test', fetch: backend.fetch, createWsClient: ws.create, sleep: async () => undefined });
        transport.subscribe((event) => {
            events.push(event);
            if (event.type === 'conversation') {
                rows = upsertConversation(rows, event.conversation, true);
            }
            else if (event.type === 'conversation:removed') {
                rows = rows.filter(row => !event.conversationIds.includes(row.id));
            }
        });
        transport.staffAlerts!.onArrival(batch => arrivals.push(...batch));
    });

    afterEach(() => {
        transport.disconnect();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const store = () => transport.staffAlerts!.getSnapshot();
    const ids = () => rows.map(row => row.remoteId);
    const rowOf = (id: string) => rows.find(row => row.remoteId === id)!;

    /** Live updates start while `connect` waits for the first snapshot. */
    async function connect(user: typeof ME) {
        const connected = transport.connect(user);

        connected.catch(() => undefined);
        await settle();
        if (ws.inbox?.query.includes('withNotices')) {
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
        }
        await connected;
    }

    async function start() {
        await connect(ME);
        await settle();
    }

    /** Loads pages of a list, as the inbox does while it is scrolled. Returns the cursor for the next one. */
    async function load(pages = 1, kind?: 'order' | 'general') {
        let cursor: string | undefined;

        for (let page = 0; page < pages; page += 1) {
            cursor = (await transport.listConversationPage({ ...(kind ? { kind } : {}), ...(cursor ? { cursor } : {}) })).nextCursor;
        }
        await settle();

        return cursor;
    }

    function fill(count: number, extra: Partial<ChatV2Conversation> = {}) {
        for (let index = 1; index <= count; index += 1) {
            backend.add(String(index).padStart(3, '0'), index, extra);
        }
    }

    it('keeps the name of a colleague who read while the snapshot was on its way, which has no readers', async () => {
        const LAN = { agentId: 'a-2', name: 'Lan', lastReadSequence: 's9999' };
        const thread = () => ws.active.find(entry => entry.query.includes('chatV2Updates('))!;

        fill(3);
        await start();
        await load();
        const { id } = await transport.openConversation({ conversationId: '003' });
        const leave = transport.watch(id);

        thread().sink.next({ data: { chatV2Updates: { kind: 'LISTENER_READY', conversationId: '003' } } });
        await settle();
        ws.send(backend.write('003', 'Hello?').inbox);

        // The chat's own read answers last, with a row that is no newer than the snapshot's.
        backend.override.set('GetChatV2ConversationWithReceipts', () => ok('chatV2Conversation', { ...backend.view(backend.chats.get('003')!), staffReaders: [LAN] }));
        const release = backend.hold('GetChatV2ConversationWithReceipts');

        ws.send({ kind: 'LISTENER_READY' });
        thread().sink.next({ data: { chatV2Updates: { kind: 'PEER_READ', conversationId: '003', sequence: 's9999' } } });
        await vi.advanceTimersByTimeAsync(4000);
        release();
        await settle();

        expect(rowOf('003').staffReaders).toEqual([{ id: 'a-2', name: 'Lan', lastReadSequence: 's9999' }]);
        leave();
    });

    it('sends documents the agreed schema accepts', () => {
        const schema = buildSchema(`
            scalar DateTime
            enum E_ChatV2Audience { CUSTOMER STAFF } enum E_ChatV2Channel { GENERAL ORDER } enum E_ChatV2AuthorKind { AGENT CUSTOMER SYSTEM } enum E_ChatV2InboxFilter { ALL FOLLOWING }
            type T_ChatV2Alert { waitingSince: DateTime! isNewSession: Boolean! }
            type T_ChatV2LastMessage { id: String! kind: E_ChatV2AuthorKind! sequence: String! sentAt: DateTime! preview: String hasAttachment: Boolean! }
            type T_ChatV2Conversation { id: ID! channel: E_ChatV2Channel! orderId: String latestMessageSequence: String! lastMessageAt: DateTime lastReadSequence: String! unreadCount: Int! unreadCountCapped: Boolean!
                done: Boolean! doneRevision: Int! doneThroughSequence: String doneAt: DateTime markDoneAvailable: Boolean! peerLastReadSequence: String! customerName: String orderCode: String followVersion: Int!
                agentUnreadCount: Int agentUnreadVersion: Float revision: Int alert: T_ChatV2Alert lastMessage: T_ChatV2LastMessage }
            type T_ChatV2Arrival { sequence: String! audibleSequence: String preview: String }
            type T_ChatV2Signal { kind: String! conversationId: String sequence: String customerId: String
                revision: Int channel: E_ChatV2Channel orderId: String orderCode: String customerName: String done: Boolean doneAt: DateTime hasOpenWork: Boolean alert: T_ChatV2Alert lastMessage: T_ChatV2LastMessage
                following: Boolean followVersion: Int unreadCount: Int unreadVersion: Float arrival: T_ChatV2Arrival }
            type T_ChatV2Capabilities { reply: Boolean! reactions: Boolean! reactionEmojis: [String!]! staffStart: Boolean! inboxSearch: Boolean! readReceipts: Boolean! customerUnread: Boolean! followerNames: Boolean!
                inboxOrderSearch: Boolean! customerId: Boolean! welcomeLines: Boolean! welcomeLinesFallback: Boolean! doneAt: Boolean! staffAlerts: Boolean! }
            type T_ChatV2WaitingChat { conversationId: String! channel: E_ChatV2Channel! orderId: String orderCode: String customerName: String waitingSince: DateTime! isNewSession: Boolean! revision: Int! }
            type T_ChatV2UnreadChat { conversationId: String! channel: E_ChatV2Channel! orderId: String orderCode: String customerName: String count: Int! version: Float! lastSequence: String! audibleSequence: String }
            type T_ChatV2StaffAlerts { waiting: [T_ChatV2WaitingChat!]! unread: [T_ChatV2UnreadChat!]! changed: [T_ChatV2Conversation!]! tooManyChanged: Boolean! nextCursor: String watermark: DateTime! serverTime: DateTime! viewerId: ID! }
            type T_ChatV2ConversationPage { items: [T_ChatV2Conversation!]! nextCursor: String }
            type R1 { success: Boolean! message: String result: T_ChatV2StaffAlerts } type R2 { success: Boolean! message: String result: T_ChatV2Capabilities }
            type R3 { success: Boolean! message: String result: T_ChatV2ConversationPage } type R4 { success: Boolean! message: String result: T_ChatV2Conversation }
            input Input_ChatV2StaffAlerts { audience: E_ChatV2Audience! since: DateTime cursor: String } input Input_ChatV2Capabilities { audience: E_ChatV2Audience! }
            input Input_ChatV2Page { audience: E_ChatV2Audience! filter: E_ChatV2InboxFilter limit: Int cursor: String } input Input_ChatV2Scope { audience: E_ChatV2Audience! conversationId: String }
            type Query { chatV2StaffAlerts(input: Input_ChatV2StaffAlerts!): R1! chatV2Capabilities(input: Input_ChatV2Capabilities!): R2! chatV2Conversations(input: Input_ChatV2Page!): R3! chatV2Conversation(input: Input_ChatV2Scope!): R4! }
            type Subscription { chatV2Inbox(audience: E_ChatV2Audience!, withNotices: Boolean = false): T_ChatV2Signal! }
        `);
        const documents = [GET_CAPABILITIES_STAFF_ALERTS, INBOX_UPDATES_STAFF_ALERTS, withStaffAlertConversationFields(GET_STAFF_ALERTS), withStaffAlertConversationFields(GET_CONVERSATIONS_1D), withStaffAlertConversationFields(GET_CONVERSATION_1D)];

        expect(documents.flatMap(({ name, query }) => validate(schema, parse(query)).map(problem => `${name}: ${problem.message}`))).toEqual([]);
        // The backend counts it message by message, so it isn't asked for.
        expect(documents.some(({ query }) => /\bunreadCountCapped\b/.test(query))).toBe(false);
    });

    describe('requests', () => {
        it('takes one snapshot and, only for an inbox, one list of 20 to start (81)', async () => {
            fill(30);
            await start();

            expect(backend.names).toEqual([ALERTS]);
            expect(store().status).toBe('ready');

            backend.calls.length = 0;
            await load();
            expect(backend.names).toEqual([LIST, 'GetChatV2MediaCapabilities']);
            expect(backend.calls[0]!.input).toEqual({ audience: 'STAFF', filter: 'ALL', limit: 20 });
            expect(rows).toHaveLength(20);
            expect(rowOf('001').lastMessage?.text).toBe('Hi from 001');
        });

        it('holds the list until live updates have started, but not for long', async () => {
            fill(3);
            void transport.connect(ME);
            await settle();

            const page = transport.listConversationPage({});

            await vi.advanceTimersByTimeAsync(2999);
            expect(backend.count(LIST)).toBe(0);
            await vi.advanceTimersByTimeAsync(1);
            expect((await page).conversations).toHaveLength(3);
            // Without a socket the snapshot still comes.
            expect(backend.count(ALERTS)).toBe(1);
        });

        it('makes none for a message, a reply, a read, a follow or Done', async () => {
            fill(3);
            await start();
            await load();
            backend.calls.length = 0;

            const question = backend.write('002', 'Where is it?');

            ws.send(question.inbox, question.notice);
            expect(rowOf('002')).toMatchObject({ unreadCount: 1, lastMessage: { text: 'Where is it?' } });
            expect(ids()[0]).toBe('002');
            expect(store().waiting.has('002')).toBe(true);

            ws.send({ kind: 'READ_STATE', conversationId: '002', channel: 'ORDER', unreadCount: 0, unreadVersion: 90 });
            expect(rowOf('002').unreadCount).toBe(0);
            expect(store().waiting.has('002')).toBe(true);

            ws.send({ kind: 'FOLLOW', conversationId: '002', following: true, followVersion: 4 });
            expect(rowOf('002').following).toBe(true);

            ws.send(backend.write('002', 'On its way', { kind: 'AGENT' }).inbox);
            expect(store().waiting.size).toBe(0);
            expect(rowOf('002').lastMessage).toMatchObject({ text: 'On its way', senderRole: 'staff' });

            ws.send(backend.markDone('002'));
            expect(rowOf('002')).toMatchObject({ done: true, markDoneAvailable: false });
            for (let index = 0; index < 100; index += 1) {
                const more = backend.write('003', `Message ${index}`);

                ws.send(more.inbox, more.notice);
            }
            await settle();
            expect(rowOf('003').unreadCount).toBe(100);
            expect(backend.names).toEqual([]);
        });

        it('makes one per timed check, whatever is loaded, and changes nothing when nothing was missed (35, 79)', async () => {
            fill(300, { alert: { waitingSince: iso(START), isNewSession: false } });
            await start();
            await load(15);
            expect(rows).toHaveLength(300);
            await minutes(3);

            const known = store();

            backend.calls.length = 0;
            events.length = 0;
            await minutes(2);
            expect(backend.names).toEqual([ALERTS]);
            expect(events).toEqual([]);
            expect(store()).toBe(known);
        });

        it('reads every page of 501 waiting chats, and stops one whose Done signal was lost (22, 79)', async () => {
            fill(501, { alert: { waitingSince: iso(START), isNewSession: false } });
            await start();
            expect(backend.count(ALERTS)).toBe(2);
            expect(store().waiting.size).toBe(501);

            backend.markDone('250');
            await minutes(2);
            expect(store().waiting.size).toBe(500);
            expect(store().waiting.has('250')).toBe(false);
            expect(backend.count(ALERTS)).toBe(3);
        });
    });

    describe('without the capability (26)', () => {
        it.each([['an old backend', 'unknown'], ['the switch off', false]] as const)('works as before on %s', async (_name, staffAlerts) => {
            backend.staffAlerts = staffAlerts;
            fill(2);
            await connect(ME);
            ws.send({ kind: 'LISTENER_READY' });
            await settle();

            expect(backend.count(ALERTS)).toBe(1);
            expect(store().status).toBe('off');
            expect(transport.capabilities.staffAlerts).toBe(false);
            expect(backend.calls.find(call => call.name === LIST)!.input).toEqual({ audience: 'STAFF', filter: 'ALL', limit: 50 });
            expect(backend.calls.some(call => call.name !== ALERTS && !call.name.startsWith('GetChatV2Capabilities') && /agentUnread|revision|withNotices|staffAlerts/.test(call.query))).toBe(false);
            expect(ws.inbox.query).toContain('ChatV2InboxUpdatesWithCustomer');

            backend.calls.length = 0;
            ws.send({ kind: 'INBOX', conversationId: '001' });
            await settle();
            expect(backend.names).toEqual([LIST]);
            await minutes(5);
            expect(backend.names).toEqual([LIST]);
        });

        it('never asks for it as a customer', async () => {
            const customer = new ChatV2Transport({ graphqlUrl: 'http://api.test/graphql', graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: 'http://api.test', fetch: backend.fetch, createWsClient: new FakeWs().create });

            backend.override.set('GetChatV2CustomerUnread', () => ok('chatV2CustomerUnread', { unreadCount: 0, unreadCountCapped: false, items: [] }));
            await customer.connect(ME);
            await settle();
            expect(backend.names.filter(name => name.startsWith('GetChatV2Capabilities'))).toEqual([]);
            expect(backend.calls.some(call => /staffAlerts|agentUnread|withNotices/.test(call.query))).toBe(false);
            expect(customer.staffAlerts).toBeUndefined();
            expect(customer.capabilities).not.toHaveProperty('staffAlerts');
            customer.disconnect();
        });

        it('goes back to the old way when the backend is rolled back, and forward again', async () => {
            fill(2);
            await start();
            await load();
            backend.staffAlerts = 'unknown';
            backend.calls.length = 0;
            await minutes(2);

            expect(store().status).toBe('off');
            expect(events).toContainEqual({ type: 'conversations:restart' });
            expect(backend.names.filter(name => name === ALERTS)).toHaveLength(1);
            expect(backend.calls.findLast(call => call.name === LIST)!.query).toContain('unreadCountCapped');

            // Each READY after a dropped connection replaces the document by the one the backend knows.
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            expect(ws.inbox.query).not.toContain('withNotices');
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            backend.staffAlerts = true;
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            expect(ws.inbox.query).toContain('withNotices: true');
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            expect(store().status).toBe('ready');
        });

        it('keeps alerts on when the backend can\'t say what it supports after a reconnect (34)', async () => {
            fill(1, { alert: { waitingSince: iso(START), isNewSession: true } });
            // Rejected once, so the backend was asked, and lacks `doneAt`: it is asked again after a reconnect.
            backend.override.set(ALERTS, () => {
                backend.override.delete(ALERTS);

                return failed('GRAPHQL_VALIDATION_FAILED');
            });
            await start();
            expect(store()).toMatchObject({ status: 'ready' });
            backend.override.set(LOOK, () => failed('RETRYABLE_DEPENDENCY'));
            backend.calls.length = 0;
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            expect(backend.names).toContain(LOOK);

            expect(store()).toMatchObject({ status: 'ready' });
            expect(store().waiting.size).toBe(1);
        });
    });

    it('reloads the list for a signal of an old worker, and takes a snapshot when no list is loaded', async () => {
        fill(3);
        await start();
        backend.calls.length = 0;
        ws.send({ kind: 'INBOX', conversationId: '003' });
        await settle();
        expect(backend.names).toEqual([ALERTS]);

        await load(1, 'order');
        backend.write('003', 'From an old worker');
        backend.calls.length = 0;
        ws.send({ kind: 'INBOX', conversationId: '003' });
        await settle();
        expect(backend.names).toEqual([LIST]);
        expect(backend.calls[0]!.input).toMatchObject({ channel: 'ORDER', limit: 20 });
        expect(ids()[0]).toBe('003');

        backend.calls.length = 0;
        ws.send({ kind: 'NEW_NOTICE', conversationId: '003' });
        await settle();
        expect(backend.names).toEqual([ALERTS]);
    });

    it('leaves all message text out for an agent who may not read it (30)', async () => {
        backend.add('001', 1);
        backend.chats.get('001')!.lastMessage!.preview = null;
        await start();
        await load();
        expect(rowOf('001').lastMessage?.text).toBe('');

        const { inbox, notice } = backend.write('001', 'Secret');

        ws.send({ ...inbox, lastMessage: { ...inbox.lastMessage!, preview: null } }, { ...notice, arrival: { ...notice.arrival!, preview: null } });
        expect(JSON.stringify([rows, arrivals])).not.toContain('Secret');
        expect(arrivals).toMatchObject([{ conversationId: '001', toast: true, chime: true }]);
    });

    describe('signed out (33)', () => {
        async function expectSilence() {
            expect(store()).toMatchObject({ status: 'signedOut', unread: { total: 0 } });
            expect(store().waiting.size).toBe(0);
            expect(events.filter(event => event.type === 'connection').at(-1)).toEqual({ type: 'connection', status: 'failed' });
            expect(ws.active).toHaveLength(0);

            backend.calls.length = 0;
            window.dispatchEvent(new Event('focus'));
            window.dispatchEvent(new Event('online'));
            await transport.staffAlerts!.refresh();
            await minutes(30);
            expect(backend.names).toEqual([]);
        }

        it.each([
            ['a request answers so', async () => {
                backend.override.set(ALERTS, () => failed('UNAUTHENTICATED'));
                await minutes(3);
            }],
            ['the socket closes with 4401', async () => ws.inbox.sink.error({ code: 4401, reason: 'Unauthorized' })],
            ['the subscription answers so', async () => ws.inbox.sink.next({ errors: [{ message: 'Sign in.', extensions: { code: 'UNAUTHENTICATED' } }] as never })],
        ])('stops everything when %s, until the next connect', async (_name, end) => {
            fill(2, { alert: { waitingSince: iso(START), isNewSession: true } });
            await start();
            transport.watch(rows[0]?.id ?? 'ORDER-o-001');
            await end();
            await settle();
            await expectSilence();

            backend.override.clear();
            await start();
            expect(store().status).toBe('ready');
            expect(store().waiting.size).toBe(2);
        });

        it.each([
            ['the first answer says so', true, [ALERTS]],
            ['a backend that lacks the newest field says so', 'unknown', [ALERTS, LOOK, 'GetChatV2CapabilitiesStaffAlertsSendKey', 'GetChatV2CapabilitiesStaffAlerts', 'GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesDoneAt']],
        ] as const)('asks nothing more on connect when %s', async (_name, staffAlerts, asked) => {
            backend.staffAlerts = staffAlerts;
            backend.override.set(asked.at(-1)!, () => failed('UNAUTHENTICATED'));

            await expect(connect(ME)).rejects.toMatchObject({ reason: 'signedOut' });
            await minutes(5);
            expect(backend.names).toEqual(asked);
            expect(store().status).toBe('signedOut');
        });

        it('goes on without alerts when they are rejected and the question after it fails for a passing reason', async () => {
            backend.staffAlerts = 'unknown';
            backend.override.set(LOOK, () => failed('RETRYABLE_DEPENDENCY'));
            backend.override.set('GetChatV2Conversations', () => ok('chatV2Conversations', { items: [], nextCursor: null }));
            await connect(ME);

            expect(backend.names).toEqual([ALERTS, ...Array.from({ length: 3 }, () => LOOK), 'GetChatV2Conversations']);
            expect(store().status).toBe('off');
        });

        it.each(['the first page', 'a later page'])('takes nothing of a snapshot made for another agent, told by %s', async (which) => {
            const mine = { waitingSince: iso(START), isNewSession: true };

            fill(2, { alert: mine });
            await start();
            await load();
            backend.page = 1;
            backend.write('009', 'For the other agent');
            backend.viewer = ({ cursor }) => (which === 'the first page' || cursor ? 'agent-2' : ME.id);
            backend.calls.length = 0;
            arrivals.length = 0;
            await minutes(3);

            expect(backend.names).toEqual(which === 'the first page' ? [ALERTS] : [ALERTS, ALERTS]);
            expect(ids()).not.toContain('009');
            expect(arrivals).toEqual([]);
            await expectSilence();
        });

        it('told that another agent is signed in, forgets the chats of this one at once', async () => {
            fill(2);
            await start();
            await load();
            await transport.listMessages('ORDER-o-001');
            events.length = 0;
            backend.viewer = () => 'agent-2';
            await minutes(3);

            const removed = events.flatMap(event => event.type === 'conversation:removed' ? event.conversationIds : []);

            expect(removed).toEqual(expect.arrayContaining(['ORDER-o-001', 'ORDER-o-002']));
            // Without it the inbox, the Order chat and the admin's page keep nothing open.
            expect(transport.capabilities.staffAlerts).toBeFalsy();
            expect(store().status).toBe('signedOut');
            await expectSilence();
        });

        it('drops late answers but keeps the open chat for the same agent, who may sign in again', async () => {
            fill(3);
            await start();
            await load();
            transport.watch('ORDER-o-002');
            await transport.listMessages('ORDER-o-002');

            const names = ['GetChatV2MessagesWithReactions', LIST, 'GetChatV2ConversationWithReceipts'];
            const releases = names.map(name => backend.hold(name));
            const reads = [transport.listMessages('ORDER-o-002'), transport.listConversationPage(), transport.openConversation({ conversationId: '003' })];
            const late = Promise.allSettled(reads);

            await settle();
            ws.inbox.sink.error({ code: 4401, reason: 'Unauthorized' });
            events.length = 0;
            await expect(transport.loadAttachment('http://api.test/rest/a.jpg')).rejects.toMatchObject({ reason: 'signedOut' });
            expect(backend.calls.at(-1)!.name).toBe('GetChatV2ConversationWithReceipts');

            // The same agent is back, and the chat moved on, before the old answers arrive.
            backend.write('002', 'Newer');
            backend.override.clear();
            await start();
            await load();
            events.length = 0;
            releases.forEach(release => release());
            expect((await late).map(({ status }) => status)).toEqual(['rejected', 'rejected', 'rejected']);
            expect(events).toEqual([]);
            expect((await transport.listConversations()).find(({ remoteId }) => remoteId === '002')).toMatchObject({ id: 'ORDER-o-002', lastMessage: { text: 'Newer' } });
        });

        it('says so when the session is over before the page opens', async () => {
            backend.override.set(LOOK, () => failed('UNAUTHENTICATED'));
            backend.override.set('GetChatV2CapabilitiesWelcomeFallback', () => failed('UNAUTHENTICATED'));
            backend.override.set('GetChatV2CapabilitiesWelcomeLines', () => failed('UNAUTHENTICATED'));
            backend.override.set(LIST, () => failed('UNAUTHENTICATED'));
            backend.override.set(ALERTS, () => failed('UNAUTHENTICATED'));
            for (const name of ['CustomerId', 'OrderSearch', 'Followers', 'Full', '']) {
                backend.override.set(`GetChatV2Capabilities${name}`, () => failed('UNAUTHENTICATED'));
            }
            backend.override.set('GetChatV2Conversations', () => failed('UNAUTHENTICATED'));

            await expect(connect(ME)).rejects.toMatchObject({ reason: 'signedOut' });
            expect(store().status).toBe('signedOut');
        });
    });

    it.each([
        ['429 with Retry-After', () => new Response('Too many requests', { status: 429, headers: { 'Retry-After': '300' } }), 1],
        ['5xx', () => new Response('<html>Bad gateway</html>', { status: 502 }), 7],
        ['network loss', () => { throw new TypeError('Failed to fetch'); }, 7],
    ])('rings on and backs off through %s (34)', async (_name, answer, requests) => {
        fill(1, { alert: { waitingSince: iso(START), isNewSession: true } });
        await start();
        await minutes(1.9);
        backend.override.set(ALERTS, answer);
        backend.calls.length = 0;
        await minutes(1.7);

        expect(store()).toMatchObject({ status: 'ready' });
        expect(store().waiting.size).toBe(1);
        // The timed check, then this request's own retries and nobody else's.
        expect(backend.names).toHaveLength(requests);
        expect(new Set(backend.names)).toEqual(new Set([ALERTS]));
    });

    describe('a first snapshot that fails', () => {
        const busy = () => failed('RETRYABLE_DEPENDENCY');
        const askedAt: number[] = [];
        /** Answers alerts with `answer`, and notes when each was asked. */
        const failAlerts = (answer: () => unknown) => backend.override.set(ALERTS, () => {
            askedAt.push(Date.now());

            return answer();
        });

        /** Connects with the clock running, as each try waits for the one before. */
        async function begin(ms = 100) {
            const connected = transport.connect(ME);

            connected.catch(() => undefined);
            await settle();
            ws.send({ kind: 'LISTENER_READY' });
            await vi.advanceTimersByTimeAsync(ms);
            await connected;
        }

        beforeEach(() => {
            askedAt.length = 0;
            fill(3, { alert: { waitingSince: iso(START), isNewSession: true } });
            backend.override.set('GetChatV2MessagesWithReactions', () => ok('chatV2Messages', { items: [], nextCursor: null }));
        });

        it.each([
            ['busy twice', busy, 2, 1],
            ['a rate limit', () => failed('RATE_LIMITED'), 2, 1],
            ['429 with Retry-After', () => new Response('Too many requests', { status: 429, headers: { 'Retry-After': '300' } }), 1, 5.1],
            ['no answer', () => new Promise(() => undefined), 2, 1],
        ])('turns alerts on without a reconnect after %s, and rings only for what is new', async (name, answer, asked, wait) => {
            backend.write('001', 'Old question');
            failAlerts(answer);
            await begin(name === 'no answer' ? 60_100 : 100);
            expect(store().status).toBe('off');
            expect(askedAt).toHaveLength(asked);
            backend.override.delete(ALERTS);
            backend.write('002', 'Asked meanwhile');
            backend.calls.length = 0;
            events.length = 0;

            // The inbox works meanwhile.
            ws.send({ kind: 'INBOX', conversationId: '002' });
            await settle();
            expect(backend.names[0]).toBe(LIST);
            expect(backend.count(ALERTS)).toBe(0);
            expect(ids()[0]).toBe('002');
            if (name === '429 with Retry-After') {
                await minutes(4.9);
                expect(backend.count(ALERTS)).toBe(0);
            }

            await minutes(wait);
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            expect(store()).toMatchObject({ status: 'ready', unread: { total: 2 } });
            expect(store().waiting.size).toBe(3);
            expect(transport.capabilities.staffAlerts).toBe(true);
            expect(ws.inbox.query).toContain('withNotices');
            // The inbox on screen loads its list again, with alerts.
            expect(events).toContainEqual({ type: 'conversations:restart' });
            await load();
            expect(arrivals).toEqual([]);

            ws.send(...Object.values(backend.write('003', 'New')));
            expect(arrivals).toMatchObject([{ conversationId: '003', toast: true, chime: true }]);
        });

        it('asks less and less often until it is answered, and leaves the inbox alone meanwhile', async () => {
            failAlerts(busy);
            await begin();
            backend.calls.length = 0;
            events.length = 0;
            await minutes(60);

            const waits = askedAt.slice(1).map((at, index) => at - askedAt[index]!).slice(1);

            // The waits of the snapshot's own retries after two failures: 8 s doubling to 2 min, with jitter.
            expect(waits.slice(0, 6)).toEqual([6000, 12_000, 24_000, 48_000, 90_000, 90_000]);
            expect(Math.min(...waits.slice(4))).toBe(90_000);
            expect(new Set(backend.names)).toEqual(new Set([ALERTS]));
            expect(events).toEqual([]);
            expect(store().status).toBe('off');

            backend.override.delete(ALERTS);
            await minutes(2);
            expect(store().status).toBe('ready');
        });

        it.each([
            ['switched off', () => { backend.staffAlerts = false; }],
            ['rejected', () => { backend.staffAlerts = 'unknown'; }],
            ['answered for a signed-out agent', () => backend.override.set(ALERTS, () => failed('UNAUTHENTICATED'))],
        ])('stops once it is %s', async (_name, change) => {
            failAlerts(busy);
            await begin();
            backend.override.delete(ALERTS);
            change();
            backend.calls.length = 0;
            await minutes(60);

            expect(backend.names).toEqual([ALERTS]);
            expect(store().status).toBe('off');
        });

        it.each([
            ['the session ends', () => transport.disconnect()],
            ['the user is forgotten', () => transport.forget()],
            ['another agent connects', async () => {
                backend.viewer = () => 'agent-2';
                backend.staffAlerts = false;
                await connect({ id: 'agent-2', name: 'Bao' });
            }],
        ])('stops when %s, also while it is asking', async (_name, end) => {
            for (const isAsking of [false, true]) {
                failAlerts(busy);
                await begin();
                let release = () => undefined as void;

                if (isAsking) {
                    backend.override.set(ALERTS, () => {
                        backend.override.delete(ALERTS);

                        return new Promise((resolve) => {
                            release = () => resolve(ok('chatV2StaffAlerts', { waiting: [], unread: [], changed: [], tooManyChanged: false, nextCursor: null, watermark: iso(START), serverTime: iso(START), viewerId: ME.id }));
                        });
                    });
                    await vi.advanceTimersByTimeAsync(7000);
                }
                else {
                    backend.override.delete(ALERTS);
                }
                await end();
                await settle();
                backend.calls.length = 0;
                const { status } = store();

                release();
                await minutes(60);
                expect(backend.names).toEqual([]);
                expect(store().status).toBe(status);
                transport.disconnect();
                backend.viewer = () => ME.id;
                backend.staffAlerts = true;
            }
        });

        it('takes nothing of an answer for another agent', async () => {
            failAlerts(busy);
            await begin();
            backend.override.delete(ALERTS);
            backend.viewer = () => 'agent-2';
            await minutes(1);

            expect(store()).toMatchObject({ status: 'signedOut', unread: { total: 0 } });
            expect(ids()).toEqual([]);
            backend.calls.length = 0;
            await minutes(60);
            expect(backend.names).toEqual([]);
        });

        it('also when a look had just turned alerts on in an open chat', async () => {
            backend.staffAlerts = 'unknown';
            await start();
            expect(store().status).toBe('off');
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            backend.staffAlerts = true;
            failAlerts(busy);
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            ws.send({ kind: 'LISTENER_READY' });
            await vi.advanceTimersByTimeAsync(4000);
            expect(askedAt).toHaveLength(2);
            expect(store().status).toBe('off');

            backend.override.delete(ALERTS);
            await minutes(1);
            ws.send({ kind: 'LISTENER_READY' });
            await settle();
            expect(store().status).toBe('ready');
        });
    });

    it('drops the alerts of the user before, and their late answers (78)', async () => {
        fill(2, { alert: { waitingSince: iso(START), isNewSession: true } });
        await start();
        expect(store().waiting.size).toBe(2);

        let finish!: (value: unknown) => void;

        backend.override.set(ALERTS, () => new Promise((resolve) => {
            finish = resolve;
        }));
        void transport.staffAlerts!.refresh();
        await settle();

        const late = finish;

        void transport.connect({ id: 'agent-2', name: 'Bao' });
        await settle();
        expect(store()).toMatchObject({ status: 'loading' });
        expect(store().waiting.size).toBe(0);
        late(ok('chatV2StaffAlerts', { waiting: [{ conversationId: '001', channel: 'ORDER', waitingSince: iso(START), isNewSession: true, revision: 1 }], unread: [], changed: [], tooManyChanged: false, nextCursor: null, watermark: iso(START), serverTime: iso(START) }));
        await settle();
        expect(store()).toMatchObject({ status: 'loading' });
        expect(store().waiting.size).toBe(0);
    });

    describe('another user (78)', () => {
        const messages = 'GetChatV2MessagesWithReactions';
        const single = 'GetChatV2ConversationWithReceipts';

        it.each([
            ['the thread', messages, () => transport.listMessages('ORDER-o-001')],
            ['saved messages', 'GetChatV2Messages', () => transport.fetchMessagePage('001')],
            ['a message by id', 'GetChatV2MessagesByIds', () => transport.toggleReaction('ORDER-o-001', 'm-unknown', '👍')],
            ['a reaction', 'SetChatV2Reaction', () => transport.toggleReaction('ORDER-o-001', backend.chats.get('001')!.lastMessage!.id, '👍')],
            ['a chat', single, () => transport.openConversation({ conversationId: '001' })],
            ['a chat\'s state', 'GetChatV2Conversation', () => transport.fetchConversationState('001')],
            ['the list', LIST, () => transport.listConversationPage()],
            ['a search', LIST, () => transport.listConversations({ search: 'ORD-001' })],
            ['an Order search', 'InboxOrderSearch', () => transport.listConversationPage({ kind: 'order', search: 'ORD-001' })],
        ] as const)('never lets in a late answer about %s, and keeps nothing', async (_name, name, ask) => {
            const answers: Record<string, () => unknown> = {
                GetChatV2Messages: () => ok('chatV2Messages', { items: [], nextCursor: null }),
                GetChatV2MessagesByIds: () => ok('chatV2MessagesByIds', [{ id: 'm-unknown', authorId: 'c', authorName: 'Secret', kind: 'CUSTOMER', sequence: 's1', sentAt: iso(START), contentFormat: 'PLAIN', body: 'Secret', attachments: [] }]),
                SetChatV2Reaction: () => ok('setChatV2Reaction', { reactions: [] }),
                GetChatV2Conversation: () => ok('chatV2Conversation', backend.chats.get('001')),
                InboxOrderSearch: () => ok('chatV2InboxOrderSearch', { items: [{ orderId: 'o-001', orderCode: 'ORD-001', customerName: 'Secret', conversation: backend.view(backend.chats.get('001')!) }], nextCursor: null }),
            };

            fill(2);
            await start();
            await load();
            await transport.listMessages('ORDER-o-001');
            if (answers[name]) {
                backend.override.set(name, answers[name]);
            }

            const release = backend.hold(name);
            const late = Promise.allSettled([ask()]);

            await settle();
            expect(backend.count(name)).toBeGreaterThan(0);
            backend.viewer = () => 'agent-2';
            await connect({ id: 'agent-2', name: 'Bao' });
            events.length = 0;
            backend.calls.length = 0;
            release();
            expect((await late)[0]!.status).toBe('rejected');
            await settle();

            expect(events).toEqual([]);
            expect(backend.names).toEqual([]);
            expect(await transport.listConversations()).toEqual([]);
            expect((await transport.listMessages('ORDER-o-001')).messages).toEqual([]);
            expect((transport as unknown as { messages: Map<string, unknown> }).messages.size).toBe(0);
        });

        it('stops an upload and an image download between their steps', async () => {
            let answer!: (response: Response) => void;
            const uploads = vi.fn(async () => {
                backend.viewer = () => 'agent-2';
                await connect({ id: 'agent-2', name: 'Bao' });

                return { status: 204 };
            });

            backend.add('001', 1);
            transport.disconnect();
            transport = new ChatV2Transport({
                audience: 'STAFF', graphqlUrl: 'http://api.test/graphql', graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: 'http://api.test', createWsClient: ws.create, sleep: async () => undefined, uploadBytes: uploads,
                fetch: (url, init) => (init?.method === 'POST' ? backend.fetch(url, init) : new Promise((resolve) => {
                    answer = resolve;
                })),
            });
            await start();
            await load();
            backend.override.set('CreateChatV2ImageIntent', () => ok('createChatV2ImageIntent', { id: 'image-1' }));

            const image = Promise.allSettled([transport.loadAttachment('http://api.test/rest/a.jpg')]);

            await expect(transport.uploadAttachment('ORDER-o-001', new File(['x'], 'a.jpg', { type: 'image/jpeg' }), () => undefined)).rejects.toSatisfy(isChatCancelled);
            expect(uploads).toHaveBeenCalledTimes(1);
            expect(backend.names.filter(name => /Complete|Discard/.test(name))).toEqual([]);
            answer(new Response('private'));
            expect((await image)[0]!.status).toBe('rejected');
        });

        it('forgets the user on request, with every answer still on its way', async () => {
            fill(2);
            await start();
            await load();
            await transport.listMessages('ORDER-o-001');

            const release = backend.hold(messages);
            const late = Promise.allSettled([transport.listMessages('ORDER-o-001')]);

            await settle();
            transport.forget();
            events.length = 0;
            release();
            expect((await late)[0]!.status).toBe('rejected');
            expect(events).toEqual([]);
            expect(await transport.listConversations()).toEqual([]);
            expect(ws.active).toHaveLength(0);
            expect(store()).toMatchObject({ status: 'loading', unread: { total: 0 } });
        });

        it('drops a customer\'s late answer for another customer, not for the same one', async () => {
            const customer = new ChatV2Transport({ audience: 'CUSTOMER', graphqlUrl: 'http://api.test/graphql', graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: 'http://api.test', fetch: backend.fetch, createWsClient: ws.create, sleep: async () => undefined });

            backend.add('general', 1, { channel: 'GENERAL', orderId: null });
            backend.override.set(single, () => ok('chatV2Conversation', backend.view(backend.chats.get('general')!)));
            for (const [next, status] of [['customer-1', 'fulfilled'], ['customer-2', 'rejected']] as const) {
                await customer.connect({ id: 'customer-1', name: 'An' });

                const release = backend.hold(messages);
                const late = Promise.allSettled([customer.listMessages('GENERAL-customer-1')]);

                await settle();
                await customer.connect({ id: next, name: 'An' });
                release();
                expect((await late)[0]!.status).toBe(status);
            }
            customer.disconnect();
        });
    });

    describe('signals that overtake a read (20, 41, 65)', () => {
        const follow = (id: string, followVersion = 5): ChatV2Signal => ({ kind: 'FOLLOW', conversationId: id, following: true, followVersion });

        it('puts a message and a follow that arrive during the first page into it, once', async () => {
            fill(3);
            await start();

            const release = backend.hold(LIST);
            const page = transport.listConversationPage();

            await settle();
            ws.send(backend.write('002', 'Second').inbox, follow('003'), backend.write('009', 'A new customer').inbox, follow('009'));
            release();
            await page;

            expect(ids()).toEqual(expect.arrayContaining(['009', '002', '001', '003']));
            expect(rows).toHaveLength(4);
            expect(rowOf('002').lastMessage?.text).toBe('Second');
            expect(rowOf('003').following).toBe(true);
            expect(rowOf('009')).toMatchObject({ following: true, lastMessage: { text: 'A new customer' } });
        });

        it('keeps the server\'s cursor, and what arrives during the next page', async () => {
            fill(25);
            await start();

            const cursor = await load();
            const release = backend.hold(LIST);
            const page = transport.listConversationPage({ cursor: cursor! });

            await settle();
            ws.send(backend.markDone('023'), follow('024'), backend.write('025', 'Up').inbox);
            release();
            await page;

            expect(rows).toHaveLength(25);
            expect(rowOf('023').done).toBe(true);
            expect(rowOf('024').following).toBe(true);
            expect(ids()[0]).toBe('025');

            backend.calls.length = 0;
            expect((await transport.listConversationPage({ cursor: cursor! })).conversations.map(({ remoteId }) => remoteId)).toEqual(['021', '022', '023', '024']);
        });

        it.each([
            ['a search', LIST, () => transport.listConversationPage({ search: 'ORD-023' })],
            ['the old search', LIST, () => transport.listConversations({ search: 'ORD-023' })],
            ['an Order search', 'InboxOrderSearch', () => transport.listConversationPage({ kind: 'order', search: 'ORD-023' })],
            ['opening the chat', 'GetChatV2ConversationWithReceipts', () => transport.openConversation({ conversationId: '023' })],
        ] as const)('keeps what arrives about a chat not loaded during %s', async (_name, name, ask) => {
            fill(25);
            await start();
            await load();
            backend.override.set('InboxOrderSearch', () => ok('chatV2InboxOrderSearch', { items: [{ orderId: 'o-023', orderCode: 'ORD-023', conversation: backend.view(backend.chats.get('023')!) }], nextCursor: null }));

            const release = backend.hold(name);
            const asked = ask();

            await settle();
            ws.send(follow('023'), backend.markDone('023'));
            release();
            await asked;

            expect(rowOf('023')).toMatchObject({ done: true, following: true });
        });

        it('keeps what arrives while the lists start again', async () => {
            fill(3);
            await start();
            await load();

            const release = backend.hold(LIST);
            const page = transport.listConversationPage();

            await settle();
            ws.send(backend.write('009', 'New').inbox, backend.markDone('003'));
            release();
            await page;

            expect(rows).toHaveLength(4);
            expect(rowOf('009').lastMessage?.text).toBe('New');
            expect(rowOf('003').done).toBe(true);
        });

        it('keeps what a snapshot tells during the first page', async () => {
            fill(3);
            await start();

            const release = backend.hold(LIST);
            const page = transport.listConversationPage();

            await settle();
            await vi.advanceTimersByTimeAsync(5000);
            backend.write('002', 'Its signal was lost');
            backend.write('009', 'This one too');
            void transport.staffAlerts!.refresh();
            await settle();
            release();
            await page;

            expect(rows).toHaveLength(4);
            expect(rowOf('002').lastMessage?.text).toBe('Its signal was lost');
            expect(rowOf('009').lastMessage?.text).toBe('This one too');
        });

        it('remembers a follow of a chat that is not loaded until its message brings the row', async () => {
            fill(25);
            await start();
            await load();
            ws.send(follow('025'), backend.write('025', 'Hello').inbox);

            expect(rowOf('025')).toMatchObject({ following: true, lastMessage: { text: 'Hello' } });
        });
    });

    describe('catching up without reloading the list', () => {
        it('updates only what changed after a reconnect with 300 rows loaded (36)', async () => {
            fill(300);
            await start();
            await load(15);
            backend.write('100', 'One');
            backend.write('200', 'Two');
            backend.change('250', { following: true, followVersion: 1 });
            backend.calls.length = 0;
            events.length = 0;

            ws.send({ kind: 'LISTENER_READY' });
            await vi.advanceTimersByTimeAsync(3000);

            expect(backend.names).toEqual([ALERTS]);
            expect(new Set(events.flatMap(event => (event.type === 'conversation' ? [event.conversation.remoteId] : [])))).toEqual(new Set(['100', '200', '250']));
            expect(rows).toHaveLength(300);
            expect(ids().slice(0, 3)).toEqual(['200', '100', '001']);
            expect(arrivals).toMatchObject([{ conversationId: '100', toast: true, chime: true }, { conversationId: '200', toast: true, chime: true }]);
        });

        it('announces a message missed offline in the open chat before the page marks it read (1b, 6)', async () => {
            fill(5);
            await start();
            await load();

            const open = rowOf('003');
            const readAll = async () => {
                const { latestMessageSequence } = backend.chats.get('003')!;

                await transport.markRead(open.id, { id: 'm', createdAt: 0, sequence: latestMessageSequence! } as never);
            };

            backend.override.set('MarkChatV2Read', ({ input }) => {
                backend.notices.set('003', { ...backend.notices.get('003')!, count: 0, version: 99 });
                backend.change('003', { lastReadSequence: String(input['sequence']) });

                return ok('markChatV2Read', { lastReadSequence: input['sequence'] });
            });
            // The client connects again by itself, so no subscription fails.
            ws.options!.on!.closed!({});
            backend.write('003', 'Are you there?');

            const read = readAll();

            await settle();
            expect(backend.count('MarkChatV2Read')).toBe(0);
            await vi.advanceTimersByTimeAsync(1000);
            ws.send({ kind: 'LISTENER_READY' });
            await vi.advanceTimersByTimeAsync(4000);
            await read;

            expect(arrivals).toMatchObject([{ conversationId: '003', unreadCount: 1, toast: true, chime: true }]);
            expect(backend.count('MarkChatV2Read')).toBe(1);
            expect(store().unread.total).toBe(0);

            // Connected again: a read waits for nothing.
            await readAll();
            expect(backend.count('MarkChatV2Read')).toBe(2);
        });

        it('a read waits for the connection too: a snapshot during the outage does not end the wait', async () => {
            fill(5);
            await start();
            await load();
            backend.override.set('MarkChatV2Read', ({ input }) => {
                backend.notices.set('003', { ...backend.notices.get('003')!, count: 0, version: 99 });

                return ok('markChatV2Read', { lastReadSequence: input['sequence'] });
            });
            ws.options!.on!.closed!({});
            await minutes(3);
            expect(backend.count(ALERTS)).toBeGreaterThan(1);
            backend.write('003', 'Still there?');

            const read = transport.markRead(rowOf('003').id, { id: 'm', createdAt: 0, sequence: 's9999' } as never);

            await vi.advanceTimersByTimeAsync(1000);
            expect(backend.count('MarkChatV2Read')).toBe(0);
            ws.send({ kind: 'LISTENER_READY' });
            await vi.advanceTimersByTimeAsync(4000);
            await read;
            expect(arrivals).toMatchObject([{ conversationId: '003', toast: true, chime: true }]);
        });

        it('a read that the end of the session cancelled fails, so it is tried again', async () => {
            fill(5);
            await start();
            await load();
            ws.options!.on!.closed!({});

            const read = transport.markRead(rowOf('003').id, { id: 'm', createdAt: 0, sequence: 's9999' } as never);
            const failure = expect(read).rejects.toThrow();

            transport.disconnect();
            await failure;
            expect(backend.count('MarkChatV2Read')).toBe(0);
        });

        it('an old socket that closes late does not hold up the reads of the next connection', async () => {
            fill(5);
            await start();
            await load();

            const old = ws.options!;

            transport.disconnect();
            await start();
            old.on!.closed!({});
            backend.override.set('MarkChatV2Read', ({ input }) => ok('markChatV2Read', { lastReadSequence: input['sequence'] }));
            await transport.markRead(rowOf('003').id, { id: 'm', createdAt: 0, sequence: 's9999' } as never);
            expect(backend.count('MarkChatV2Read')).toBe(1);
        });

        it('a read waits only so long for a server that does not answer', async () => {
            fill(5);
            await start();
            await load();
            backend.override.set('MarkChatV2Read', ({ input }) => ok('markChatV2Read', { lastReadSequence: input['sequence'] }));
            backend.override.set(ALERTS, () => failed('RETRYABLE_DEPENDENCY'));
            ws.inbox.sink.error(new Error('socket closed'));

            const read = transport.markRead(rowOf('003').id, { id: 'm', createdAt: 0, sequence: 's9999' } as never);

            await vi.advanceTimersByTimeAsync(10_000);
            await read;
            expect(backend.count('MarkChatV2Read')).toBe(1);
        });

        it('finds a new customer whose signal was lost (37, 38)', async () => {
            fill(30);
            await start();
            await load();
            await minutes(1);

            const wroteAt = Date.now();

            backend.write('new', 'Hello?');
            await minutes(1);

            expect(ids()[0]).toBe('new');
            expect(rowOf('new')).toMatchObject({ unreadCount: 1, orderCode: 'ORD-new', lastMessage: { text: 'Hello?' } });
            expect(store().unread).toEqual({ order: 1, general: 0, total: 1 });
            expect(arrivals).toEqual([{ kind: 'order', conversationId: 'new', customerName: 'Customer new', preview: 'Hello?', unreadCount: 1, toast: true, chime: true }]);
            // Rings by when it was written, however late it was found.
            expect(store().waiting.get('new')).toMatchObject({ waitingSince: wroteAt, isNewSession: true });
        });

        it('moves a loaded chat to the top, and the next page neither repeats nor skips one (39, 40)', async () => {
            fill(100);
            await start();

            const cursor = await load(3);

            expect(rows).toHaveLength(60);
            backend.write('055', 'Still there?');
            // Also the last loaded row, where the next page starts.
            backend.write('060', 'Me too');
            await minutes(2);
            expect(ids().slice(0, 2).sort()).toEqual(['055', '060']);
            expect(rows).toHaveLength(60);

            await transport.listConversationPage({ cursor: cursor! });
            expect(rows).toHaveLength(80);
            expect(new Set(ids()).size).toBe(80);
            expect(ids().at(-1)).toBe('080');
            expect(ids().slice(2, 5)).toEqual(['001', '002', '003']);
        });

        it.each(['before', 'during', 'after'] as const)('keeps a newer signal that arrives %s the snapshot (41)', async (moment) => {
            fill(3);
            await start();
            await load();
            backend.write('002', 'First');

            const stale = await (await backend.fetch('', { body: JSON.stringify({ operationName: ALERTS, query: '', variables: { input: { since: iso(START - 60_000) } } }) })).json() as unknown;
            const { inbox, notice } = backend.write('002', 'Second');
            let finish!: () => void;

            backend.override.set(ALERTS, () => new Promise((resolve) => {
                finish = () => resolve(stale);
            }));
            if (moment === 'before') {
                ws.send(inbox, notice);
            }
            void transport.staffAlerts!.refresh();
            await settle();
            if (moment === 'during') {
                ws.send(inbox, notice);
            }
            finish();
            await settle();
            if (moment === 'after') {
                ws.send(inbox, notice);
            }

            expect(rows.filter(row => row.remoteId === '002')).toHaveLength(1);
            expect(rowOf('002')).toMatchObject({ unreadCount: 2, lastMessage: { text: 'Second' } });
        });

        it('sends the last complete watermark, which the server overlaps by 10 s (42, 63)', async () => {
            fill(3);
            await start();
            await load();
            await vi.advanceTimersByTimeAsync(110_000);

            // Committed just before the next watermark, but not visible to that read.
            const known = backend.chats.get('003')!;

            backend.write('003', 'Late');

            const late = backend.chats.get('003')!;

            backend.chats.set('003', known);
            backend.notices.clear();
            await vi.advanceTimersByTimeAsync(10_000);
            expect(rowOf('003').lastMessage?.text).toBe('Hi from 003');
            backend.chats.set('003', late);
            // Written 10 s before the watermark that the next check sends.
            await minutes(2);
            expect(backend.calls.findLast(call => call.name === ALERTS)!.input['since']).toBe(iso(START + 120_000));
            expect(rowOf('003').lastMessage?.text).toBe('Late');
        });

        it('asks further back when a list was still loading, so its older rows are corrected', async () => {
            fill(3);
            await start();

            const stale = await (await backend.fetch('', { body: JSON.stringify({ operationName: LIST, query: '', variables: { input: { limit: 20 } } }) })).json() as unknown;
            let finish!: () => void;

            await minutes(1.9);
            backend.override.set(LIST, () => new Promise((resolve) => {
                finish = () => resolve(stale);
            }));

            const page = transport.listConversationPage({});

            // Changed and told by the snapshot while the list, read before it, is on its way.
            backend.change('002', { following: true, followVersion: 1 });
            await minutes(0.2);
            finish();
            await page;
            expect(rowOf('002').following).toBe(true);
            await minutes(2);
            expect(rowOf('002').following).toBe(true);
            // The list was asked at 114 s, 6 s before the snapshot.
            expect(backend.calls.findLast(call => call.name === ALERTS)!.input['since']).toBe(iso(START + 114_000));
        });

        it('starts the list again when over 100 chats changed, and keeps the open one (43, 45)', async () => {
            fill(150);
            await start();
            await load(3);

            // Opened from a search, and far below the loaded rows.
            const opened = await transport.openConversation({ conversationId: '140' });

            transport.watch(opened.id);
            await settle();

            const cursor = (await transport.listConversationPage({})).nextCursor;

            expect(rows).toHaveLength(21);
            for (let index = 1; index <= 101; index += 1) {
                backend.change(String(index).padStart(3, '0'), { followerNames: ['An'] });
            }
            events.length = 0;
            await minutes(2);
            expect(events).toContainEqual({ type: 'conversations:restart' });

            // The inbox answers the event by loading the first page again.
            await load();
            expect(rows).toHaveLength(21);
            expect(ids().at(-1)).toBe('140');
            expect(events.some(event => event.type === 'conversation:removed' && event.conversationIds.includes(opened.id))).toBe(false);
            expect(ws.active.filter(entry => entry.query.includes('chatV2Updates('))).toHaveLength(1);

            // Scrolling to it later adds no second row.
            let next = cursor;

            while (next) {
                next = (await transport.listConversationPage({ cursor: next })).nextCursor;
            }
            expect(rows).toHaveLength(150);
            expect(new Set(ids()).size).toBe(150);
        });

        it('asks the lists to start again until one has loaded', async () => {
            fill(120);
            await start();
            await load();
            fill(120, { revision: 9 });
            backend.chats.forEach((_chat, id) => backend.change(id, {}));
            await minutes(2);
            events.length = 0;
            await minutes(2);
            expect(events).toContainEqual({ type: 'conversations:restart' });
            await load();
            events.length = 0;
            await minutes(2);
            expect(events).not.toContainEqual({ type: 'conversations:restart' });
        });

        it('sorts chats with the same time like the backend (44)', async () => {
            for (const id of ['b', 'c', 'a']) {
                backend.add(id, 5);
            }
            await start();

            const { conversations } = await transport.listConversationPage({});

            expect(conversations.map(row => row.remoteId)).toEqual(['c', 'b', 'a']);
            expect(ids()).toEqual(['c', 'b', 'a']);
            backend.change('a', { following: true, followVersion: 1 });
            await minutes(2);
            expect(ids()).toEqual(['c', 'b', 'a']);
            expect((await transport.listConversations()).map(row => row.remoteId)).toEqual(['c', 'b', 'a']);
        });

        it('moves the open chat to the top on a message or a reply, and shows the message in it (46)', async () => {
            fill(60);
            await start();
            await load(2);

            const open = rowOf('040');

            transport.watch(open.id);
            await transport.listMessages(open.id);

            const { inbox, notice } = backend.write('040', 'One more thing');

            ws.send(inbox, notice);
            ws.active.find(entry => entry.query.includes('chatV2Updates('))!.sink.next({ data: { chatV2Updates: { kind: 'MESSAGE', conversationId: '040' } } });
            await settle();
            expect(ids()[0]).toBe('040');
            expect(rows).toHaveLength(40);
            expect(events).toContainEqual({ type: 'message:new', message: expect.objectContaining({ conversationId: open.id, text: 'One more thing' }) });

            ws.send(backend.write('030', 'Meanwhile').inbox);
            ws.send(backend.write('040', 'Sure', { kind: 'AGENT' }).inbox);
            await vi.advanceTimersByTimeAsync(1000);
            expect(new Set(ids().slice(0, 2))).toEqual(new Set(['030', '040']));
        });

        it('fetches a message of the open chat whose own signal was lost, and asks nothing when it came', async () => {
            fill(5);
            await start();
            await load();

            const open = rowOf('003');

            transport.watch(open.id);
            await transport.listMessages(open.id);
            await settle();

            const thread = () => ws.active.find(entry => entry.query.includes('chatV2Updates('))!;

            // Both signals come: one refetch, and the check after it finds nothing missing.
            ws.send(backend.write('003', 'First').inbox);
            thread().sink.next({ data: { chatV2Updates: { kind: 'MESSAGE', conversationId: '003' } } });
            await settle();
            backend.calls.length = 0;
            await vi.advanceTimersByTimeAsync(5000);
            expect(backend.names).toEqual([]);

            // Only the row's signal comes.
            ws.send(backend.write('003', 'Second').inbox);
            await vi.advanceTimersByTimeAsync(5000);
            expect(backend.count('GetChatV2MessagesWithReactions')).toBe(1);
            expect(events).toContainEqual({ type: 'message:new', message: expect.objectContaining({ conversationId: open.id, text: 'Second' }) });

            arrivals.length = 0;

            // The notice was lost with it: announced before the chat shows, and so reads, the message.
            const { inbox } = backend.write('003', 'Nobody told');

            events.length = 0;
            ws.send(inbox);
            transport.staffAlerts!.onArrival(() => expect(events.some(event => event.type === 'message:new')).toBe(false));
            await vi.advanceTimersByTimeAsync(5000);
            expect(arrivals).toMatchObject([{ conversationId: '003', preview: 'Nobody told', chime: true }]);
            expect(events).toContainEqual({ type: 'message:new', message: expect.objectContaining({ text: 'Nobody told' }) });

            // A slow answer to the normal refetch is not asked for twice.
            const release = backend.hold('GetChatV2MessagesWithReactions');

            backend.calls.length = 0;
            ws.send(backend.write('003', 'Slow').inbox);
            thread().sink.next({ data: { chatV2Updates: { kind: 'MESSAGE', conversationId: '003' } } });
            await vi.advanceTimersByTimeAsync(5000);
            release();
            await vi.advanceTimersByTimeAsync(5000);
            expect(backend.count('GetChatV2MessagesWithReactions')).toBe(1);

            // Not for a chat that was left.
            ws.send(backend.write('003', 'Third').inbox);
            transport.disconnect();
            backend.calls.length = 0;
            await vi.advanceTimersByTimeAsync(5000);
            expect(backend.names).toEqual([]);
        });

        it('stops asking for a message of the open chat that the server never lists, and asks again for the next one', async () => {
            fill(5);
            await start();
            await load();

            const open = rowOf('003');

            transport.watch(open.id);
            await transport.listMessages(open.id);
            await settle();
            backend.override.set('GetChatV2MessagesWithReactions', () => ok('chatV2Messages', { items: [], nextCursor: null }));
            backend.calls.length = 0;
            ws.send(backend.write('003', 'Never listed').inbox);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(backend.count('GetChatV2MessagesWithReactions')).toBe(3);

            ws.send(backend.write('003', 'Listed again').inbox);
            backend.override.clear();
            await vi.advanceTimersByTimeAsync(5000);
            expect(events).toContainEqual({ type: 'message:new', message: expect.objectContaining({ conversationId: open.id, text: 'Listed again' }) });
        });

        it('shows a "thanks" in a colleague\'s chat whose signal was lost (48)', async () => {
            fill(3);
            await start();
            await load();
            backend.write('003', 'thanks', { quiet: true });
            // This agent is not notified of it.
            backend.notices.clear();
            await minutes(2);

            expect(rowOf('003').lastMessage?.text).toBe('thanks');
            expect(arrivals).toEqual([]);
            expect(store().waiting.size).toBe(0);
        });

        it('finds a lost follow on an old chat, and an old chat imported today (64)', async () => {
            fill(25);
            await start();
            await load();
            backend.change('015', { following: true, followVersion: 1 });
            backend.add('imported', 10.5);
            backend.change('imported', {});
            backend.add('older', 5000);
            backend.change('older', {});
            await minutes(2);

            expect(rowOf('015').following).toBe(true);
            expect(ids().indexOf('imported')).toBe(10);
            // Below the loaded part of the list: scrolling brings it.
            expect(ids()).not.toContain('older');
        });

        it('applies a follow that overtakes an older message (65)', async () => {
            fill(3);
            await start();
            await load();

            const { inbox } = backend.write('003', 'Hello');

            ws.send({ kind: 'FOLLOW', conversationId: '003', following: true, followVersion: 7 }, inbox);
            expect(rowOf('003')).toMatchObject({ following: true, lastMessage: { text: 'Hello' } });
        });

        it('clears again within about 10 s when an old unread signal arrives late (66)', async () => {
            fill(1);
            await start();
            ws.send(backend.write('001', 'a').notice);
            backend.notices.clear();
            await minutes(2);
            expect(store().unread.total).toBe(0);

            backend.calls.length = 0;
            ws.send({ kind: 'READ_STATE', conversationId: '001', channel: 'ORDER', unreadCount: 1, unreadVersion: 50 });
            expect(store().unread.total).toBe(1);
            await vi.advanceTimersByTimeAsync(10_000);
            expect(store().unread.total).toBe(0);
            expect(backend.names).toEqual([ALERTS]);
        });
    });

    it('gives the General list its own 20 when the newest chats are all Orders (80)', async () => {
        fill(40);
        for (let index = 1; index <= 25; index += 1) {
            backend.add(`general-${String(index).padStart(2, '0')}`, 1000 + index, { channel: 'GENERAL', orderId: null, orderCode: null });
        }
        await start();
        await load(1, 'order');

        const { conversations } = await transport.listConversationPage({ kind: 'general' });

        expect(conversations).toHaveLength(20);
        expect(conversations.every(row => row.kind === 'general')).toBe(true);
        expect(backend.calls.findLast(call => call.name === LIST)!.input).toMatchObject({ channel: 'GENERAL', limit: 20 });
        // Each list keeps its own bottom, and one doesn't drop the other's rows.
        expect(rows.filter(row => row.kind === 'order')).toHaveLength(20);
    });

    it('shows a customer\'s first message in an Order that staff have open', async () => {
        await start();

        const opened = await transport.openConversation({ orderId: 'o-first' });

        expect(opened.notStarted).toBe(true);
        transport.watch(opened.id);
        backend.add('first', 0, { orderId: 'o-first', revision: 0 });
        ws.send(backend.write('first', 'Hi').inbox);
        await settle();
        expect(rowOf('first')).toMatchObject({ id: opened.id, lastMessage: { text: 'Hi' } });
        expect(ws.active.some(entry => entry.query.includes('chatV2Updates('))).toBe(true);
    });

    it('answers fetchConversationState with this agent\'s unread number', async () => {
        backend.write('001', 'Hi');
        backend.override.set('GetChatV2Conversation', () => ok('chatV2Conversation', backend.view(backend.chats.get('001')!)));
        await start();

        await expect(transport.fetchConversationState('001')).resolves.toMatchObject({ unreadCount: 1, unreadCountCapped: false });
    });

    describe('signedOut event', () => {
        const signedOutEvents = () => events.filter(event => event.type === 'signedOut');
        const modes = [
            { mode: 'pushed', staffAlerts: true, expectedStatus: 'signedOut' as const },
            { mode: 'polled', staffAlerts: false, expectedStatus: 'off' as const },
        ] as const;

        function useFetch(fetchImpl: typeof fetch, uploadBytes?: (url: string, file: File, onProgress: (fraction: number) => void, signal?: AbortSignal) => Promise<{ status: number }>) {
            transport.disconnect();
            events = [];
            transport = new ChatV2Transport({
                audience: 'STAFF',
                graphqlUrl: 'http://api.test/graphql',
                graphqlWsUrl: 'ws://api.test/graphql',
                apiOrigin: 'http://api.test',
                fetch: fetchImpl,
                createWsClient: ws.create,
                ...(uploadBytes ? { uploadBytes } : {}),
                sleep: async () => undefined,
            });
            transport.subscribe(event => events.push(event));
        }

        async function startMode(staffAlerts: boolean) {
            backend.staffAlerts = staffAlerts;
            await start();
            await load();
        }

        it.each(modes)('$mode: stops and emits one signedOut event when a query is refused', async ({ staffAlerts, expectedStatus }) => {
            fill(1);
            await startMode(staffAlerts);
            events.length = 0;
            backend.override.set('GetChatV2Conversation', () => failed('UNAUTHENTICATED'));

            await expect(transport.fetchConversationState('001')).rejects.toMatchObject({ reason: 'signedOut' });
            expect(signedOutEvents()).toHaveLength(1);
            expect(store().status).toBe(expectedStatus);
            expect(events.filter(event => event.type === 'connection').at(-1)).toEqual({ type: 'connection', status: 'failed' });
            expect(ws.active).toHaveLength(0);

            backend.calls.length = 0;
            await minutes(5);
            expect(backend.names).toEqual([]);
        });

        it.each(modes)('$mode: rejects connect with signedOut and emits one event when refused during connect', async ({ staffAlerts, expectedStatus }) => {
            backend.staffAlerts = staffAlerts;
            backend.override.set(staffAlerts ? ALERTS : LIST, () => failed('UNAUTHENTICATED'));

            await expect(connect(ME)).rejects.toMatchObject({ reason: 'signedOut' });
            expect(signedOutEvents()).toHaveLength(1);
            expect(store().status).toBe(expectedStatus);
            expect(ws.active).toHaveLength(0);
        });

        it.each(modes)('$mode: emits one signedOut event when three in-flight requests are all refused', async ({ staffAlerts, expectedStatus }) => {
            fill(1);
            await startMode(staffAlerts);
            events.length = 0;

            const releases = ['GetChatV2Conversation', 'GetChatV2ConversationWithReceipts', 'GetChatV2Messages'].map((name) => {
                backend.override.set(name, () => failed('UNAUTHENTICATED'));

                return backend.hold(name);
            });
            const pending = Promise.allSettled([
                transport.fetchConversationState('001'),
                transport.openConversation({ conversationId: '001' }),
                transport.fetchMessagePage('001'),
            ]);

            await settle();
            releases.forEach(release => release());
            const results = await pending;

            expect(results.every(result => result.status === 'rejected')).toBe(true);
            expect(signedOutEvents()).toHaveLength(1);
            expect(store().status).toBe(expectedStatus);
        });

        it.each(modes)('$mode: emits one signedOut event and does not reconnect on socket close 4401', async ({ staffAlerts, expectedStatus }) => {
            fill(1);
            await startMode(staffAlerts);
            events.length = 0;

            const count = ws.entries.length;

            ws.inbox.sink.error({ code: 4401, reason: 'Unauthorized' });
            await minutes(5);

            expect(signedOutEvents()).toHaveLength(1);
            expect(store().status).toBe(expectedStatus);
            expect(ws.active).toHaveLength(0);
            expect(ws.entries).toHaveLength(count);
        });

        it('polled: emits one signedOut event and does not reconnect on subscription UNAUTHENTICATED error', async () => {
            fill(1);
            await startMode(false);
            events.length = 0;

            const count = ws.entries.length;

            ws.inbox.sink.next({ errors: [{ message: 'Sign in.', extensions: { code: 'UNAUTHENTICATED' } }] as never });
            await minutes(5);

            expect(signedOutEvents()).toHaveLength(1);
            expect(store().status).toBe('off');
            expect(ws.active).toHaveLength(0);
            expect(ws.entries).toHaveLength(count);
        });

        it.each(modes)('$mode: emits one signedOut event when an upload gets HTTP 401', async ({ staffAlerts, expectedStatus }) => {
            fill(1);
            useFetch(backend.fetch, async () => ({ status: 401 }));
            backend.override.set('CreateChatV2ImageIntent', () => ok('createChatV2ImageIntent', {
                id: 'att-1', kind: 'IMAGE', fileName: null, available: true, byteSize: 1, format: 'JPEG', width: 1, height: 1, mime: 'image/jpeg', originalUrl: null, state: 'PENDING',
            }));
            backend.override.set('DiscardChatV2Image', () => ok('discardChatV2Image', { id: 'att-1' }));
            await startMode(staffAlerts);
            events.length = 0;

            await expect(transport.uploadAttachment('ORDER-o-001', new File(['x'], 'a.jpg', { type: 'image/jpeg' }), () => undefined))
                .rejects.toMatchObject({ reason: 'signedOut' });
            await settle();

            expect(signedOutEvents()).toHaveLength(1);
            expect(store().status).toBe(expectedStatus);
            expect(backend.count('DiscardChatV2Image')).toBe(0);
        });

        it.each(modes)('$mode: ignores a refusal arriving after disconnect or a new connect', async ({ staffAlerts }) => {
            fill(1);
            await startMode(staffAlerts);
            events.length = 0;

            backend.override.set('GetChatV2Conversation', () => failed('UNAUTHENTICATED'));
            const releaseDisconnect = backend.hold('GetChatV2Conversation');
            const staleDisconnect = transport.fetchConversationState('001').catch(() => undefined);

            await settle();
            transport.disconnect();
            releaseDisconnect();
            await staleDisconnect;
            expect(signedOutEvents()).toEqual([]);

            backend.override.clear();
            await startMode(staffAlerts);
            events.length = 0;
            backend.override.set('GetChatV2Conversation', () => failed('UNAUTHENTICATED'));
            const releaseReconnect = backend.hold('GetChatV2Conversation');
            const staleReconnect = transport.fetchConversationState('001').catch(() => undefined);

            await settle();
            backend.override.clear();
            await startMode(staffAlerts);
            releaseReconnect();
            await staleReconnect;

            expect(signedOutEvents()).toEqual([]);
            expect(store().status).toBe(staffAlerts ? 'ready' : 'off');
        });

        it.each(modes)('$mode: reconnects after sign-out and emits a second event on a second expiry', async ({ staffAlerts, expectedStatus }) => {
            fill(1);
            await startMode(staffAlerts);
            events.length = 0;

            ws.inbox.sink.error({ code: 4401, reason: 'Unauthorized' });
            expect(signedOutEvents()).toHaveLength(1);

            await startMode(staffAlerts);
            expect(store().status).toBe(staffAlerts ? 'ready' : 'off');

            ws.inbox.sink.error({ code: 4401, reason: 'Unauthorized' });
            expect(signedOutEvents()).toHaveLength(2);
            expect(store().status).toBe(expectedStatus);
        });

        it.each(modes)('$mode: emits no signedOut event for transient errors, FORBIDDEN, HTTP statuses or non-4401 closes', async ({ staffAlerts }) => {
            fill(1);
            await startMode(staffAlerts);
            events.length = 0;

            const failures = [
                () => { throw new TypeError('Failed to fetch'); },
                () => new Promise<never>(() => undefined),
                () => failed('FORBIDDEN'),
                () => new Response('too many', { status: 429 }),
                () => new Response('error', { status: 500 }),
                () => new Response('busy', { status: 503 }),
            ];

            for (const answer of failures) {
                backend.override.set('GetChatV2Conversation', answer);
                const pending = transport.fetchConversationState('001').catch(() => undefined);

                await minutes(2);
                await pending;
            }
            ws.inbox.sink.error({ code: 1013, reason: 'Try again later' });
            await minutes(1);
            ws.inbox.sink.error({ code: 1006, reason: 'Abnormal closure' });
            await settle();

            expect(signedOutEvents()).toEqual([]);
        });

        it.each(modes)('$mode: emits no event and sets alertState signedOut when another agent is signed in', async ({ staffAlerts }) => {
            fill(1);
            if (!staffAlerts) {
                backend.override.set(ALERTS, () => failed('RETRYABLE_DEPENDENCY'));
                backend.override.set(LOOK, () => ok('chatV2Capabilities', { ...FLAGS, staffAlerts: true }));
                const connecting = transport.connect(ME);

                await settle();
                if (ws.inbox?.query.includes('withNotices')) {
                    ws.send({ kind: 'LISTENER_READY' });
                }
                await minutes(1);
                await connecting;
                await settle();
                expect(store().status).toBe('off');
                backend.override.delete(ALERTS);
                backend.viewer = () => 'agent-2';
                events.length = 0;
                await minutes(1);
            }
            else {
                await startMode(true);
                events.length = 0;
                backend.viewer = () => 'agent-2';
                await minutes(3);
            }

            expect(signedOutEvents()).toEqual([]);
            expect(store().status).toBe('signedOut');
        });

        it.each(['disconnect', 'forget', 'connect'] as const)('handles %s called inside signedOut, connection and alert listeners without throwing or notifying the new session', async (action) => {
            for (const where of ['signedOut', 'connection', 'alert'] as const) {
                fill(1);
                ws = new FakeWs();
                useFetch(backend.fetch);
                backend.staffAlerts = true;
                backend.override.clear();
                await start();

                let ran = false;
                const act = () => {
                    if (ran) {
                        return;
                    }
                    ran = true;
                    if (action === 'disconnect') {
                        transport.disconnect();
                    }
                    else if (action === 'forget') {
                        transport.forget();
                    }
                    else {
                        void transport.connect(ME).catch(() => undefined);
                    }
                };

                if (where === 'signedOut') {
                    transport.subscribe((event) => {
                        if (event.type === 'signedOut') {
                            act();
                        }
                    });
                }
                else if (where === 'connection') {
                    transport.subscribe((event) => {
                        if (event.type === 'connection' && event.status === 'failed') {
                            act();
                        }
                    });
                }
                else {
                    transport.staffAlerts!.subscribe(() => {
                        if (store().status === 'signedOut') {
                            act();
                        }
                    });
                }

                events.length = 0;
                expect(() => ws.inbox.sink.error({ code: 4401, reason: 'Unauthorized' })).not.toThrow();
                await settle();

                if (where === 'signedOut') {
                    expect(signedOutEvents()).toHaveLength(1);
                }
                else {
                    expect(signedOutEvents()).toEqual([]);
                }
            }
        });

        it.each(modes)('$mode: rejects send, done and markRead with signedOut and emits one event each', async ({ staffAlerts, expectedStatus }) => {
            for (const write of ['send', 'done', 'read'] as const) {
                fill(1);
                ws = new FakeWs();
                useFetch(backend.fetch);
                backend.override.clear();
                await startMode(staffAlerts);
                await transport.listMessages('ORDER-o-001');
                events.length = 0;

                if (write === 'send') {
                    backend.override.set('SendChatV2Message', () => failed('UNAUTHENTICATED'));
                    await expect(transport.sendMessage({ clientId: 'c1', conversationId: 'ORDER-o-001', kind: 'text', text: 'hi' }))
                        .rejects.toMatchObject({ reason: 'signedOut' });
                }
                else if (write === 'done') {
                    backend.override.set('MarkChatV2Done', () => failed('UNAUTHENTICATED'));
                    await expect(transport.markDone('ORDER-o-001')).rejects.toMatchObject({ reason: 'signedOut' });
                }
                else {
                    backend.override.set('MarkChatV2Read', () => failed('UNAUTHENTICATED'));
                    await expect(transport.markRead('ORDER-o-001', { id: 'm-1', createdAt: iso(START), sequence: 's1001' }))
                        .rejects.toMatchObject({ reason: 'signedOut' });
                }

                expect(signedOutEvents()).toHaveLength(1);
                expect(store().status).toBe(expectedStatus);
            }
        });

        it.each(modes)('$mode: treats attachment 401 from apiOrigin as signedOut', async ({ staffAlerts, expectedStatus }) => {
            fill(1);
            useFetch(async (input, init) => (String(input).endsWith('/graphql') ? backend.fetch(input, init) : new Response('no', { status: 401 })));
            await startMode(staffAlerts);
            events.length = 0;

            await expect(transport.loadAttachment('http://api.test/rest/a.jpg')).rejects.toMatchObject({ reason: 'signedOut' });
            expect(signedOutEvents()).toHaveLength(1);
            expect(store().status).toBe(expectedStatus);
        });

        it.each(modes)('$mode: does not treat attachment 401 from another host as signedOut', async ({ staffAlerts }) => {
            fill(1);
            useFetch(async (input, init) => (String(input).endsWith('/graphql') ? backend.fetch(input, init) : new Response('no', { status: 401 })));
            await startMode(staffAlerts);
            events.length = 0;

            await expect(transport.loadAttachment('http://api.test.evil.com/rest/a.jpg')).rejects.toMatchObject({ reason: 'signedOut' });
            expect(signedOutEvents()).toEqual([]);
            expect(store().status).toBe(staffAlerts ? 'ready' : 'off');
            expect(ws.active.length).toBeGreaterThan(0);
        });
    });
});
