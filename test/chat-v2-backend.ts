/** Test helpers: a fake Chat v2 backend and live-update socket for `ChatV2Transport`. */
import type { GraphQLSchema } from 'graphql';
import type { ClientOptions, Sink } from 'graphql-ws';

import { buildSchema, getOperationAST, getVariableValues, parse, validate } from 'graphql';

export const REMOTE_ID = '11111111-1111-4111-8111-111111111111';
export const API = 'http://api.test';

export interface Call {
    operationName: string;
    query?: string;
    variables: { input?: Record<string, unknown> };
    headers: Record<string, string>;
    credentials?: RequestCredentials;
    /** Not understood: the backend ran nothing. */
    isRejected?: boolean;
}

export type Handler = (call: Call) => unknown;

export function ok(field: string, result: unknown) {
    return { data: { [field]: { success: true, message: 'OK', result } } };
}

export function graphqlError(code: string, message: string) {
    return { errors: [{ message, extensions: { code } }] };
}

export function remoteMessage(id: string, sequence: string, extra: Record<string, unknown> = {}) {
    return {
        id,
        authorId: 'agent-7',
        authorName: 'An',
        kind: 'AGENT',
        sequence,
        sentAt: '2026-11-27T03:00:00.000Z',
        contentFormat: 'PLAIN',
        body: `body ${id}`,
        attachments: [],
        ...extra,
    };
}

export function conversation(extra: Record<string, unknown> = {}) {
    return {
        id: REMOTE_ID,
        channel: 'GENERAL',
        orderId: null,
        latestMessageSequence: '01M6J7ZHW00000000000000002',
        lastMessageAt: '2026-11-27T03:00:00.000Z',
        lastReadSequence: '01M6J7ZHW00000000000000001',
        unreadCount: 1,
        unreadCountCapped: false,
        done: false,
        doneRevision: 0,
        markDoneAvailable: true,
        ...extra,
    };
}

/** What each level added, oldest first. A level knows everything up to its own name. */
export const LEVELS = [
    'before1C',
    '1C',
    '1D',
    'followerNames',
    'inboxOrderSearch',
    'customerId',
    'welcomeLines',
    'welcomeLinesFallback',
    'doneAt',
    'staffAlerts',
    'messageSendKey',
    'staffReaders',
] as const;
type ReleasedLevel = typeof LEVELS[number];
/**
 * `production`: `chatV2Capabilities` has every field up to `doneAt`, but the welcome lines themselves aren't
 * there. `sendKeyOnly`: everything but staff alerts, which are released apart from the send key.
 */
export type Level = ReleasedLevel | 'production' | 'sendKeyOnly';

/** The newest level that this one has everything of. */
const baseOf = (level: Level): ReleasedLevel => (level === 'production' || level === 'sendKeyOnly' ? 'doneAt' : level);
const hasSendKey = (level: Level) => level === 'messageSendKey' || level === 'staffReaders' || level === 'sendKeyOnly';

/** The capability query that came with each level, and the field a backend before it rejects. */
const PROBES: Array<{ level: Exclude<Level, 'production'>; name: string; field: string; type: string }> = [
    { level: '1C', name: 'GetChatV2Capabilities', field: 'chatV2Capabilities', type: 'Query' },
    ...([
        ['1D', 'Full', 'staffStart'],
        ['followerNames', 'Followers', 'followerNames'],
        ['inboxOrderSearch', 'OrderSearch', 'inboxOrderSearch'],
        ['customerId', 'CustomerId', 'customerId'],
        ['welcomeLines', 'WelcomeLines', 'welcomeLines'],
        ['welcomeLinesFallback', 'WelcomeFallback', 'welcomeLinesFallback'],
        ['doneAt', 'DoneAt', 'doneAt'],
        ['sendKeyOnly', 'SendKey', 'messageSendKey'],
        ['staffAlerts', 'StaffAlerts', 'staffAlerts'],
        ['messageSendKey', 'StaffAlertsSendKey', 'staffAlerts'],
        ['staffReaders', 'StaffReaders', 'staffReaders'],
    ] as const).map(([level, suffix, field]) => ({ level, name: `GetChatV2Capabilities${suffix}`, field, type: 'T_ChatV2Capabilities' })),
];

export const REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

/** The answer of a backend at `level` to its own capability query. */
function capabilitiesOf(level: Level, isProduction: boolean) {
    const added = (name: ReleasedLevel, fields: Record<string, unknown>) => (LEVELS.indexOf(name) <= LEVELS.indexOf(baseOf(level)) ? fields : {});

    return {
        reply: true,
        reactions: true,
        reactionEmojis: REACTION_EMOJIS,
        ...added('1D', { staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: true }),
        ...added('followerNames', { followerNames: true }),
        ...added('inboxOrderSearch', { inboxOrderSearch: true }),
        ...added('customerId', { customerId: true }),
        ...added('welcomeLines', { welcomeLines: !isProduction }),
        ...added('welcomeLinesFallback', { welcomeLinesFallback: !isProduction }),
        ...added('doneAt', { doneAt: true }),
        ...added('staffAlerts', { staffAlerts: true }),
        ...(hasSendKey(level) ? { messageSendKey: true } : {}),
        ...added('staffReaders', { staffReaders: true }),
    };
}

/** The part of the backend's schema this package uses, as it was at `level`. */
function schemaOf(level: Level): GraphQLSchema {
    const rank = LEVELS.indexOf(baseOf(level));
    const flag = (name: ReleasedLevel, sdl: string) => (rank >= LEVELS.indexOf(name) ? sdl : '');
    /** The welcome lines: production has only their capability flags. */
    const welcome = (name: ReleasedLevel, sdl: string) => (level === 'production' ? '' : flag(name, sdl));
    const response = (name: string, result: string) => `type ${name} { success: Boolean! message: String result: ${result} }`;
    const attachment = 'id: String! kind: String fileName: String available: Boolean byteSize: Int format: String width: Int height: Int mime: String originalUrl: String';

    return buildSchema(`
enum E_ChatV2Audience { CUSTOMER STAFF }
enum E_ChatV2Channel { GENERAL ORDER }
enum E_ChatV2InboxFilter { ALL FOLLOWING }

input Input_ChatV2Scope { audience: E_ChatV2Audience! channel: E_ChatV2Channel orderId: String conversationId: String }
input Input_ChatV2StaffConversation { audience: E_ChatV2Audience! channel: E_ChatV2Channel! orderId: String customerId: String }
input Input_ChatV2Page { audience: E_ChatV2Audience! cursor: String limit: Int filter: E_ChatV2InboxFilter search: String ${flag('1D', 'channel: E_ChatV2Channel')} }
input Input_ChatV2Messages { audience: E_ChatV2Audience! conversationId: String! cursor: String limit: Int }
input Input_SendChatV2Message {
  audience: E_ChatV2Audience! channel: E_ChatV2Channel orderId: String conversationId: String
  sendKey: String! text: String attachmentIds: [String!] ${flag('1C', 'replyToMessageId: String')}
}
input Input_MarkChatV2Read { audience: E_ChatV2Audience! conversationId: String! sequence: String! }
input Input_MarkChatV2Done { audience: E_ChatV2Audience! conversationId: String! expectedLatestMessageSequence: String! doneKey: String! }
input Input_ChatV2ImageIntent { audience: E_ChatV2Audience! channel: E_ChatV2Channel orderId: String conversationId: String }
input Input_ChatV2ImageId { audience: E_ChatV2Audience! attachmentId: String! }

type T_ChatV2Conversation {
  id: ID! channel: E_ChatV2Channel! orderId: String latestMessageSequence: String! lastMessageAt: String lastReadSequence: String!
  unreadCount: Int! unreadCountCapped: Boolean! done: Boolean! doneRevision: Int! doneThroughSequence: String markDoneAvailable: Boolean!
  ${flag('1D', 'peerLastReadSequence: String! customerName: String orderCode: String')}
  ${flag('followerNames', 'followerNames: [String!] following: Boolean!')}
  ${flag('customerId', 'customerId: String')}
  ${welcome('welcomeLines', 'welcomeLines: [String!]')}
  ${flag('doneAt', 'doneAt: String')}
  ${flag('staffReaders', 'staffReaders: [T_ChatV2StaffReader!]')}
  ${flag('staffAlerts', 'followVersion: Int! agentUnreadCount: Int agentUnreadVersion: Float revision: Int alert: T_ChatV2Alert lastMessage: T_ChatV2LastMessage')}
}
${flag('staffReaders', 'type T_ChatV2StaffReader { agentId: String! name: String! lastReadSequence: String! }')}
type T_ChatV2ConversationPage { items: [T_ChatV2Conversation!]! nextCursor: String }
type T_ChatV2Attachment { ${attachment} }
type T_ChatV2Message {
  id: String! authorId: String! authorName: String kind: String! sequence: String! sentAt: String! contentFormat: String! body: String!
  attachments: [T_ChatV2Attachment!]!
  ${flag('1C', 'replyTo: T_ChatV2ReplyPreview reactions: [T_ChatV2Reaction!]!')}
  ${hasSendKey(level) ? 'sendKey: String' : ''}
}
type T_ChatV2MessagePage { items: [T_ChatV2Message!]! nextCursor: String }
type T_ChatV2Send { kind: String! conversationId: String! messageId: String! sequence: String! sentAt: String! }
type T_ChatV2Read { lastReadSequence: String! }
type T_ChatV2Done { kind: String! changed: Boolean! done: Boolean! doneRevision: Int! }
type T_ChatV2MediaCapabilities { uploadAvailable: Boolean! formats: [String!]! maxAttachments: Int! maxBytes: Int! maxEdge: Int! maxPixels: Int! }
type T_ChatV2ImageIntent { ${attachment} state: String! }
type T_ChatV2Signal {
  kind: String! conversationId: String sequence: String
  ${flag('1C', 'messageId: String')}
  ${welcome('welcomeLinesFallback', 'customerId: String')}
  ${flag('staffAlerts', `revision: Int channel: E_ChatV2Channel orderId: String orderCode: String customerName: String done: Boolean doneAt: String hasOpenWork: Boolean
  alert: T_ChatV2Alert lastMessage: T_ChatV2LastMessage following: Boolean followVersion: Int unreadCount: Int unreadVersion: Float arrival: T_ChatV2Arrival`)}
}
${response('R_Conversation', 'T_ChatV2Conversation')}
${response('R_Conversations', 'T_ChatV2ConversationPage')}
${response('R_Messages', 'T_ChatV2MessagePage')}
${response('R_Send', 'T_ChatV2Send')}
${response('R_Read', 'T_ChatV2Read')}
${response('R_Done', 'T_ChatV2Done')}
${response('R_Media', 'T_ChatV2MediaCapabilities')}
${response('R_Image', 'T_ChatV2ImageIntent')}

type Query {
  chatV2Conversation(input: Input_ChatV2Scope!): R_Conversation!
  chatV2StaffConversation(input: Input_ChatV2StaffConversation!): R_Conversation!
  chatV2Conversations(input: Input_ChatV2Page!): R_Conversations!
  chatV2Messages(input: Input_ChatV2Messages!): R_Messages!
  chatV2MediaCapabilities(input: Input_ChatV2Scope!): R_Media!
}
type Mutation {
  sendChatV2Message(input: Input_SendChatV2Message!): R_Send!
  markChatV2Read(input: Input_MarkChatV2Read!): R_Read!
  markChatV2Done(input: Input_MarkChatV2Done!): R_Done!
  createChatV2ImageIntent(input: Input_ChatV2ImageIntent!): R_Image!
  completeChatV2ImageUpload(input: Input_ChatV2ImageId!): R_Image!
  discardChatV2Image(input: Input_ChatV2ImageId!): R_Image!
}
type Subscription {
  chatV2Updates(input: Input_ChatV2Messages!): T_ChatV2Signal!
  chatV2Inbox(audience: E_ChatV2Audience! ${flag('staffAlerts', 'withNotices: Boolean = false')}): T_ChatV2Signal!
}
${flag('1C', `
type T_ChatV2ReplyPreview { messageId: String! available: Boolean! sequence: String authorName: String kind: String body: String attachmentCount: Int! }
type T_ChatV2Reaction { emoji: String! count: Int! mine: Boolean! names: [String!]! }
type T_ChatV2ReactionResult { messageId: String! reactions: [T_ChatV2Reaction!]! consistencyToken: String }
type T_ChatV2Capabilities {
  reply: Boolean! reactions: Boolean! reactionEmojis: [String!]!
  ${flag('1D', 'staffStart: Boolean! inboxSearch: Boolean! readReceipts: Boolean! customerUnread: Boolean!')}
  ${flag('followerNames', 'followerNames: Boolean!')}
  ${flag('inboxOrderSearch', 'inboxOrderSearch: Boolean!')}
  ${flag('customerId', 'customerId: Boolean!')}
  ${flag('welcomeLines', 'welcomeLines: Boolean!')}
  ${flag('welcomeLinesFallback', 'welcomeLinesFallback: Boolean!')}
  ${flag('doneAt', 'doneAt: Boolean!')}
  ${flag('staffAlerts', 'staffAlerts: Boolean!')}
  ${hasSendKey(level) ? 'messageSendKey: Boolean!' : ''}
  ${flag('staffReaders', 'staffReaders: Boolean!')}
}
input Input_ChatV2Capabilities { audience: E_ChatV2Audience! }
input Input_ChatV2MessagesByIds { audience: E_ChatV2Audience! conversationId: String! ids: [String!]! }
input Input_SetChatV2Reaction { audience: E_ChatV2Audience! conversationId: String! messageId: String! emoji: String! active: Boolean! }
${response('R_Capabilities', 'T_ChatV2Capabilities')}
${response('R_MessagesByIds', '[T_ChatV2Message!]')}
${response('R_Reaction', 'T_ChatV2ReactionResult')}
extend type Query {
  chatV2Capabilities(input: Input_ChatV2Capabilities!): R_Capabilities!
  chatV2MessagesByIds(input: Input_ChatV2MessagesByIds!): R_MessagesByIds!
}
extend type Mutation { setChatV2Reaction(input: Input_SetChatV2Reaction!): R_Reaction! }
`)}
${flag('1D', `
input Input_OpenChatV2Conversation { audience: E_ChatV2Audience! channel: E_ChatV2Channel! orderId: String customerId: String }
input Input_ChatV2CustomerUnread { audience: E_ChatV2Audience! }
type T_ChatV2CustomerUnreadItem { conversationId: String! channel: E_ChatV2Channel! orderId: String orderCode: String unreadCount: Int! }
type T_ChatV2CustomerUnread { unreadCount: Int! unreadCountCapped: Boolean! items: [T_ChatV2CustomerUnreadItem!]! }
${response('R_CustomerUnread', 'T_ChatV2CustomerUnread')}
extend type Query { chatV2CustomerUnread(input: Input_ChatV2CustomerUnread!): R_CustomerUnread! }
extend type Mutation { openChatV2Conversation(input: Input_OpenChatV2Conversation!): R_Conversation! }
extend type Subscription { chatV2CustomerInbox(audience: E_ChatV2Audience!): T_ChatV2Signal! }
`)}
${flag('inboxOrderSearch', `
input Input_ChatV2InboxOrderSearch { audience: E_ChatV2Audience! search: String! cursor: String limit: Int filter: E_ChatV2InboxFilter }
type T_ChatV2InboxOrderSearchRow { orderId: String! orderCode: String customerId: String customerName: String conversation: T_ChatV2Conversation }
type T_ChatV2InboxOrderSearchPage { items: [T_ChatV2InboxOrderSearchRow!]! nextCursor: String }
${response('R_InboxOrderSearch', 'T_ChatV2InboxOrderSearchPage')}
extend type Query { chatV2InboxOrderSearch(input: Input_ChatV2InboxOrderSearch!): R_InboxOrderSearch! }
`)}
${welcome('welcomeLines', `
input Input_SetChatV2CustomerLocale { conversationId: String${rank >= LEVELS.indexOf('welcomeLinesFallback') ? '' : '!'} locale: String! }
type T_ChatV2CustomerLocale { changed: Boolean! }
${response('R_CustomerLocale', 'T_ChatV2CustomerLocale')}
extend type Mutation { setChatV2CustomerLocale(input: Input_SetChatV2CustomerLocale!): R_CustomerLocale! }
`)}
${welcome('welcomeLinesFallback', `
input Input_ChatV2StaffWelcomeLines { audience: E_ChatV2Audience! orderId: String! }
type T_ChatV2StaffWelcomeLines { customerId: String lines: [String!]! }
${response('R_StaffWelcomeLines', 'T_ChatV2StaffWelcomeLines')}
extend type Query { chatV2StaffWelcomeLines(input: Input_ChatV2StaffWelcomeLines!): R_StaffWelcomeLines! }
`)}
${flag('staffAlerts', `
input Input_ChatV2StaffAlerts { audience: E_ChatV2Audience! since: String cursor: String }
type T_ChatV2Alert { waitingSince: String! isNewSession: Boolean! }
type T_ChatV2LastMessage { id: String! kind: String! sequence: String! sentAt: String! preview: String hasAttachment: Boolean! }
type T_ChatV2Arrival { sequence: String! audibleSequence: String preview: String }
type T_ChatV2WaitingChat { conversationId: String! channel: E_ChatV2Channel! orderId: String orderCode: String customerName: String waitingSince: String! isNewSession: Boolean! revision: Int! }
type T_ChatV2UnreadChat { conversationId: String! channel: E_ChatV2Channel! orderId: String orderCode: String customerName: String count: Int! version: Float! lastSequence: String! audibleSequence: String }
type T_ChatV2StaffAlerts { waiting: [T_ChatV2WaitingChat!]! unread: [T_ChatV2UnreadChat!]! changed: [T_ChatV2Conversation!]! tooManyChanged: Boolean! nextCursor: String watermark: String! serverTime: String! viewerId: ID! }
${response('R_StaffAlerts', 'T_ChatV2StaffAlerts')}
extend type Query { chatV2StaffAlerts(input: Input_ChatV2StaffAlerts!): R_StaffAlerts! }
`)}`);
}

const schemas = new Map<Level, GraphQLSchema>();

/** Why a backend at `level` doesn't take this operation, as a GraphQL server finds out before running it. */
function findRejection(level: Level, query: string, variables: Record<string, unknown>): { code: string; message: string } | undefined {
    const schema = schemas.get(level) ?? schemaOf(level);

    schemas.set(level, schema);

    const document = parse(query);
    const [problem] = validate(schema, document);

    if (problem) {
        return { code: 'GRAPHQL_VALIDATION_FAILED', message: problem.message };
    }

    const [badVariable] = getVariableValues(schema, getOperationAST(document)?.variableDefinitions ?? [], variables).errors ?? [];

    return badVariable && { code: 'BAD_USER_INPUT', message: badVariable.message };
}

/**
 * Whether a capability handler answers like a backend without that query. One that fails in any
 * other way (busy, silent, a lost connection) belongs to a backend that knows it.
 */
function isRejecting(handler: Handler, operationName: string): boolean {
    try {
        const answer = handler({ operationName, variables: { input: {} }, headers: {} });

        if (answer instanceof Promise) {
            answer.catch(() => undefined);

            return false;
        }

        return (answer as ReturnType<typeof graphqlError>).errors?.[0]?.extensions.code === 'GRAPHQL_VALIDATION_FAILED';
    }
    catch {
        return false;
    }
}

/** The one a new `FakeWs` belongs to: tests make the backend first. */
let newestBackend: FakeBackend | undefined;

/**
 * Answers with its handlers, but first rejects what its level doesn't know, as the real one does.
 * The level is the newest whose capability query is answered, or the one given to `setLevel`.
 */
export class FakeBackend {
    private readonly rejectedProbes = new Set<string>();
    private isProduction = false;
    /** CHAT_V2_STAFF_ALERTS. With it off the backend answers for alerts all the same, but pushes nothing. */
    hasAlertsOn = true;
    /** The staff member the session cookie belongs to. */
    viewerId = 'user-1';
    /** Answers every request for what the backend supports instead, e.g. as busy. The level stays. */
    failLook: Handler | undefined;
    calls: Call[] = [];
    assetReads: Array<{ url: string; init?: RequestInit | undefined }> = [];
    handlers = new Map<string, Handler>();

    constructor() {
        newestBackend = this;
        this.on('GetChatV2Conversation', () => ok('chatV2Conversation', null));
        // Before release 1C, unless a test turns more on.
        this.setLevel('before1C');
        this.on('GetChatV2MediaCapabilities', () => ok('chatV2MediaCapabilities', {
            uploadAvailable: true,
            formats: ['JPEG', 'PNG'],
            maxAttachments: 3,
            maxBytes: 4 * 1024 * 1024,
            maxEdge: 3000,
            maxPixels: 9_000_000,
        }));
        this.on('GetChatV2StaffAlerts', () => this.staffAlerts());
    }

    /** The alert snapshot, with the switch in the same answer. */
    staffAlerts(snapshot: Record<string, unknown> = {}) {
        const now = new Date().toISOString();

        return {
            data: {
                ...ok('chatV2Capabilities', { staffAlerts: this.hasAlertsOn }).data,
                ...ok('chatV2StaffAlerts', { waiting: [], unread: [], changed: [], tooManyChanged: false, nextCursor: null, watermark: now, serverTime: now, viewerId: this.viewerId, ...snapshot }).data,
            },
        };
    }

    on(operationName: string, handler: Handler) {
        this.handlers.set(operationName, handler);
        if (PROBES.some(probe => probe.name === operationName)) {
            this.rejectedProbes[isRejecting(handler, operationName) ? 'add' : 'delete'](operationName);
        }
    }

    /** Becomes a backend of `level`, also while a transport uses it (a deploy or a rollback). */
    setLevel(level: Level) {
        this.isProduction = level === 'production';
        PROBES.forEach((probe) => {
            const isKnown = LEVELS.indexOf(baseOf(probe.level)) <= LEVELS.indexOf(baseOf(level)) && (!hasSendKey(probe.level) || hasSendKey(level));

            this.on(probe.name, () => (isKnown
                ? ok('chatV2Capabilities', { ...capabilitiesOf(probe.level, level === 'production'), ...(['staffAlerts', 'messageSendKey', 'staffReaders'].includes(probe.level) ? { staffAlerts: this.hasAlertsOn } : {}) })
                : graphqlError('GRAPHQL_VALIDATION_FAILED', `Cannot query field "${probe.field}" on type "${probe.type}".`)));
        });
    }

    get level(): Level {
        return this.isProduction ? 'production' : PROBES.findLast(probe => !this.rejectedProbes.has(probe.name))?.level ?? 'before1C';
    }

    /** Why this backend doesn't take an operation, if it doesn't. */
    reject(query: string, variables: Record<string, unknown>) {
        return findRejection(this.level, query, variables);
    }

    /** Requests for what the backend supports, by name. */
    get looks() {
        return this.calls.map(call => call.operationName).filter(name => PROBES.some(probe => probe.name === name));
    }

    /** Every request this backend understood. */
    get answered() {
        return this.calls.filter(call => !call.isRejected);
    }

    count(operationName: string) {
        return this.calls.filter(call => call.operationName === operationName).length;
    }

    last(operationName: string) {
        return this.calls.filter(call => call.operationName === operationName).at(-1)!;
    }

    fetch: typeof fetch = async (input, init) => {
        const url = String(input);

        if (!url.endsWith('/graphql')) {
            this.assetReads.push({ url, init });

            return new Response('image-bytes', { status: 200 });
        }

        const body = JSON.parse(String(init?.body)) as { operationName: string; query?: string; variables: Call['variables'] };
        const call: Call = {
            operationName: body.operationName,
            ...(body.query ? { query: body.query } : {}),
            variables: body.variables,
            headers: init?.headers as Record<string, string>,
            ...(init?.credentials ? { credentials: init.credentials } : {}),
        };

        this.calls.push(call);

        const failLook = PROBES.some(probe => probe.name === body.operationName) ? this.failLook : undefined;
        const rejection = failLook ? undefined : this.reject(body.query ?? '', body.variables);

        if (rejection) {
            call.isRejected = true;

            return new Response(JSON.stringify(graphqlError(rejection.code, rejection.message)), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }

        const handler = failLook ?? this.handlers.get(body.operationName);

        if (!handler) {
            throw new Error(`No handler for ${body.operationName}`);
        }

        return new Response(JSON.stringify(await handler(call)), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
}

export class FakeWs {
    options?: ClientOptions;
    subscriptions: Array<{ payload: { query: string; variables?: Record<string, unknown> | null }; sink: Sink; disposed: boolean }> = [];
    disposed = false;
    /** Says at once that the staff inbox with alerts is listening. */
    isAlertsReady = true;

    constructor(private readonly backend = newestBackend) {}

    create = (options: ClientOptions) => {
        this.options = options;

        return {
            subscribe: (payload: { query: string; variables?: Record<string, unknown> | null }, sink: Sink) => {
                const entry = { payload, sink, disposed: false };

                this.subscriptions.push(entry);

                // Over the socket the reason comes without a code.
                const rejection = this.backend?.reject(payload.query, payload.variables ?? {});

                if (rejection) {
                    void Promise.resolve().then(() => {
                        if (!entry.disposed) {
                            sink.error([{ message: rejection.message }]);
                        }
                    });
                }
                // The staff inbox with alerts: `connect` waits for it before it takes the snapshot.
                else if (this.isAlertsReady && payload.query.includes('withNotices')) {
                    void Promise.resolve().then(() => {
                        if (!entry.disposed) {
                            sink.next({ data: { chatV2Inbox: { kind: 'LISTENER_READY' } } });
                        }
                    });
                }

                return () => {
                    entry.disposed = true;
                };
            },
            dispose: async () => {
                this.disposed = true;
            },
        };
    };

    get active() {
        return this.subscriptions.filter(entry => !entry.disposed);
    }

    signal(kind: string, sequence: string | null = null) {
        this.active.at(-1)!.sink.next({ data: { chatV2Updates: { kind, conversationId: REMOTE_ID, sequence } } });
    }
}

export async function flush() {
    for (let index = 0; index < 10; index += 1) {
        await Promise.resolve();
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

export interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

/** A promise the test settles by hand. */
export function deferred<T = void>(): Deferred<T> {
    let resolve: Deferred<T>['resolve'] = () => undefined;
    let reject: Deferred<T>['reject'] = () => undefined;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });

    return { promise, resolve, reject };
}

/**
 * Holds the answer to the next `operationName` call until `release`; later calls are answered at
 * once. The backend works the answer out when the call arrives, or with `late` when it is released.
 */
export function holdNext(backend: FakeBackend, operationName: string, { late = false }: { late?: boolean } = {}) {
    const answer = backend.handlers.get(operationName)!;
    const arrived = deferred();
    const gate = deferred();
    let isHeld = false;

    // Not `on`: holding an answer doesn't change what the backend knows.
    backend.handlers.set(operationName, async (call) => {
        if (isHeld) {
            return answer(call);
        }
        isHeld = true;
        arrived.resolve();

        const early = late ? undefined : await answer(call);

        await gate.promise;

        return late ? answer(call) : early;
    });

    return { arrived: arrived.promise, release: () => gate.resolve() };
}
