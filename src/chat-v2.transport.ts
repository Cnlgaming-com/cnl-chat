import type { Client, ClientOptions } from 'graphql-ws';

import { createClient } from 'graphql-ws';

import type {
    ChatAttachment,
    ChatCapabilities,
    ChatConversation,
    ChatConversationKind,
    ChatConversationPage,
    ChatEvent,
    ChatEventListener,
    ChatFailureReason,
    ChatMessage,
    ChatMessageDraft,
    ChatMessagePage,
    ChatOpenParams,
    ChatReaction,
    ChatReplyPreview,
    ChatSenderRole,
    ChatTransport,
    ChatUser,
    StaffAlertStore,
} from './chat.type.ts';
import type {
    ChatV2Audience,
    ChatV2AuthorKind,
    ChatV2Capabilities,
    ChatV2Conversation,
    ChatV2DoneResultKind,
    ChatV2LastMessage,
    ChatV2Message,
    ChatV2Operation,
    ChatV2PageInput,
    ChatV2Reaction,
    ChatV2ReplyPreview,
    ChatV2ScopeInput,
    ChatV2Signal,
    ChatV2StaffConversationInput,
} from './chat-v2.operations.ts';
import type { StaffAlertSyncHooks } from './chat-staff-alert.sync.ts';
import type { StaffList } from './chat-staff-row.ts';

import { STAFF_ALERT_DOUBT_MS, StaffAlertState, toKind } from './chat-staff-alert.store.ts';
import { LIVE_START_WAIT_MS, StaffAlertSync } from './chat-staff-alert.sync.ts';
import { applyFollowSignal, applyInboxSignal, isWithinList, mergeStaffRow, placeOf, StaffRowBuffer } from './chat-staff-row.ts';
import { upsertConversation } from './chat.reducer.ts';
import { DEFAULT_SUPPORT_TEAM_NAME, isAfter, withMyReaction } from './chat.util.ts';
import { ChatCancelledError, ChatTransportError, getFailureReason, isChatCancelled } from './chat-transport.error.ts';
import {
    COMPLETE_IMAGE_UPLOAD,
    CONVERSATION_UPDATES,
    CONVERSATION_UPDATES_1C,
    CREATE_IMAGE_INTENT,
    DISCARD_IMAGE,
    CUSTOMER_INBOX_UPDATES,
    GET_CAPABILITIES,
    GET_CAPABILITIES_1D,
    GET_CAPABILITIES_CUSTOMER_ID,
    GET_CAPABILITIES_DONE_AT,
    GET_CAPABILITIES_FOLLOWERS,
    GET_CAPABILITIES_STAFF_ALERTS,
    GET_CAPABILITIES_WELCOME_FALLBACK,
    GET_CAPABILITIES_WELCOME_LINES,
    GET_CONVERSATION,
    GET_CONVERSATION_1D,
    GET_CONVERSATIONS,
    GET_CONVERSATIONS_1D,
    GET_CUSTOMER_UNREAD,
    GET_MEDIA_CAPABILITIES,
    GET_MESSAGES,
    GET_MESSAGES_1C,
    GET_MESSAGES_BY_IDS,
    GET_CAPABILITIES_ORDER_SEARCH,
    GET_STAFF_ALERTS,
    GET_STAFF_CONVERSATION,
    GET_STAFF_WELCOME_LINES,
    INBOX_ORDER_SEARCH,
    INBOX_UPDATES,
    INBOX_UPDATES_STAFF_ALERTS,
    INBOX_UPDATES_WITH_CUSTOMER,
    MARK_DONE,
    MARK_READ,
    OPEN_CONVERSATION,
    SEND_MESSAGE,
    SET_CUSTOMER_LOCALE,
    SET_REACTION,
    withCustomerIdConversationField,
    withDoneAtConversationField,
    withWelcomeLinesConversationField,
    withFollowerConversationFields,
    withStaffAlertConversationFields,
} from './chat-v2.operations.ts';

/**
 * Chat v2 (cnlgaming-be `livechat/v2`) behind the `ChatTransport` contract.
 *
 * - `CUSTOMER` (storefront): conversations are `GENERAL-<userId>` / `ORDER-<orderId>`. A backend
 *   conversation only exists after its first message, so each scope tracks its backend id once
 *   known.
 * - `STAFF` (admin): conversations come from the shared inbox (`chatV2Conversations`) and are
 *   opened by backend id. `GENERAL-<conversationId>` / `ORDER-<orderId>`. The inbox listens for
 *   changes the whole time it is connected.
 * - `STAFF` on a backend with `capabilities.staffAlerts`: inbox signals carry the new values with a
 *   version, so rows, unread numbers and alerts change in place and nothing is loaded again. A
 *   snapshot every two minutes finds what a lost signal missed (`chat-staff-alert.sync.ts`).
 * - Live updates are refetch hints, never content. `chatV2Updates` is open only for conversations
 *   on screen (`watch`), and bursts collapse into one refetch with one follow-up.
 * - Requests use their own fetch and graphql-ws client, so the host app's GraphQL client (global
 *   error toasts, a socket that gives up) doesn't apply: the backend asks for silent typed errors
 *   and jittered reconnects that never give up.
 *
 * Integration guide: cnlgaming-be docs/specs/chat-v2/fe-integration-guide.md.
 */
const PEER_ID = 'chat-v2-peer';
/** A teammate's message whose author the server could not name (an account removed since). */
const TEAMMATE_NAME = 'Agent';
const EPOCH = new Date(0).toISOString();
const MAX_PAGE = 50;
const LIVE_PAGE = 30;
/** How long an open chat may lack a message its row has told of, before it is fetched. */
const THREAD_CHECK_MS = 2000;
const INBOX_PAGE = 50;
/** The same on a backend with `capabilities.staffAlerts`, where the list stays current by itself. */
const STAFF_ALERTS_INBOX_PAGE = 20;
/** The backend closes the socket with this when the page's Origin isn't allowed. */
const ORIGIN_REFUSED = 4403;
/** The backend closes the socket with this when nobody is signed in. */
const UNAUTHORIZED = 4401;
const INBOX_KEY = '__inbox__';
const CUSTOMER_INBOX_KEY = '__customer_inbox__';
/** `localeSaves` key for the customer's last known language (conversation ids are UUIDs). */
const CUSTOMER_LOCALE_KEY = '__customer__';
/** The backend searches from this many characters. */
const SEARCH_MIN = 3;
/** Marks a page cursor from `chatV2InboxOrderSearch`, so "load more" asks the query that made it. */
const ORDER_SEARCH_CURSOR = 'order-search:';
const SEARCH_MAX = 100;
/** Staff inbox rows: newest messages read per changed conversation, for the preview and the customer's name. */
const PREVIEW_PAGE = 5;
const PREVIEW_CONCURRENCY = 4;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** After `QUOTA_EXCEEDED` a language save waits this long before it may be sent again. */
const LOCALE_QUOTA_WAIT_MS = 60_000;
/** Tries for one image's bytes when the server answers 503 (busy): the first plus two retries. */
export const UPLOAD_ATTEMPTS = 3;
/** The shortest wait before the first upload retry. Each later retry waits about twice as long. */
const UPLOAD_RETRY_BASE_MS = 1000;
const MIME_BY_FORMAT: Record<string, string> = { JPEG: 'image/jpeg', PNG: 'image/png', WEBP: 'image/webp' };
/** `chatV2MessagesByIds` takes at most this many ids. */
const BY_IDS_MAX = 50;

/** What changes when a message is updated in place (a reaction), to tell a refetch it changed. */
function updateKey(message: ChatMessage): string {
    return JSON.stringify(message.reactions.map(reaction => [reaction.emoji, reaction.count, reaction.mine, reaction.names]));
}

function toReactions(reactions: ChatV2Reaction[] | undefined): ChatReaction[] {
    return (reactions ?? []).map(reaction => ({
        emoji: reaction.emoji,
        // Chat v2 names reactors but never gives their ids.
        userIds: [],
        count: reaction.count,
        mine: reaction.mine,
        names: reaction.names,
    }));
}

/**
 * Phase 1: text and images. Reply and reactions turn on when `chatV2Capabilities` (release 1C)
 * says so. Everything else stays hidden until the backend adds it.
 */
export const CHAT_V2_CAPABILITIES: ChatCapabilities = {
    reply: false,
    edit: false,
    delete: false,
    reactions: false,
    search: false,
    typing: false,
    presence: false,
    voice: false,
    location: false,
    files: false,
    images: true,
    imageMimeTypes: Object.values(MIME_BY_FORMAT),
    maxAttachmentBytes: 5 * 1024 * 1024,
    maxImageEdge: 4096,
    maxImagePixels: 16_000_000,
    maxAttachmentsPerMessage: 3,
};

interface Scope {
    key: string;
    kind: 'general' | 'order';
    orderId?: string;
    orderCode?: string;
    /** Backend conversation id, once the conversation exists. */
    remoteId?: string;
    remote?: ChatV2Conversation | null;
    lastMessage?: ChatMessage | undefined;
    /** The other side's name from their newest message seen (the customer, for staff). */
    peerName?: string;
    peerNameSequence?: string;
    /** Staff: the caller's `customerName`, shown only until the server names the customer. Replaced on every open. */
    givenPeerName?: string;
    /** Staff: seen among the newest conversations, which is what alerts and badges follow. */
    inInbox?: boolean;
    /** Opened on its own (a link, an Order, a search result) and not closed since, so a restarted list keeps it. */
    isPinned?: boolean;
    /** `latestMessageSequence` the inbox preview was last read at. */
    previewSequence?: string | undefined;
    /** Staff, Order with no chat yet: its welcome lines in the customer's last known language. */
    fallbackWelcome?: { customerId: string | null; lines: string[] } | undefined;
    /** Staff: the chat's own welcome lines, empty when it has none. Unset while there is no chat. */
    chatLines?: string[] | undefined;
    /** `startRead()` of the read that told `chatLines`. An older read never changes them. */
    linesRead?: number;
}

/** One language save, the customer's own or a chat's. */
interface LocaleSave {
    running: boolean;
    /** The newest language shown, sent next if it isn't the one being saved. */
    wanted: string;
    /** What the last save stored. Unset while one runs and after a failure. */
    saved?: string | undefined;
    /** Send `wanted` once more after the running save, even if it is the same language. */
    again?: boolean;
    /** Nothing is sent before this time. */
    notBefore: number;
}

/** `refreshing` name for loading `Scope.fallbackWelcome`. */
function welcomeKey(scope: Scope): string {
    return `welcome:${scope.key}`;
}

/** The user and session some work was started for. */
interface Ticket {
    user: number;
    generation: number;
    /** Another session of the same user counts too. */
    isStrict: boolean;
}

/** Whether a page goes back as far as `message`, so nothing between them is missing. */
function reaches(messages: ChatMessage[], message: ChatMessage | null | undefined): boolean {
    return !!message && messages.some(item => item.id === message.id || !isAfter(item.sequence, message.sequence));
}

type LivePayload = { query: string; variables: Record<string, unknown> };

interface LiveListener {
    stopped: boolean;
    attempt: number;
    /**
     * What the backend supports was checked for this start, so its READY needn't. Used up by that READY:
     * another one means the connection dropped meanwhile, since graphql-ws resubscribes on its own.
     */
    isChecked: boolean;
    /** The document of the current subscription. */
    query?: string;
    timer?: ReturnType<typeof setTimeout> | undefined;
    dispose?: (() => void) | undefined;
    /** The current subscription. Callbacks from an older one are ignored. */
    run?: object | undefined;
}

type FetchedPage = ChatMessagePage & { nextCursor?: string };

/** What one opening of a chat has shown. */
interface ChatView {
    shown: Set<string>;
    /** Its first page has loaded. */
    isLoaded: boolean;
    /** Nothing between the first page and this message is missing. `null`: it was still empty. */
    completeTo?: ChatMessage | null | undefined;
}

export interface UploadResponse {
    status: number;
    /** Seconds, from `Retry-After`. */
    retryAfter?: number;
    code?: string;
}

export type ChatV2WsClient = Pick<Client, 'subscribe' | 'dispose'>;

/** What the transport knows about a conversation, for naming it in the inbox and header. */
export interface ChatV2ConversationInfo {
    conversationId?: string;
    channel: 'GENERAL' | 'ORDER';
    orderId?: string;
    orderCode?: string;
}

/** Staff: a conversation as the backend sees it now, for app rules such as alerts and Mark done. */
export type ChatV2ConversationState = ChatV2Conversation;

/** Staff: one saved message, as plain data. */
export interface ChatV2MessageSummary {
    id: string;
    kind: ChatV2AuthorKind;
    authorName?: string;
    sentAt: string;
    sequence: string;
    text: string;
    imageCount: number;
}

export interface ChatV2MarkDoneResult {
    kind: ChatV2DoneResultKind;
    done: boolean;
    changed: boolean;
}

export interface ChatV2TransportOptions {
    /** `CUSTOMER` for the storefront (default), `STAFF` for the admin app. Each uses its own session cookie. */
    audience?: ChatV2Audience;
    /** `http(s)://<api>/graphql`. */
    graphqlUrl: string;
    /** `ws(s)://<api>/graphql`. */
    graphqlWsUrl: string;
    /** Base for the backend-relative image paths, e.g. `http://localhost:8000`. */
    apiOrigin: string;
    /**
     * Shown for the other side when the backend gives no name: support for a customer, the
     * customer for staff. Pass translated text. Defaults to `Support` / `Customer`.
     */
    peerName?: string;
    /**
     * Support team display name (initials for the team avatar, customer-side Order header subtitle,
     * and customer General inbox title). Defaults to `'Cnlgaming Support'`.
     */
    supportTeamName?: string;
    /** Names a conversation. Return `undefined` for the default: the order code, or `peerName`. */
    conversationTitle?: (info: ChatV2ConversationInfo) => string | undefined;
    /**
     * Customers: the storefront content locale (`ru`, `sp` …); change it with `setLocale`. On a backend
     * that advertises `welcomeLines`, each chat records it whenever the customer views it, so staff see
     * that chat's welcome lines in the customer's language, live, as with TalkJS.
     */
    locale?: string;
    fetch?: typeof fetch;
    createWsClient?: (options: ClientOptions) => ChatV2WsClient;
    /**
     * Sends an image's bytes. Should stop when `signal` aborts (the default aborts its request);
     * one that ignores it is no longer waited for, and its image is discarded.
     */
    uploadBytes?: (url: string, file: File, onProgress: (fraction: number) => void, signal?: AbortSignal) => Promise<UploadResponse>;
    /** Waits between retries. Tests replace it. */
    sleep?: (ms: number) => Promise<void>;
}

interface GraphQLErrorShape {
    message?: string;
    extensions?: { code?: unknown };
}

/** Backend error code to the reason the UI explains. Unknown codes are treated as temporary. */
export function toChatV2Error(code: unknown, message = ''): ChatTransportError {
    switch (String(code ?? '')) {
        case 'CHAT_V2_DISABLED':
            return new ChatTransportError('chatUnavailable', message);
        case 'CHAT_MIGRATING':
            return new ChatTransportError('migrating', message);
        case 'UNAUTHENTICATED':
            return new ChatTransportError('signedOut', message);
        case 'FORBIDDEN':
            if (message.includes('after payment')) {
                return new ChatTransportError('orderUnpaid', message);
            }
            return new ChatTransportError(message.includes('Order') ? 'orderUnavailable' : 'chatUnavailable', message);
        case 'QUOTA_EXCEEDED':
        case '429':
            return new ChatTransportError('rateLimited', message);
        case 'UPLOAD_NOT_READY':
            return new ChatTransportError('attachmentExpired', message);
        case 'STALE_STATE':
            return new ChatTransportError('staleState', message);
        case 'INVALID_INPUT':
        case 'CONFLICTING_RETRY':
        case '400':
            return new ChatTransportError('invalidInput', message);
        default:
            return new ChatTransportError('temporary', message);
    }
}

/** Send keys allow 1-128 ASCII letters, digits, `_` and `-`. Kept per message, so a retry replays. */
export function toSendKey(clientId: string): string {
    return clientId.replace(/[^\w-]/g, '_').slice(0, 128) || 'send';
}

function uploadWithXhr(url: string, file: File, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<UploadResponse> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new ChatCancelledError());

            return;
        }

        const xhr = new XMLHttpRequest();
        const onAbort = () => xhr.abort();
        const settle = () => signal?.removeEventListener('abort', onAbort);

        xhr.open('PUT', url);
        xhr.withCredentials = true;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('x-chat-v2-request', '1');
        xhr.upload.onprogress = (event) => {
            if (event.lengthComputable && !signal?.aborted) {
                onProgress(event.loaded / event.total);
            }
        };
        xhr.onload = () => {
            settle();

            const retryAfter = Number(xhr.getResponseHeader('Retry-After'));
            let code: string | undefined;

            try {
                code = (JSON.parse(xhr.responseText || '{}') as { code?: string }).code;
            }
            catch {
                code = undefined;
            }
            resolve({ status: xhr.status, ...(retryAfter > 0 ? { retryAfter } : {}), ...(code ? { code } : {}) });
        };
        xhr.onerror = () => {
            settle();
            resolve({ status: 0 });
        };
        xhr.onabort = () => {
            settle();
            reject(new ChatCancelledError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        xhr.send(file);
    });
}

/**
 * Settles like `promise`, or rejects with `ChatCancelledError` as soon as `signal` aborts. The work
 * itself isn't stopped: the caller decides what to do with its result.
 */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        promise.catch(() => undefined);

        return Promise.reject(new ChatCancelledError());
    }

    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new ChatCancelledError());

        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

/**
 * How long to wait before upload retry `attempt` (1 = the first retry) after a 503. `Retry-After`
 * is the least wait; the backoff, with jitter, makes each gap longer than the last.
 */
export function uploadRetryWait(attempt: number, retryAfterSeconds?: number, random: () => number = Math.random): number {
    const backoff = Math.min(RETRY_MAX_MS, UPLOAD_RETRY_BASE_MS * 2 ** (attempt - 1));
    // Equal jitter: between half and all of the backoff, so gaps still grow attempt by attempt.
    const jittered = backoff / 2 + random() * (backoff / 2);

    return Math.min(RETRY_MAX_MS, Math.max(jittered, (retryAfterSeconds ?? 0) * 1000));
}

function uploadStatusError(response: UploadResponse): ChatTransportError {
    if (response.code) {
        return toChatV2Error(response.code);
    }

    const byStatus: Record<number, ChatFailureReason> = {
        400: 'invalidInput',
        401: 'signedOut',
        403: 'orderUnavailable',
        404: 'chatUnavailable',
        409: 'attachmentExpired',
        413: 'invalidInput',
        415: 'invalidInput',
        429: 'rateLimited',
    };

    return new ChatTransportError(byStatus[response.status] ?? 'temporary');
}

function isCloseCode(value: unknown, code: number): boolean {
    return typeof value === 'object' && value !== null && 'code' in value && (value as { code: unknown }).code === code;
}

/** `Retry-After` in seconds: a number, or a date. */
function parseRetryAfter(header: string | null | undefined): number | undefined {
    if (!header) {
        return undefined;
    }

    const seconds = Number.isNaN(Number(header)) ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : Number(header);

    return seconds > 0 ? seconds : undefined;
}

/** Tries for one read: the first plus two retries. */
const READ_ATTEMPTS = 3;

/** A failure that usually passes on its own (busy dependency, lost request). Shown as `temporary`. */
class PassingFailure extends ChatTransportError {
    constructor(message: string) {
        super('temporary', message);
    }
}

/**
 * The backend rejected the query itself (a field it doesn't know), as after a rollback to an older
 * backend. Callers still see a temporary failure; `request` re-checks capabilities and retries once.
 */
class SchemaMismatch extends ChatTransportError {
    constructor(message: string) {
        super('temporary', message);
    }
}

/** The capability probes: a mismatch on one of them is how the fallback learns, never a re-check. */
function isCapabilityProbe(operation: { name: string }): boolean {
    return operation.name.startsWith('GetChatV2Capabilities');
}

/**
 * Answers can arrive out of order. Messages only raise `latestMessageSequence`, and Done and reopening
 * only raise `doneRevision`, so an answer behind on either is older: it must not undo a Done or a reopening.
 */
function keepNewerDoneState(known: ChatV2Conversation, next: ChatV2Conversation): ChatV2Conversation {
    if (known.id !== next.id || (next.latestMessageSequence >= known.latestMessageSequence && next.doneRevision >= known.doneRevision)) {
        return next;
    }
    const { done, doneAt, doneRevision, doneThroughSequence, lastMessageAt, latestMessageSequence, markDoneAvailable } = known;

    return { ...next, done, doneAt: doneAt ?? null, doneRevision, doneThroughSequence: doneThroughSequence ?? null, lastMessageAt: lastMessageAt ?? null, latestMessageSequence, markDoneAvailable };
}

/**
 * A failed subscription. Over the socket the backend rejects an unknown field with a plain GraphQL
 * error, often without a code; its own errors always have one.
 */
function toLiveError({ extensions, message }: GraphQLErrorShape): ChatTransportError {
    return !extensions?.code || extensions.code === 'GRAPHQL_VALIDATION_FAILED'
        ? new SchemaMismatch(message ?? 'Chat subscription was not understood.')
        : toChatV2Error(extensions.code, message);
}

function isPageHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function isPassingFailure(error: unknown): boolean {
    return error instanceof PassingFailure;
}

function jitteredWait(attempt: number): number {
    return Math.random() * Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt);
}

export class ChatV2Transport implements ChatTransport {
    capabilities: ChatCapabilities = { ...CHAT_V2_CAPABILITIES };
    readonly isStaff: boolean;
    readonly supportTeamName: string;
    readonly staffAlerts?: StaffAlertStore;

    private readonly audience: ChatV2Audience;
    private readonly peer: ChatUser;
    private readonly conversationTitle: ChatV2TransportOptions['conversationTitle'];
    private readonly options: Required<Pick<ChatV2TransportOptions, 'graphqlUrl' | 'graphqlWsUrl' | 'apiOrigin'>>;
    private readonly fetchImpl: typeof fetch;
    private readonly createWsClient: (options: ClientOptions) => ChatV2WsClient;
    private readonly uploadBytes: NonNullable<ChatV2TransportOptions['uploadBytes']>;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly listeners = new Set<ChatEventListener>();
    private readonly scopes = new Map<string, Scope>();
    private readonly cursors = new Map<string, string>();
    private readonly views = new Map<string, ChatView>();
    private readonly watchers = new Map<string, number>();
    private readonly live = new Map<string, LiveListener>();
    private readonly refreshing = new Map<string, { running: boolean; dirty: boolean }>();
    private readonly threadChecks = new Map<string, ReturnType<typeof setTimeout>>();
    private me: ChatUser | null = null;
    private ws: ChatV2WsClient | null = null;
    private mediaLoaded = false;
    /** The backend has release 1C (reply and reactions), so messages are read with those fields. */
    private has1C = false;
    /** The backend has release 1D: receipts and names on conversations, plus the flags below. */
    private has1D = false;
    private capabilityRecheck: Promise<void> | undefined;
    /** The backend advertises `followerNames`, so conversation queries ask for follower fields. */
    private hasFollowerNames = false;
    /** Staff: the backend advertises `customerId`, so conversation queries ask for it. */
    private hasCustomerId = false;
    private hasDoneAt = false;
    /** The backend advertises `welcomeLines`: staff ask for them, customers record their locale. */
    private hasWelcomeLines = false;
    /** The backend advertises `welcomeLinesFallback`: Orders with no chat get lines, customers record their language without one. */
    private hasWelcomeLinesFallback = false;
    /** Staff: the backend pushes alerts, unread numbers and row changes. */
    private hasStaffAlerts = false;
    private readonly alertState: StaffAlertState;
    private readonly alertSync: StaffAlertSync;
    /** `startRead()` of the running snapshot. */
    private snapshotRead = 0;
    /** Staff, with `hasStaffAlerts`: the lists loaded so far. Order, general and both together each have their own. */
    private readonly lists = new Map<ChatConversationKind | 'all', StaffList>();
    private readonly rowBuffer = new StaffRowBuffer();
    /** Too much was missed: the lists are out of date until a first page is loaded again. */
    private needsListRestart = false;
    /** Holds a list's first page until live updates have started, so nothing falls between the two. */
    private inboxStart: { opened: Promise<void>; open: () => void } | undefined;
    private locale: string | undefined;
    /** Customers: language saves by backend conversation id, plus `CUSTOMER_LOCALE_KEY`. */
    private readonly localeSaves = new Map<string, LocaleSave>();
    /** `connect` has completed: chats may go live and languages be saved. */
    private isReady = false;
    /** The backend said the session is over: no language is saved until the next `connect`. */
    private isSignedOut = false;
    /** Counts conversation reads in the order they start. */
    private reads = 0;
    private staffStart = false;
    private customerUnread = false;
    /** Staff: the Order tab searches with `chatV2InboxOrderSearch`, which finds Orders without a chat too. */
    private orderSearch = false;
    /** The latest copy of each message handed to the UI, by id: reactions start from it. */
    private readonly messages = new Map<string, ChatMessage>();
    /** Bumped on every connect and disconnect, so late results from an old session are dropped. */
    private generation = 0;
    /** Bumped when another user takes over or the user is forgotten: nothing asked before may be kept or handed out. */
    private userCount = 0;
    private removeWindowListeners: (() => void) | null = null;

    constructor(options: ChatV2TransportOptions) {
        this.audience = options.audience === 'STAFF' ? 'STAFF' : 'CUSTOMER';
        this.isStaff = this.audience === 'STAFF';
        this.supportTeamName = options.supportTeamName?.trim() || DEFAULT_SUPPORT_TEAM_NAME;
        this.peer = { id: PEER_ID, name: options.peerName ?? (this.isStaff ? 'Customer' : 'Support') };
        this.conversationTitle = options.conversationTitle;
        this.locale = options.locale?.trim() || undefined;
        this.options = {
            graphqlUrl: options.graphqlUrl,
            graphqlWsUrl: options.graphqlWsUrl,
            apiOrigin: options.apiOrigin.replace(/\/+$/, ''),
        };
        this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
        this.createWsClient = options.createWsClient ?? createClient;
        this.uploadBytes = options.uploadBytes ?? uploadWithXhr;
        this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
        this.alertState = new StaffAlertState({
            onUnread: conversationIds => this.emitRows(new Set(conversationIds)),
            onDoubt: () => this.alertSync.recheck(STAFF_ALERT_DOUBT_MS),
        });
        this.alertSync = new StaffAlertSync({
            fetchPage: (input, signal) => this.fetchAlertPage(input, signal),
            getMark: () => this.alertState.getMark(),
            onSnapshot: (snapshot, startedMark) => this.applySnapshot(snapshot, startedMark),
        });
        if (this.isStaff) {
            this.staffAlerts = {
                getSnapshot: () => this.alertState.getSnapshot(),
                subscribe: listener => this.alertState.subscribe(listener),
                onArrival: listener => this.alertState.onArrival(listener),
                refresh: () => this.alertSync.refresh(),
            };
        }
    }

    async connect(user: ChatUser): Promise<void> {
        if (this.me?.id !== user.id) {
            this.resetState();
        }
        this.me = user;
        this.endSession();

        const { generation } = this;

        await this.loadChatCapabilities();
        // Disconnected (or connected again) meanwhile: this session starts nothing more.
        if (generation !== this.generation) {
            return;
        }

        if (this.isStaff && this.isSignedOut) {
            this.signOutStaff();
            throw new ChatTransportError('signedOut');
        }

        // Each is also the availability probe: CHAT_V2_DISABLED rejects here with `chatUnavailable`.
        if (this.hasStaffAlerts) {
            // Listen, then take the snapshot. A list is loaded only when an inbox asks for it.
            this.startAlerts();
            this.listenToInbox();
        }
        else if (this.isStaff) {
            this.alertState.reset('off');
            await this.refreshInbox(generation);
            if (generation !== this.generation) {
                return;
            }
            this.listenToInbox();

            // Upload limits are asked per conversation; any one in the inbox gives the policy.
            const first = [...this.scopes.values()].find(scope => scope.remoteId);

            if (first) {
                await this.loadMediaCapabilities(this.scopeInput(first));
            }
        }
        else {
            const general = this.scopeFor({});

            await this.refreshConversation(general);
            if (generation !== this.generation) {
                return;
            }
            await this.loadMediaCapabilities(this.scopeInput(general));
        }
        if (generation !== this.generation) {
            return;
        }
        this.isReady = true;
        this.saveLocales();
        if (this.customerUnread) {
            void this.refresh(CUSTOMER_INBOX_KEY);
            this.listen(CUSTOMER_INBOX_KEY, () => ({ query: CUSTOMER_INBOX_UPDATES.query, variables: { audience: this.audience } }));
        }
        // The same user is back: chats still on screen don't call `watch` again.
        this.scopes.forEach(scope => this.ensureLive(scope));
        this.renewFallbackWelcome();
        this.listenToWindow();
        this.emit({ type: 'connection', status: 'connected' });
    }

    /** Customers: the storefront switched language. Chats on screen record it at once; others when next shown. */
    setLocale(locale: string | undefined): void {
        const next = locale?.trim() || undefined;

        if (next === this.locale) {
            return;
        }
        this.locale = next;
        this.saveLocales();
    }

    disconnect(): void {
        this.endSession();
        [...this.live.keys()].forEach(key => this.stopLive(key));
        this.ws?.dispose();
        this.ws = null;
        this.removeWindowListeners?.();
        this.removeWindowListeners = null;
    }

    /** The user is gone: ends the session and forgets everything loaded for them. */
    forget(): void {
        this.resetState();
        this.me = null;
    }

    /** Work of the session so far stops at its next step, and none of its state holds up the next session. */
    private endSession(): void {
        this.generation += 1;
        this.isReady = false;
        this.isSignedOut = false;
        this.localeSaves.clear();
        this.refreshing.clear();
        this.threadChecks.forEach(timer => clearTimeout(timer));
        this.threadChecks.clear();
        this.capabilityRecheck = undefined;
        this.rowBuffer.clear();
        this.stopAlerts('loading');
    }

    subscribe(listener: ChatEventListener): () => void {
        this.listeners.add(listener);

        return () => {
            this.listeners.delete(listener);
        };
    }

    async listConversations(params?: { search?: string }): Promise<ChatConversation[]> {
        const search = params?.search?.trim().slice(0, 254);

        if (search && this.isStaff) {
            const generation = this.generation;
            const read = this.startRead();
            // The same query and bookkeeping as the inbox pages, so results keep the customer's name and order code.
            const endRead = this.beginRead();

            try {
                const page = await this.fetchConversations({ filter: 'ALL', limit: this.inboxPage, search });

                if (generation === this.generation) {
                    this.takeAlertRows(page.items);
                }

                return page.items.map((remote) => {
                    const scope = this.scopeForRemote(remote);

                    return this.toConversation(generation === this.generation ? this.applyRemote(scope, remote, read) : scope);
                });
            }
            finally {
                endRead();
            }
        }

        const conversations = [...this.scopes.values()]
            .filter(scope => !this.isStaff || (scope.remoteId && !this.isNotStarted(scope)))
            .map(scope => this.toConversation(scope));

        // Rows moved in place since they were filed.
        return this.hasStaffAlerts
            ? conversations.reduce<ChatConversation[]>((sorted, conversation) => upsertConversation(sorted, conversation, true), [])
            : conversations;
    }

    async openConversation(params: ChatOpenParams): Promise<ChatConversation> {
        const ticket = this.takeTicket();

        // Release 1D reads an Order's chat by its Order below, and the first message starts a missing one.
        if (this.isStaff && !params.conversationId && (params.orderId || params.customerId) && !(this.staffStart && params.orderId)) {
            const input: ChatV2StaffConversationInput = params.orderId
                ? { audience: this.audience, channel: 'ORDER', orderId: params.orderId }
                : { audience: this.audience, channel: 'GENERAL', customerId: params.customerId! };
            const read = this.startRead();
            const endRead = this.beginRead();
            let scope: Scope;

            try {
                const data = await this.request(GET_STAFF_CONVERSATION, { input });
                const remote = this.unwrapNullable(data.chatV2StaffConversation);

                if (!remote) {
                    throw new ChatTransportError('notStarted', params.orderId
                        ? `No conversation yet for Order ${params.orderId}.`
                        : `No conversation yet for customer ${params.customerId}.`);
                }

                scope = this.scopeForRemote(remote);
                scope.isPinned = true;
                if (params.orderCode) {
                    scope.orderCode = params.orderCode;
                }
                this.setGivenPeerName(scope, params);
                if (remote.customerName?.trim()) {
                    scope.peerName = remote.customerName.trim();
                }
                if (ticket.generation === this.generation) {
                    this.takeAlertRows([remote]);
                    this.applyRemote(scope, remote, read);
                }
            }
            finally {
                endRead();
            }
            if (ticket.generation === this.generation && !this.mediaLoaded && scope.remoteId) {
                await this.loadMediaCapabilities(this.scopeInput(scope));
                this.assertCurrent(ticket);
            }

            return this.toConversation(scope);
        }

        const scope = this.scopeFor(params);

        scope.isPinned = true;
        await this.refreshConversation(scope);
        this.assertCurrent(ticket);
        // Already on screen and only now with an id, or not saved so far. Otherwise `watch` saves it.
        // The window also reopens its chat after a reconnect; in the background that waits for focus.
        if (!isPageHidden()) {
            void this.saveLocale(scope, true);
        }
        // Staff upload limits need a conversation to ask about.
        if (!this.mediaLoaded && scope.remoteId) {
            await this.loadMediaCapabilities(this.scopeInput(scope));
            this.assertCurrent(ticket);
        }

        return this.toConversation(scope);
    }

    async listMessages(conversationId: string, { beforeId, limit = LIVE_PAGE }: { beforeId?: string; limit?: number } = {}): Promise<ChatMessagePage> {
        const scope = this.scopes.get(conversationId);

        if (!scope?.remoteId) {
            // Nothing exists yet, so whatever the other side writes first is new.
            if (scope) {
                const view = this.viewOf(conversationId);

                view.isLoaded = true;
                view.completeTo ??= null;
            }

            return { messages: [], hasMore: false };
        }

        const cursor = beforeId ? this.cursors.get(`${conversationId}|${beforeId}`) : undefined;

        // Cursors are kept only for the oldest message of each fetched page. Not knowing one isn't
        // the end of history, so fail and let the caller try again from another message.
        if (beforeId && !cursor) {
            throw new ChatTransportError('temporary', `No page cursor for message ${beforeId}.`);
        }

        // Taken before the read: a page that lands after the chat was left belongs to that old view.
        const view = this.viewOf(conversationId);
        const { messages, hasMore } = await this.fetchPage(scope, Math.min(Math.max(limit, 1), MAX_PAGE), cursor);

        messages.forEach((message) => {
            view.shown.add(message.id);
            this.remember(message);
        });
        if (!beforeId) {
            // A second first page may leave a hole after the first one: the refetch below closes it.
            if (!view.isLoaded) {
                view.isLoaded = true;
                if (!hasMore || view.completeTo === undefined || reaches(messages, view.completeTo)) {
                    view.completeTo = messages.at(-1) ?? null;
                }
            }
            this.setLastMessage(scope, messages.at(-1));
            // Anything that arrived between this read and the listener's first refetch is caught here.
            if (this.live.has(conversationId)) {
                void this.refresh(conversationId);
            }
        }

        return { messages, hasMore };
    }

    async sendMessage(draft: ChatMessageDraft): Promise<ChatMessage> {
        const scope = this.requireScope(draft.conversationId);
        // Taken before the send: the chat may be left and opened again before it finishes.
        const view = this.viewOf(scope.key);

        if (draft.kind !== 'text' && draft.kind !== 'image') {
            throw new ChatTransportError('invalidInput', `Chat v2 can't send ${draft.kind} messages.`);
        }

        await this.startForStaff(scope);

        // A reply needs an existing conversation; the UI only offers it on a message in one.
        const replyToId = this.has1C && scope.remoteId ? draft.replyToId : undefined;
        const images = draft.attachments ?? (draft.attachment ? [draft.attachment] : []);
        const data = await this.request(SEND_MESSAGE, {
            input: {
                ...this.scopeInput(scope),
                sendKey: toSendKey(draft.clientId),
                text: draft.text,
                attachmentIds: images.flatMap(image => (image.id ? [image.id] : [])),
                ...(replyToId ? { replyToMessageId: replyToId } : {}),
            },
        }, { write: true });
        const result = this.unwrap(data.sendChatV2Message);
        const createdAt = new Date(result.sentAt).toISOString();
        const me = this.requireMe();
        const message: ChatMessage = {
            id: result.messageId,
            clientId: draft.clientId,
            conversationId: scope.key,
            senderId: me.id,
            senderName: me.name,
            senderRole: this.isStaff ? 'staff' : 'customer',
            kind: draft.kind,
            text: draft.text,
            ...(draft.attachments
                ? { attachments: draft.attachments, ...(draft.attachments[0] ? { attachment: draft.attachments[0] } : {}) }
                : draft.attachment ? { attachment: draft.attachment } : {}),
            ...(replyToId ? { replyTo: this.quotePreview(replyToId) } : {}),
            reactions: [],
            createdAt,
            delivery: 'sent',
            sequence: result.sequence,
            ...(result.kind === 'CONTENT_REMOVED' ? { deletedAt: createdAt } : {}),
        };

        this.remember(message);

        scope.lastMessage = message;
        // Not `completeTo`: a message I haven't seen may have been saved just before mine.
        view.shown.add(message.id);
        this.setRemoteId(scope, result.conversationId);
        if (this.viewOf(scope.key) !== view) {
            void this.refresh(scope.key);
        }
        void this.refreshConversation(scope).catch(() => undefined);

        return message;
    }

    async editMessage(): Promise<ChatMessage> {
        throw new ChatTransportError('invalidInput', 'Chat v2 has no message editing.');
    }

    async deleteMessage(): Promise<ChatMessage> {
        throw new ChatTransportError('invalidInput', 'Chat v2 has no message deletion.');
    }

    /**
     * Turns my `emoji` on `messageId` on, or off when I already reacted with it. Set-style, so a
     * busy backend is asked again with the same value. Returns the message with the server's
     * reactions.
     */
    async toggleReaction(conversationId: string, messageId: string, emoji: string): Promise<ChatMessage> {
        const scope = this.requireScope(conversationId);
        const ticket = this.takeTicket();

        if (!this.has1C || !scope.remoteId) {
            throw new ChatTransportError('invalidInput', 'Chat v2 reactions need release 1C.');
        }

        const me = this.requireMe();
        const current = this.messages.get(messageId) ?? (await this.fetchByIds(scope, [messageId]))[0];

        if (!current) {
            throw new ChatTransportError('invalidInput', `Message ${messageId} is not in this conversation.`);
        }

        const active = !current.reactions.some(reaction => reaction.emoji === emoji && reaction.mine);
        // Taken as done at once, so a quick second click undoes it instead of repeating it.
        this.remember(withMyReaction(current, emoji, me.id, me.name, active));

        try {
            const result = this.unwrap((await this.request(SET_REACTION, {
                input: { audience: this.audience, conversationId: scope.remoteId, messageId, emoji, active },
            }, { idempotent: true })).setChatV2Reaction);
            const latest = this.messages.get(messageId) ?? current;
            const message: ChatMessage = { ...latest, reactions: toReactions(result.reactions) };

            this.remember(message);

            return message;
        }
        catch (error) {
            if (ticket.user === this.userCount) {
                this.remember(current);
            }
            throw error;
        }
    }

    async searchMessages(): Promise<ChatMessage[]> {
        throw new ChatTransportError('invalidInput', 'Chat v2 has no message search.');
    }

    setTyping(): void {
        // Chat v2 has no typing indicator.
    }

    async markRead(conversationId: string, upTo: Pick<ChatMessage, 'id' | 'createdAt' | 'sequence'>): Promise<void> {
        const scope = this.scopes.get(conversationId);

        if (!scope?.remoteId || !upTo.sequence) {
            return;
        }

        const generation = this.generation;

        // An open chat reads by itself. What came while the connection was down is announced first.
        await this.alertSync.catchUp();
        if (generation !== this.generation) {
            // Not silently: the chat would take the message for read, also once the same agent is back.
            throw new ChatTransportError('temporary', 'The session ended before the message was marked read.');
        }
        // "Read up to this sequence" is set-style: repeating it is safe, so a busy answer is retried.
        await this.request(MARK_READ, {
            input: { audience: this.audience, conversationId: scope.remoteId, sequence: upTo.sequence },
        }, { idempotent: true });
        await this.refreshConversation(scope);
        if (this.customerUnread) {
            void this.refresh(CUSTOMER_INBOX_KEY);
        }
    }

    /**
     * Intent, bytes (up to `UPLOAD_ATTEMPTS` tries while the server answers 503), then complete.
     *
     * Aborting `signal` rejects with `ChatCancelledError` and, once an intent exists, discards it
     * (best effort). The intent and complete mutations aren't interrupted: their answer is awaited,
     * then dropped. The bytes request and the wait between tries stop at once.
     */
    async uploadAttachment(conversationId: string, file: File, onProgress: (percent: number) => void, signal?: AbortSignal): Promise<ChatAttachment> {
        const scope = this.requireScope(conversationId);
        const ticket = this.takeTicket();

        await this.startForStaff(scope);

        if (signal?.aborted) {
            throw new ChatCancelledError();
        }

        let intent: { id: string };

        try {
            intent = this.unwrap((await this.request(CREATE_IMAGE_INTENT, {
                input: this.scopeInput(scope),
            }, { write: true })).createChatV2ImageIntent);
        }
        catch (error) {
            // Cancelled while the intent was being made: the user no longer cares why it failed.
            throw signal?.aborted ? new ChatCancelledError() : error;
        }

        const report = (percent: number) => {
            if (!signal?.aborted) {
                onProgress(percent);
            }
        };

        try {
            const done = await this.uploadIntent(intent.id, file, report, signal);
            const url = this.resolveApiUrl(done.originalUrl);

            report(100);

            return {
                id: done.id,
                // Empty when the server gave no readable URL: the sender keeps the local preview.
                url: url ?? '',
                name: file.name,
                size: done.byteSize ?? file.size,
                mimeType: done.mime ?? file.type,
                ...(done.width ? { width: done.width } : {}),
                ...(done.height ? { height: done.height } : {}),
                isProtected: true,
            };
        }
        catch (error) {
            // A cancelled or failed intent is never sent, and it holds one of the account's upload slots.
            // Another user can't give it up; the backend's cleanup does.
            if (ticket.user === this.userCount) {
                void this.discardAttachment(conversationId, intent.id);
            }
            throw isChatCancelled(error) ? new ChatCancelledError() : error;
        }
    }

    /**
     * Gives up an image that won't be sent. Best effort: errors are swallowed, never shown. Safe to
     * repeat; an image already sent is refused by the backend and stays as it is.
     */
    async discardAttachment(_conversationId: string, attachmentId: string): Promise<void> {
        try {
            await this.request(DISCARD_IMAGE, {
                input: { audience: this.audience, attachmentId },
            }, { idempotent: true });
        }
        catch {
            // The backend's cleanup removes an abandoned draft on its own.
        }
    }

    private async uploadIntent(attachmentId: string, file: File, onProgress: (percent: number) => void, signal?: AbortSignal) {
        const uploadUrl = `${this.options.apiOrigin}/rest/chat-v2/images/${encodeURIComponent(attachmentId)}?audience=${this.audience}`;
        const throwIfAborted = () => {
            if (signal?.aborted) {
                throw new ChatCancelledError();
            }
        };

        const { generation } = this;
        const ticket = this.takeTicket();

        throwIfAborted();
        onProgress(5);
        for (let attempt = 1; ; attempt += 1) {
            const response = await untilAborted(
                this.uploadBytes(uploadUrl, file, fraction => onProgress(5 + Math.round(fraction * 85)), signal),
                signal,
            );

            throwIfAborted();
            this.assertCurrent(ticket);
            if (response.status === 204) {
                break;
            }
            // 503 means the server is busy: the same intent can be retried after `Retry-After`.
            if (response.status !== 503 || attempt >= UPLOAD_ATTEMPTS) {
                const error = uploadStatusError(response);

                this.noteSignedOut(error, generation);
                throw error;
            }
            await untilAborted(this.sleep(uploadRetryWait(attempt, response.retryAfter)), signal);
            this.assertCurrent(ticket);
        }

        const done = this.unwrap((await this.request(COMPLETE_IMAGE_UPLOAD, {
            input: { audience: this.audience, attachmentId },
        }, { write: true })).completeChatV2ImageUpload);

        // Completed, but the user no longer wants it: the caller discards it.
        throwIfAborted();

        return done;
    }

    async loadAttachment(url: string): Promise<Blob> {
        const { generation } = this;
        const ticket = this.takeTicket();

        this.assertCurrent(ticket);

        const response = await this.fetchImpl(url, { credentials: 'include' });

        this.assertCurrent(ticket);

        if (!response.ok) {
            const error = uploadStatusError({ status: response.status });

            this.noteSignedOut(error, generation);
            throw error;
        }

        const blob = await response.blob();

        this.assertCurrent(ticket);

        return blob;
    }

    watch(conversationId: string): () => void {
        const watching = this.watchers.get(conversationId) ?? 0;

        this.watchers.set(conversationId, watching + 1);

        const scope = this.scopes.get(conversationId);

        if (scope) {
            this.ensureLive(scope);
            // Saved on every view, also in the same language: another tab may have saved its own since.
            if (watching === 0) {
                void this.saveLocale(scope);
            }
            if (!scope.fallbackWelcome && !this.isLoadingFallback(scope)) {
                void this.loadFallbackWelcome(scope);
            }
        }

        let released = false;

        return () => {
            if (released) {
                return;
            }
            released = true;

            const remaining = Math.max(0, (this.watchers.get(conversationId) ?? 1) - 1);

            this.watchers.set(conversationId, remaining);
            if (remaining === 0) {
                this.stopLive(conversationId);
                if (scope) {
                    scope.isPinned = false;
                }
                // Opening it again starts empty, so nothing counts as shown until it loads. Staff keep
                // how far it was complete: a hole left open now still has to be filled before Done.
                const completeTo = this.isStaff ? this.views.get(conversationId)?.completeTo : undefined;

                this.views.set(conversationId, { shown: new Set(), isLoaded: false, completeTo });
            }
        };
    }

    /**
     * Staff: marks the work on screen done for the whole team. A message the open chat hasn't shown
     * yet fails with `staleState` and is loaded, so nothing is marked done unseen. Accepts the UI id
     * or the backend id.
     */
    async markDone(conversationId: string): Promise<ChatV2MarkDoneResult> {
        const scope = this.scopes.get(conversationId) ?? [...this.scopes.values()].find(item => item.remoteId === conversationId);

        if (!this.isStaff || !scope?.remoteId) {
            throw new ChatTransportError('invalidInput', 'Only staff can mark an existing conversation done.');
        }

        const { key, remoteId } = scope;
        const view = this.viewOf(key);
        // As it is at the press: a message that arrives during the read below wasn't on screen either.
        const { isLoaded, completeTo } = view;
        const shown = new Set(view.shown);
        const { messages, hasMore } = await this.fetchPage(scope, LIVE_PAGE);
        const latest = messages.at(-1)?.sequence;

        if (!latest) {
            throw new ChatTransportError('notStarted');
        }
        // Not only the newest message: my own reply can follow one I never saw, on this page or before it.
        if (!isLoaded || (hasMore && !reaches(messages, completeTo)) || messages.some(message => !shown.has(message.id))) {
            void this.refresh(key);
            throw new ChatTransportError('staleState', 'A message is not on screen yet.');
        }

        try {
            // The backend refuses if anything was saved after `latest`.
            const result = this.unwrap((await this.request(MARK_DONE, {
                input: {
                    audience: this.audience,
                    conversationId: remoteId,
                    expectedLatestMessageSequence: latest,
                    doneKey: toSendKey(`done-${remoteId}-${latest}`),
                },
            }, { write: true })).markChatV2Done);

            await this.refreshConversation(scope).catch(() => undefined);

            return { kind: result.kind, done: result.done, changed: result.changed };
        }
        catch (error) {
            if (getFailureReason(error) === 'staleState') {
                void this.refresh(key);
            }
            throw error;
        }
    }

    /** Staff: the conversation as the backend sees it now, or `null` when it doesn't exist. */
    async fetchConversationState(remoteId: string): Promise<ChatV2ConversationState | null> {
        const data = await this.request(GET_CONVERSATION, { input: { audience: this.audience, conversationId: remoteId } });
        const state = this.unwrapNullable(data.chatV2Conversation);

        return state && this.hasStaffAlerts ? { ...state, unreadCount: state.agentUnreadCount ?? 0, unreadCountCapped: false } : state;
    }

    /** Staff: one page of saved messages, oldest first. Pass `nextCursor` back for the page before it. */
    async fetchMessagePage(remoteId: string, { cursor, limit = MAX_PAGE }: { cursor?: string; limit?: number } = {}): Promise<{ messages: ChatV2MessageSummary[]; nextCursor?: string }> {
        const data = await this.request(GET_MESSAGES, {
            input: { audience: this.audience, conversationId: remoteId, limit: Math.min(Math.max(limit, 1), MAX_PAGE), ...(cursor ? { cursor } : {}) },
        });
        const page = this.unwrap(data.chatV2Messages);

        return {
            messages: page.items.map(item => ({
                id: item.id,
                kind: item.kind,
                ...(item.authorName ? { authorName: item.authorName } : {}),
                sentAt: new Date(item.sentAt).toISOString(),
                sequence: item.sequence,
                text: item.body,
                imageCount: item.attachments.length,
            })),
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        };
    }

    /** Staff: one page of every conversation, newest first, or of those matching `search`. */
    async listConversationPage({ search, kind, cursor }: { search?: string; kind?: ChatConversationKind; cursor?: string } = {}): Promise<ChatConversationPage> {
        const term = search?.trim().slice(0, SEARCH_MAX);

        if (!this.capabilities.conversationSearch || (term && term.length < SEARCH_MIN)) {
            throw new ChatTransportError('invalidInput', 'This search is not available.');
        }

        // A cursor belongs to the query that made it, even if the capability changed since.
        if (term && kind === 'order' && (cursor ? cursor.startsWith(ORDER_SEARCH_CURSOR) : this.orderSearch)) {
            return this.searchOrders(term, cursor?.slice(ORDER_SEARCH_CURSOR.length) || undefined);
        }
        if (cursor?.startsWith(ORDER_SEARCH_CURSOR)) {
            throw new ChatTransportError('invalidInput', 'The page cursor is invalid.');
        }

        if (this.hasStaffAlerts) {
            return this.listStaffPage(term, kind, cursor);
        }

        const generation = this.generation;
        const read = this.startRead();
        const page = await this.fetchConversations({
            filter: 'ALL',
            limit: INBOX_PAGE,
            ...(kind ? { channel: kind === 'order' ? 'ORDER' : 'GENERAL' } : {}),
            ...(term ? { search: term } : {}),
            ...(cursor ? { cursor } : {}),
        });

        if (generation !== this.generation) {
            return { conversations: [] };
        }

        const scopes = page.items.map(remote => this.applyRemote(this.scopeForRemote(remote), remote, read));

        void this.loadPreviews(generation);

        return {
            conversations: scopes.map(scope => this.toConversation(scope)),
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        };
    }

    /**
     * The same with `hasStaffAlerts`. A first page starts its list again: rows below it are dropped,
     * except a chat that is open. Later changes keep the loaded rows current, wherever they are.
     */
    private async listStaffPage(term: string | undefined, kind: ChatConversationKind | undefined, cursor: string | undefined): Promise<ChatConversationPage> {
        const { generation } = this;
        const listKey = kind ?? 'all';
        const isFirstPage = !term && !cursor;

        if (isFirstPage) {
            await this.inboxStart?.opened;
        }
        if (generation !== this.generation) {
            return { conversations: [] };
        }

        const list = this.lists.get(listKey);
        const read = this.startRead();
        const endRead = this.beginRead();

        try {
            const page = await this.fetchConversations({
                filter: 'ALL',
                limit: this.inboxPage,
                ...(kind ? { channel: kind === 'order' ? 'ORDER' : 'GENERAL' } : {}),
                ...(term ? { search: term } : {}),
                ...(cursor ? { cursor } : {}),
            });

            // The list started again meanwhile: this page belongs below rows that are gone.
            if (generation !== this.generation || (!term && cursor && this.lists.get(listKey) !== list)) {
                return { conversations: [] };
            }
            this.takeAlertRows(page.items);

            const scopes = page.items.map((remote) => {
                const scope = this.scopeForRemote(remote);

                scope.inInbox ||= !term;

                return this.applyRemote(scope, remote, read);
            });
            const last = page.items.at(-1);

            if (!term) {
                const loaded: StaffList = { bottom: page.nextCursor && last ? placeOf(last) : null };

                this.lists.set(listKey, loaded);
                if (isFirstPage) {
                    // Both share rows with this one, and those below it go.
                    (kind ? ['all'] as const : ['order', 'general'] as const).forEach(other => this.lists.delete(other));
                    this.needsListRestart = false;
                    this.dropRowsBelow(loaded, kind, new Set(scopes));
                }
                this.addBufferedRows();
            }
            if (!this.mediaLoaded && scopes[0]) {
                void this.loadStaffMedia(scopes[0], generation);
            }

            return {
                conversations: scopes.map(scope => this.toConversation(scope)),
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            };
        }
        finally {
            endRead();
        }
    }

    /** Chats that a signal or snapshot told of while no loaded list could take them. */
    private addBufferedRows(): void {
        this.rowBuffer.rows().forEach((row) => {
            const scope = this.findRow(row) ?? (this.isInLists(row) ? this.scopeForRemote(row) : undefined);

            if (scope && (row.revision ?? -1) > (scope.remote?.revision ?? -1)) {
                scope.inInbox ||= this.isInLists(row);
                this.setRemote(scope, scope.remote ? this.rowBuffer.apply(scope.remote) : row);
            }
        });
    }

    private dropRowsBelow(list: StaffList, kind: ChatConversationKind | undefined, shown: ReadonlySet<Scope>): void {
        const dropped = [...this.scopes.values()].filter(scope => scope.remote
            && (!kind || scope.kind === kind)
            && !shown.has(scope)
            && !scope.isPinned
            && !this.watchers.get(scope.key)
            && !isWithinList(list, placeOf(scope.remote)));

        if (dropped.length > 0) {
            dropped.forEach(scope => this.scopes.delete(scope.key));
            this.emit({ type: 'conversation:removed', conversationIds: dropped.map(scope => scope.key) });
        }
    }

    /** Upload limits are asked per conversation; any one in the inbox gives the policy. */
    private async loadStaffMedia(scope: Scope, generation: number): Promise<void> {
        await this.loadMediaCapabilities(this.scopeInput(scope));
        if (generation === this.generation) {
            // The UI reads the capabilities again with the next conversation.
            this.emitRow(scope);
        }
    }

    /**
     * Staff Order tab: every Order matching `term`, chats first, then paid Orders nobody has written in.
     * An Order without a chat is listed under `ORDER-<orderId>` and only made on the first send.
     */
    private async searchOrders(term: string, cursor: string | undefined): Promise<ChatConversationPage> {
        const endRead = this.beginRead();

        try {
            return await this.readOrderSearch(term, cursor);
        }
        finally {
            endRead();
        }
    }

    private async readOrderSearch(term: string, cursor: string | undefined): Promise<ChatConversationPage> {
        const generation = this.generation;
        const read = this.startRead();
        const data = await this.request(INBOX_ORDER_SEARCH, {
            input: { audience: this.audience, search: term, filter: 'ALL', limit: this.inboxPage, ...(cursor ? { cursor } : {}) },
        });
        const page = this.unwrap(data.chatV2InboxOrderSearch);

        if (generation !== this.generation) {
            return { conversations: [] };
        }

        this.takeAlertRows(page.items.flatMap(row => row.conversation ?? []));

        // An Order that got its first message while staff scroll can come back on a later page.
        const found = new Map<string, Scope>();

        page.items.forEach((row) => {
            const customerName = row.customerName?.trim();
            const { conversation } = row;
            let scope: Scope;

            if (conversation) {
                scope = this.scopeForRemote(conversation);
                if (row.orderCode) {
                    scope.orderCode = row.orderCode;
                }
                if (!scope.peerName && customerName) {
                    scope.peerName = customerName;
                }
                this.applyRemote(scope, conversation, read);
            }
            else {
                const key = `ORDER-${row.orderId}`;

                scope = this.scopes.get(key) ?? { key, kind: 'order', orderId: row.orderId };
                this.scopes.set(key, scope);
                if (row.orderCode) {
                    scope.orderCode = row.orderCode;
                }
                if (customerName) {
                    scope.peerName = customerName;
                }
                this.renewForOwner(scope, row.customerId ?? null);
                this.emit({ type: 'conversation', conversation: this.toConversation(scope) });
            }
            if (!found.has(scope.key)) {
                found.set(scope.key, scope);
            }
        });
        // An Order found without a chat may have got its first message meanwhile.
        this.addBufferedRows();

        void this.loadPreviews(generation);

        return {
            conversations: [...found.values()].map(scope => this.toConversation(scope)),
            ...(page.nextCursor ? { nextCursor: `${ORDER_SEARCH_CURSOR}${page.nextCursor}` } : {}),
        };
    }

    private async fetchConversations(input: Omit<ChatV2PageInput, 'audience'>) {
        const data = await this.request(this.has1D ? GET_CONVERSATIONS_1D : GET_CONVERSATIONS, { input: { audience: this.audience, ...input } });

        return this.unwrap(data.chatV2Conversations);
    }

    /** Staff write first: makes the Order's conversation when they send or upload, not when they look. */
    private async startForStaff(scope: Scope): Promise<void> {
        if (!this.isStaff || scope.remoteId || !this.staffStart || !scope.orderId) {
            return;
        }

        const generation = this.generation;
        const read = this.startRead();
        const endRead = this.beginRead();

        try {
            // Get-or-create, so asking a busy backend again is safe.
            const data = await this.request(OPEN_CONVERSATION, {
                input: { audience: this.audience, channel: 'ORDER', orderId: scope.orderId },
            }, { idempotent: true });
            const remote = this.unwrap(data.openChatV2Conversation);

            if (generation !== this.generation) {
                throw new ChatTransportError('temporary', 'The chat session changed.');
            }
            this.takeAlertRows([remote]);
            this.applyRemote(scope, remote, read);
        }
        finally {
            endRead();
        }
    }

    /** Staff: nobody has written in this conversation, or it doesn't exist yet. */
    private isNotStarted(scope: Scope): boolean {
        return this.isStaff && !scope.lastMessage && !(scope.remote ? scope.remote.latestMessageSequence : scope.remoteId);
    }

    /** Call when a conversation read starts, and the result once its answer is applied. */
    private beginRead(): () => void {
        const ends = [this.alertSync.beginRead(), this.rowBuffer.beginRead()];

        return () => ends.forEach(end => end());
    }

    private takeTicket(): Ticket {
        return { user: this.userCount, generation: this.generation, isStrict: this.hasStaffAlerts };
    }

    /** The answer belongs to another user, or with `hasStaffAlerts` to a session that is over. */
    private isLate(ticket: Ticket): boolean {
        return ticket.user !== this.userCount || (ticket.isStrict && ticket.generation !== this.generation);
    }

    private assertCurrent(ticket: Ticket): void {
        // Nothing is asked for a session that is over. `connect` starts the next one.
        if (this.hasStaffAlerts && this.isSignedOut) {
            throw new ChatTransportError('signedOut');
        }
        if (this.isLate(ticket)) {
            throw new ChatTransportError('temporary', 'The chat session changed.');
        }
    }

    /** Call before a request whose answer goes to `applyRemote`, which orders welcome lines by it. */
    private startRead(): number {
        this.reads += 1;

        return this.reads;
    }

    /**
     * Takes the backend's copy of a conversation and tells the UI. The last answer wins, or with
     * `hasStaffAlerts` the newer version of each part, but welcome lines never go back to an older read's.
     */
    private applyRemote(scope: Scope, remote: ChatV2Conversation | null, read: number): Scope {
        if (read >= (scope.linesRead ?? 0)) {
            scope.linesRead = read;
            scope.chatLines = remote ? remote.welcomeLines ?? [] : undefined;
        }

        if (!this.hasStaffAlerts) {
            return this.setRemote(scope, remote);
        }

        // "No chat yet" from a read that a signal about its first message overtook changes nothing.
        const row = remote ? mergeStaffRow(scope.remote, remote) : scope.remote ?? null;

        // Nor does an answer take back what a signal told while it was on its way.
        return this.setRemote(scope, row && this.rowBuffer.apply(row));
    }

    private setRemote(scope: Scope, remote: ChatV2Conversation | null): Scope {
        const previousRead = scope.remote?.peerLastReadSequence;

        // With staff alerts the row is merged by `revision` already.
        scope.remote = this.isStaff && !this.hasStaffAlerts && remote && scope.remote ? keepNewerDoneState(scope.remote, remote) : remote;
        if (this.hasStaffAlerts && remote?.lastMessage && isAfter(remote.lastMessage.sequence, scope.lastMessage?.sequence)) {
            scope.lastMessage = this.toRowMessage(scope, remote.lastMessage);
        }
        // Opened by id, a conversation only says it belongs to an Order once loaded.
        if (remote?.channel === 'ORDER' && remote.orderId && !scope.orderId) {
            scope.kind = 'order';
            scope.orderId = remote.orderId;
        }
        if (remote?.orderCode) {
            scope.orderCode = remote.orderCode;
        }
        if (this.isStaff && remote?.customerName?.trim()) {
            scope.peerName = remote.customerName.trim();
        }
        if (remote?.id) {
            this.setRemoteId(scope, remote.id);
        }
        this.emitRow(scope);
        this.checkThread(scope);
        if (remote?.peerLastReadSequence && isAfter(remote.peerLastReadSequence, previousRead ?? undefined)) {
            this.emit({ type: 'read', conversationId: scope.key, userId: PEER_ID, sequence: remote.peerLastReadSequence });
        }

        return scope;
    }

    private emitRow(scope: Scope): void {
        // A late answer must not bring back a row the restarted list dropped.
        if (!this.hasStaffAlerts || this.isOwnScope(scope)) {
            this.emit({ type: 'conversation', conversation: this.toConversation(scope) });
        }
    }

    private emitRows(remoteIds: ReadonlySet<string>): void {
        this.scopes.forEach((scope) => {
            if (scope.remote && scope.remoteId && remoteIds.has(scope.remoteId)) {
                this.emitRow(scope);
            }
        });
    }

    /** The newest message, for the row. A slow read never replaces a newer one that a signal brought. */
    private setLastMessage(scope: Scope, message: ChatMessage | undefined): void {
        if (message && !(this.hasStaffAlerts && isAfter(scope.lastMessage?.sequence, message.sequence))) {
            scope.lastMessage = message;
        }
    }

    /** What a row shows of its newest message, before the message itself is read. */
    private toRowMessage(scope: Scope, { id, kind, sequence, sentAt, preview, hasAttachment }: ChatV2LastMessage): ChatMessage {
        return {
            id,
            conversationId: scope.key,
            // The preview doesn't say who wrote it, only from which side.
            senderId: kind,
            senderName: kind === 'CUSTOMER' ? this.peerNameOf(scope) ?? this.peer.name : TEAMMATE_NAME,
            senderRole: kind === 'AGENT' ? 'staff' : kind === 'SYSTEM' ? 'system' : 'customer',
            ...(kind === 'AGENT' ? { fromMySide: true } : {}),
            kind: hasAttachment ? 'image' : 'text',
            text: preview ?? '',
            reactions: [],
            createdAt: new Date(sentAt).toISOString(),
            delivery: 'sent',
            sequence,
        };
    }

    private get inboxPage(): number {
        return this.hasStaffAlerts ? STAFF_ALERTS_INBOX_PAGE : INBOX_PAGE;
    }

    private listenToInbox(): void {
        this.listen(INBOX_KEY, () => ({
            query: (this.hasStaffAlerts ? INBOX_UPDATES_STAFF_ALERTS : this.hasWelcomeLinesFallback ? INBOX_UPDATES_WITH_CUSTOMER : INBOX_UPDATES).query,
            variables: { audience: this.audience },
        }));
    }

    private startAlerts(): void {
        let open = () => undefined as void;
        const opened = new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, LIVE_START_WAIT_MS);

            open = () => {
                clearTimeout(timer);
                resolve();
            };
        });

        this.inboxStart = { opened, open };
        this.lists.clear();
        this.alertState.reset('loading');
        this.alertSync.start();
    }

    private stopAlerts(status: 'loading' | 'off' | 'signedOut'): void {
        this.alertSync.stop();
        this.inboxStart?.open();
        this.inboxStart = undefined;
        this.lists.clear();
        this.needsListRestart = false;
        this.alertState.reset(status);
    }

    /** The backend gained or lost `staffAlerts` while the chat is open (a deploy, a rollback or its switch). */
    private changeAlertMode(): void {
        if (this.hasStaffAlerts) {
            this.startAlerts();
        }
        else {
            this.stopAlerts('off');
            void this.refresh(INBOX_KEY);
        }
        // Rows loaded the other way have no versions, or no previews.
        this.restartLists();
    }

    private restartLists(): void {
        this.needsListRestart = this.hasStaffAlerts;
        this.emit({ type: 'conversations:restart' });
    }

    /**
     * The session is over: no request, timer or subscription is left, also in a hidden tab, until the
     * next `connect`. Only for a clear answer; a network error, 429 or 5xx never comes here.
     */
    private signOutStaff(): void {
        this.disconnect();
        this.isSignedOut = true;
        this.alertState.reset('signedOut');
        this.emit({ type: 'connection', status: 'failed' });
    }

    /** Another agent is signed in now: unlike after an expired session, nothing of this one stays, on screen either. */
    private dropUser(): void {
        const conversationIds = [...this.scopes.keys()];

        this.resetState();
        // Still the staff of a backend with alerts, so a session that is over asks for nothing.
        this.hasStaffAlerts = true;
        this.emit({ type: 'conversation:removed', conversationIds });
        this.signOutStaff();
    }

    /** `StaffAlertSync` is the only one that repeats this request. */
    private async fetchAlertPage(input: Parameters<StaffAlertSyncHooks['fetchPage']>[0], signal: AbortSignal) {
        if (!input.cursor) {
            this.snapshotRead = this.startRead();
        }

        const data = await untilAborted(this.request(GET_STAFF_ALERTS, { input: { audience: this.audience, ...input } }, {
            once: true,
            signal,
            isCurrent: () => this.hasStaffAlerts && !signal.aborted,
        }), signal);

        const page = this.unwrap(data.chatV2StaffAlerts);

        // Someone else signed in here: the cookie is theirs by now, and so are these chats.
        if (page.viewerId !== this.me?.id) {
            this.dropUser();
            throw new ChatTransportError('signedOut');
        }

        return page;
    }

    private applySnapshot(snapshot: Parameters<StaffAlertSyncHooks['onSnapshot']>[0], startedMark: number): void {
        const read = this.snapshotRead;

        snapshot.changed.forEach((remote) => {
            this.rowBuffer.keepRow(remote);

            const scope = this.findRow(remote) ?? (this.isInLists(remote) ? this.scopeForRemote(remote) : undefined);

            if (scope) {
                scope.inInbox ||= this.isInLists(remote);
                this.applyRemote(scope, remote, read);
            }
        });
        this.alertState.applySnapshot(snapshot, startedMark);
        // Asked again with every snapshot until a list has loaded.
        if (snapshot.tooManyChanged || this.needsListRestart) {
            this.restartLists();
        }
    }

    private takeAlertRows(rows: ChatV2Conversation[]): void {
        if (this.hasStaffAlerts) {
            this.alertState.applyRows(rows);
        }
    }

    /** The loaded chat a row or signal is about, also an open Order whose chat has only started now. */
    private findRow(row: { id: string; orderId?: string | null | undefined }): Scope | undefined {
        return [...this.scopes.values()].find(scope => scope.remoteId === row.id)
            ?? (row.orderId ? this.scopes.get(`ORDER-${row.orderId}`) : undefined);
    }

    private isInLists(row: ChatV2Conversation): boolean {
        return ([toKind(row.channel), 'all'] as const).some((key) => {
            const list = this.lists.get(key);

            return !!list && isWithinList(list, placeOf(row));
        });
    }

    /** An inbox signal with `hasStaffAlerts`: its values are applied, and nothing is requested. */
    private applyStaffSignal(signal: ChatV2Signal): void {
        const { conversationId } = signal;

        switch (signal.kind) {
            case 'NEW_NOTICE':
            case 'READ_STATE':
                if (!this.alertState.applyNotice(signal)) {
                    this.alertSync.recheck(0);
                }

                return;
            case 'FOLLOW': {
                if (!conversationId || signal.followVersion == null) {
                    break;
                }
                this.rowBuffer.keepSignal(signal);

                const scope = this.findRow({ id: conversationId });
                const row = scope?.remote && applyFollowSignal(scope.remote, signal);

                if (scope && row) {
                    this.setRemote(scope, row);
                }

                return;
            }
            case 'INBOX': {
                if (!conversationId || signal.revision == null) {
                    break;
                }
                this.rowBuffer.keepSignal(signal);

                const known = this.findRow({ id: conversationId, orderId: signal.orderId });
                const row = applyInboxSignal(known?.remote, signal, this.capabilities.reply);
                const scope = known ?? (row && this.isInLists(row) ? this.scopeForRemote(row) : undefined);

                if (row && scope) {
                    scope.inInbox = true;
                    this.setRemote(scope, this.rowBuffer.apply(row));
                }
                this.alertState.applyInbox(signal);

                return;
            }
            default:
                break;
        }
        // From an old worker, or of a kind that carries no values: reload the list.
        void this.refresh(INBOX_KEY);
    }

    /** Reloads the newest rows of every loaded list, without starting it again. */
    private async reloadStaffLists(generation: number): Promise<void> {
        if (this.lists.size === 0) {
            this.alertSync.recheck(0);

            return;
        }
        for (const key of [...this.lists.keys()]) {
            const read = this.startRead();
            const endRead = this.beginRead();

            try {
                const page = await this.fetchConversations({
                    filter: 'ALL',
                    limit: this.inboxPage,
                    ...(key === 'all' ? {} : { channel: key === 'order' ? 'ORDER' : 'GENERAL' }),
                });

                if (generation !== this.generation) {
                    return;
                }
                this.takeAlertRows(page.items);
                page.items.forEach((remote) => {
                    const scope = this.scopeForRemote(remote);

                    scope.inInbox = true;
                    this.applyRemote(scope, remote, read);
                });
                this.addBufferedRows();
            }
            finally {
                endRead();
            }
        }
    }

    /** The conversation exists: on screen it goes live and, the first time its id is known, records the language. */
    private setRemoteId(scope: Scope, remoteId: string): void {
        const isNew = scope.remoteId !== remoteId;

        scope.remoteId = remoteId;
        this.ensureLive(scope);
        // Not a view of its own: a page in the background saves it on focus.
        if (isNew && !isPageHidden()) {
            void this.saveLocale(scope);
        }
    }

    /** Customers: unread messages over all chats, and chats that support has started meanwhile. */
    private async refreshCustomerUnread(generation: number): Promise<void> {
        const result = this.unwrap((await this.request(GET_CUSTOMER_UNREAD, { input: { audience: this.audience } })).chatV2CustomerUnread);

        if (generation !== this.generation) {
            return;
        }
        this.emit({
            type: 'unread',
            unread: {
                total: result.unreadCount,
                isCapped: result.unreadCountCapped,
                conversations: result.items.map(item => ({
                    remoteId: item.conversationId,
                    kind: item.channel === 'ORDER' ? 'order' : 'general',
                    unreadCount: item.unreadCount,
                    ...(item.orderId ? { orderId: item.orderId } : {}),
                    ...(item.orderCode ? { orderCode: item.orderCode } : {}),
                })),
            },
        });

        // A chat opened here before it existed isn't live yet: loading it starts that.
        const started = [...this.scopes.values()].filter(scope => !scope.remoteId && result.items.some(item => (scope.kind === 'order'
            ? item.orderId === scope.orderId
            : item.channel === 'GENERAL')));

        await Promise.all(started.map(scope => this.refreshConversation(scope)));
    }

    private emit(event: ChatEvent): void {
        this.listeners.forEach(listener => listener(event));
    }

    private resetState(): void {
        // The first user has nobody before them.
        if (this.me) {
            this.userCount += 1;
        }
        this.disconnect();
        this.scopes.clear();
        this.cursors.clear();
        this.views.clear();
        this.mediaLoaded = false;
        this.has1C = false;
        this.has1D = false;
        this.hasFollowerNames = false;
        this.hasCustomerId = false;
        this.hasDoneAt = false;
        this.hasWelcomeLines = false;
        this.hasWelcomeLinesFallback = false;
        this.hasStaffAlerts = false;
        this.staffStart = false;
        this.customerUnread = false;
        this.orderSearch = false;
        this.messages.clear();
        this.capabilities = { ...CHAT_V2_CAPABILITIES };
    }

    private requireMe(): ChatUser {
        if (!this.me) {
            throw new ChatTransportError('signedOut');
        }

        return this.me;
    }

    private requireScope(conversationId: string): Scope {
        const scope = this.scopes.get(conversationId);

        if (!scope) {
            throw new ChatTransportError('invalidInput', `Unknown conversation ${conversationId}`);
        }

        return scope;
    }

    /** False for a chat of the previous user, whose late answers start nothing. */
    private isOwnScope(scope: Scope): boolean {
        return this.scopes.get(scope.key) === scope;
    }

    private scopeFor(params: ChatOpenParams): Scope {
        if (params.conversationId) {
            const existing = [...this.scopes.values()].find(scope => scope.remoteId === params.conversationId);

            if (existing) {
                if (params.orderCode) {
                    existing.orderCode = params.orderCode;
                }
                this.setGivenPeerName(existing, params);

                return existing;
            }

            const scope: Scope = { key: `GENERAL-${params.conversationId}`, kind: 'general', remoteId: params.conversationId };

            this.setGivenPeerName(scope, params);
            this.scopes.set(scope.key, scope);

            return scope;
        }
        if (this.isStaff && !params.orderId) {
            throw new ChatTransportError('invalidInput', 'Staff open a conversation by its id or Order.');
        }

        const key = params.orderId ? `ORDER-${params.orderId}` : `GENERAL-${this.requireMe().id}`;
        let scope = this.scopes.get(key);

        if (!scope) {
            scope = params.orderId ? { key, kind: 'order', orderId: params.orderId } : { key, kind: 'general' };
            this.scopes.set(key, scope);
        }
        if (params.orderCode) {
            scope.orderCode = params.orderCode;
        }
        this.setGivenPeerName(scope, params);

        return scope;
    }

    /** Staff: keeps the latest caller-supplied name apart from server names, so a changed or cleared prop takes effect. */
    private setGivenPeerName(scope: Scope, params: ChatOpenParams): void {
        const given = this.isStaff ? params.customerName?.trim() : undefined;

        if (given) {
            scope.givenPeerName = given;
        }
        else {
            delete scope.givenPeerName;
        }
    }

    /** The customer's name for staff: the server's when known, else the caller's. */
    private peerNameOf(scope: Scope): string | undefined {
        return scope.peerName ?? scope.givenPeerName;
    }

    /** Files a staff inbox row under its UI id: the Order for Order chats, the conversation otherwise. */
    private scopeForRemote(remote: ChatV2Conversation): Scope {
        const key = remote.channel === 'ORDER' && remote.orderId ? `ORDER-${remote.orderId}` : `GENERAL-${remote.id}`;
        const existing = [...this.scopes.values()].find(scope => scope.remoteId === remote.id) ?? this.scopes.get(key);

        if (existing) {
            existing.remoteId = remote.id;

            return existing;
        }

        const scope: Scope = remote.channel === 'ORDER' && remote.orderId
            ? { key: `ORDER-${remote.orderId}`, kind: 'order', orderId: remote.orderId, remoteId: remote.id }
            : { key: `GENERAL-${remote.id}`, kind: 'general', remoteId: remote.id };

        this.scopes.set(scope.key, scope);

        return scope;
    }

    private scopeInput(scope: Scope): ChatV2ScopeInput {
        if (scope.remoteId) {
            return { audience: this.audience, conversationId: scope.remoteId };
        }

        return scope.kind === 'order'
            ? { audience: this.audience, channel: 'ORDER', orderId: scope.orderId! }
            : { audience: this.audience, channel: 'GENERAL' };
    }

    /** What the open chat has shown. Starts over when the chat is left (see `watch`). */
    private viewOf(key: string): ChatView {
        let view = this.views.get(key);

        if (!view) {
            view = { shown: new Set(), isLoaded: false };
            this.views.set(key, view);
        }

        return view;
    }

    private titleFor(scope: Scope): string {
        const custom = this.conversationTitle?.({
            channel: scope.kind === 'order' ? 'ORDER' : 'GENERAL',
            ...(scope.remoteId ? { conversationId: scope.remoteId } : {}),
            ...(scope.orderId ? { orderId: scope.orderId } : {}),
            ...(scope.orderCode ? { orderCode: scope.orderCode } : {}),
        });

        if (custom) {
            return custom;
        }

        if (scope.kind === 'order') {
            return scope.orderCode ?? scope.orderId ?? '';
        }

        // Staff see each general chat under its customer's name; customers see the support team name.
        if (!this.isStaff) {
            return this.supportTeamName;
        }

        return this.peerNameOf(scope) ?? this.peer.name;
    }

    private withConversationFields<TResult, TVariables>(operation: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
        const withWelcomeLines = this.isStaff && this.hasWelcomeLines ? withWelcomeLinesConversationField(operation) : operation;
        const withCustomerId = this.hasCustomerId ? withCustomerIdConversationField(withWelcomeLines) : withWelcomeLines;
        const withFollowers = this.hasFollowerNames ? withFollowerConversationFields(withCustomerId) : withCustomerId;

        // Not on the open mutation: it goes to the write origin, which may run an older release than the one that answered.
        // Staff alerts are turned on only once every server has the release, so there it is safe.
        const withDoneAt = this.hasDoneAt && (this.hasStaffAlerts || operation.name !== OPEN_CONVERSATION.name) ? withDoneAtConversationField(withFollowers) : withFollowers;

        return this.hasStaffAlerts ? withStaffAlertConversationFields(withDoneAt) : withDoneAt;
    }

    private toConversation(scope: Scope): ChatConversation {
        const { remote } = scope;
        const welcomeLines = this.isStaff ? scope.chatLines ?? scope.fallbackWelcome?.lines : undefined;

        return {
            id: scope.key,
            kind: scope.kind,
            title: this.titleFor(scope),
            ...(scope.orderCode ? { orderCode: scope.orderCode } : {}),
            participants: [this.requireMe(), this.peerNameOf(scope) ? { ...this.peer, name: this.peerNameOf(scope)! } : this.peer],
            ...(scope.lastMessage ? { lastMessage: scope.lastMessage } : {}),
            unreadCount: (this.hasStaffAlerts ? scope.remoteId && this.alertState.unreadOf(scope.remoteId) : remote?.unreadCount) || 0,
            ...(remote?.unreadCountCapped ? { unreadCountCapped: true } : {}),
            // An unset read mark comes back as an empty string.
            ...(remote?.lastReadSequence ? { myLastReadSequence: remote.lastReadSequence } : {}),
            ...(remote?.peerLastReadSequence ? { peerLastReadSequence: remote.peerLastReadSequence } : {}),
            ...(this.isNotStarted(scope) ? { notStarted: true } : {}),
            ...(this.isStaff && !scope.inInbox ? { isOutsideInbox: true } : {}),
            updatedAt: remote?.lastMessageAt ? new Date(remote.lastMessageAt).toISOString() : EPOCH,
            ...(scope.remoteId ? { remoteId: scope.remoteId } : {}),
            ...(scope.orderId ? { orderId: scope.orderId } : {}),
            ...(remote ? { done: remote.done, markDoneAvailable: remote.markDoneAvailable } : {}),
            // The backend keeps the time after a customer message opens the chat again.
            ...(this.isStaff && remote?.done && remote.doneAt ? { doneAt: new Date(remote.doneAt).toISOString() } : {}),
            ...(remote?.doneThroughSequence ? { doneThroughSequence: remote.doneThroughSequence } : {}),
            ...(Array.isArray(remote?.followerNames) ? { followerNames: remote.followerNames } : {}),
            ...(typeof remote?.following === 'boolean' ? { following: remote.following } : {}),
            ...(this.isStaff && remote?.customerId ? { customerId: remote.customerId } : {}),
            ...(welcomeLines?.length ? { welcomeLines } : {}),
        };
    }

    /** Customers: saves the language for the customer and every chat on screen, or only where the last save didn't succeed. */
    private saveLocales(onlyUnsaved = false): void {
        // A page in the background must not overwrite what the customer saw later in another tab.
        if (onlyUnsaved && isPageHidden()) {
            return;
        }
        void this.saveLocale(undefined, onlyUnsaved);
        this.scopes.forEach(scope => void this.saveLocale(scope, onlyUnsaved));
    }

    /** Whether languages can be saved: for the customer, or for a chat. */
    private canSaveLocale(scope: Scope | undefined): boolean {
        return !this.isStaff && this.isReady && !this.isSignedOut && !!this.locale
            && (scope ? this.hasWelcomeLines && this.isOwnScope(scope) : this.hasWelcomeLinesFallback);
    }

    /**
     * Customers: staff see the welcome lines in the language of the latest view, so the last save must
     * be the last language shown. One save at a time for each chat on screen, and for the customer (no
     * `scope`), whose language staff see on an Order with no chat yet. A switch meanwhile is saved
     * after it, even if the customer has left the chat by then.
     *
     * The backend also takes a chat's language as the customer's own. So when a chat's save ends after
     * the page moved on to another language, the customer's is saved again (`again`).
     */
    private async saveLocale(scope?: Scope, onlyUnsaved = false, again = false): Promise<void> {
        const { generation, locale } = this;
        const key = scope ? scope.remoteId : CUSTOMER_LOCALE_KEY;

        if (!locale || !key || !this.canSaveLocale(scope) || (scope && !this.watchers.get(scope.key))) {
            return;
        }

        const save: LocaleSave = this.localeSaves.get(key) ?? { running: false, wanted: locale, notBefore: 0 };

        this.localeSaves.set(key, save);
        save.wanted = locale;
        save.again ||= again && save.running;
        if (save.running || Date.now() < save.notBefore || (onlyUnsaved && save.saved === locale)) {
            return;
        }
        save.running = true;

        let sent: string;

        do {
            sent = save.wanted;
            save.saved = undefined;
            save.again = false;
            try {
                const data = await this.request(SET_CUSTOMER_LOCALE, {
                    input: { ...(scope ? { conversationId: key } : {}), locale: sent },
                }, {
                    idempotent: true,
                    isCurrent: attempt => generation === this.generation && this.canSaveLocale(scope) && save.wanted === sent && (attempt === 0 || !isPageHidden()),
                });

                this.unwrap(data.setChatV2CustomerLocale);
                save.saved = sent;
            }
            catch (error) {
                // Stays unsaved until the next view, switch, focus or reconnect.
                if (getFailureReason(error) === 'rateLimited') {
                    save.notBefore = Date.now() + LOCALE_QUOTA_WAIT_MS;
                }
            }
        } while (generation === this.generation && (save.again || save.wanted !== sent) && Date.now() >= save.notBefore);
        save.running = false;
        if (scope && generation === this.generation && sent !== this.locale) {
            void this.saveLocale(undefined, false, true);
        }
    }

    /** Staff: an Order with no chat yet shows its welcome lines in the customer's last known language. */
    private async loadFallbackWelcome(scope: Scope): Promise<void> {
        const { orderId } = scope;

        if (!this.isStaff || !this.isReady || !this.hasWelcomeLinesFallback || !orderId || scope.chatLines) {
            return;
        }
        await this.runSingle(welcomeKey(scope), async (generation) => {
            if (scope.chatLines) {
                return;
            }

            const data = await this.request(GET_STAFF_WELCOME_LINES, { input: { audience: this.audience, orderId } });
            const result = this.unwrapNullable(data.chatV2StaffWelcomeLines);

            // The chat may have started meanwhile; it brings its own lines. Or the backend was rolled back.
            if (generation !== this.generation || scope.chatLines || !this.hasWelcomeLinesFallback) {
                return;
            }
            scope.fallbackWelcome = { customerId: result?.customerId ?? null, lines: result?.lines ?? [] };
            this.emit({ type: 'conversation', conversation: this.toConversation(scope) });
        });
    }

    private isLoadingFallback(scope: Scope): boolean {
        return !!this.refreshing.get(welcomeKey(scope))?.running;
    }

    /**
     * Staff: the lines of Orders with no chat may be out of date, for one customer or (after a lost
     * hint) for all. Those on screen reload; the others load again when next shown.
     */
    private renewFallbackWelcome(customerId?: string): void {
        this.scopes.forEach((scope) => {
            const isLoading = this.isLoadingFallback(scope);
            const known = scope.fallbackWelcome;

            // Before the first answer the customer isn't known, so any hint may be about them.
            if (customerId && (known ? known.customerId !== customerId : !isLoading)) {
                return;
            }
            if (isLoading || this.watchers.get(scope.key)) {
                void this.loadFallbackWelcome(scope);
            }
            else {
                scope.fallbackWelcome = undefined;
            }
        });
    }

    /** Staff: an Order can move to another customer; the former owner's lines must not stay. */
    private renewForOwner(scope: Scope, customerId: string | null): void {
        const isLoading = this.isLoadingFallback(scope);

        if (!isLoading && (!scope.fallbackWelcome || scope.fallbackWelcome.customerId === customerId)) {
            return;
        }
        if (scope.fallbackWelcome?.customerId !== customerId) {
            scope.fallbackWelcome = undefined;
        }
        if (isLoading || this.watchers.get(scope.key)) {
            void this.loadFallbackWelcome(scope);
        }
    }

    /** Staff: the backend no longer has these lines, so nothing would keep them up to date. */
    private dropFallbackWelcome(): void {
        this.scopes.forEach((scope) => {
            if (scope.fallbackWelcome) {
                scope.fallbackWelcome = undefined;
                this.emit({ type: 'conversation', conversation: this.toConversation(scope) });
            }
        });
    }

    /** Staff: the customer's language changed; reload the welcome lines of their chats on screen. */
    private refreshCustomerWelcome(customerId: string): void {
        this.scopes.forEach((scope) => {
            if (this.watchers.get(scope.key) && scope.remote?.customerId === customerId) {
                void this.reloadConversation(scope);
            }
        });
        this.renewFallbackWelcome(customerId);
    }

    /** A hint about the conversation only, not its messages. One switch can bring two (its chat and the inbox). */
    private reloadConversation(scope: Scope): Promise<void> {
        return this.runSingle(`conversation:${scope.key}`, () => this.refreshConversation(scope));
    }

    private async refreshConversation(scope: Scope): Promise<void> {
        const generation = this.generation;
        const read = this.startRead();
        const endRead = this.beginRead();

        try {
            const data = await this.request(this.has1D ? GET_CONVERSATION_1D : GET_CONVERSATION, { input: this.scopeInput(scope) });
            const remote = this.unwrapNullable(data.chatV2Conversation);

            if (generation !== this.generation) {
                return;
            }
            this.takeAlertRows(remote ? [remote] : []);
            this.applyRemote(scope, remote, read);
        }
        finally {
            endRead();
        }
        if (!this.isLoadingFallback(scope)) {
            // With no chat and without its lines the window shows the client's own, in the staff language.
            await this.loadFallbackWelcome(scope);
        }
    }

    /** Staff: the newest page of the shared inbox. */
    private async refreshInbox(generation: number): Promise<void> {
        if (this.hasStaffAlerts) {
            return this.reloadStaffLists(generation);
        }

        const read = this.startRead();
        const page = await this.fetchConversations({ filter: 'ALL', limit: INBOX_PAGE });

        if (generation !== this.generation) {
            return;
        }

        page.items.forEach((remote) => {
            const scope = this.scopeForRemote(remote);

            scope.inInbox = true;
            this.applyRemote(scope, remote, read);
        });
        void this.loadPreviews(generation);
    }

    /**
     * Staff inbox rows show the newest message and the customer's name, which the inbox query
     * doesn't return. Reads a short page for each conversation that changed since its last read.
     */
    private async loadPreviews(generation: number): Promise<void> {
        // Rows bring their own newest message.
        if (this.hasStaffAlerts) {
            return;
        }

        const stale = [...this.scopes.values()].filter(scope => scope.remoteId
            && scope.remote?.latestMessageSequence
            && scope.previewSequence !== scope.remote.latestMessageSequence
            && scope.lastMessage?.sequence !== scope.remote.latestMessageSequence);
        let next = 0;

        const work = async () => {
            while (next < stale.length && generation === this.generation) {
                const scope = stale[next]!;
                const target = scope.remote!.latestMessageSequence;

                next += 1;
                scope.previewSequence = target;
                try {
                    const { messages } = await this.fetchPage(scope, PREVIEW_PAGE);
                    const latest = messages.at(-1);

                    if (generation !== this.generation) {
                        return;
                    }
                    if (latest && (!scope.lastMessage || isAfter(latest.sequence, scope.lastMessage.sequence))) {
                        scope.lastMessage = latest;
                    }
                    this.emit({ type: 'conversation', conversation: this.toConversation(scope) });
                }
                catch {
                    // A row without a preview still works; the next change retries it.
                    scope.previewSequence = undefined;
                }
            }
        };

        await Promise.all(Array.from({ length: PREVIEW_CONCURRENCY }, work));
    }

    private async loadMediaCapabilities(input: ChatV2ScopeInput): Promise<void> {
        const { generation } = this;

        try {
            const data = await this.request(GET_MEDIA_CAPABILITIES, { input });
            const result = this.unwrapNullable(data.chatV2MediaCapabilities);

            if (result && generation === this.generation) {
                const mimeTypes = result.formats.map(format => MIME_BY_FORMAT[format]).filter((mime): mime is string => !!mime);

                this.mediaLoaded = true;
                this.capabilities = {
                    ...this.capabilities,
                    images: result.uploadAvailable && mimeTypes.length > 0,
                    imageMimeTypes: mimeTypes,
                    maxAttachmentBytes: result.maxBytes,
                    // 0 or less: the server didn't say; fall back to the Chat v2 limits, not a stale value.
                    maxImageEdge: result.maxEdge > 0 ? result.maxEdge : CHAT_V2_CAPABILITIES.maxImageEdge!,
                    maxImagePixels: result.maxPixels > 0 ? result.maxPixels : CHAT_V2_CAPABILITIES.maxImagePixels!,
                    ...(result.maxAttachments > 0 ? { maxAttachmentsPerMessage: result.maxAttachments } : {}),
                };
            }
        }
        catch {
            // Keep the Phase 1 defaults. The server validates every upload anyway.
        }
    }

    private async fetchPage(scope: Scope, limit: number, cursor?: string): Promise<FetchedPage> {
        const data = await this.request(this.has1C ? GET_MESSAGES_1C : GET_MESSAGES, {
            input: { audience: this.audience, conversationId: scope.remoteId!, limit, ...(cursor ? { cursor } : {}) },
        });
        const page = this.unwrap(data.chatV2Messages);
        const messages = page.items.map(item => this.toMessage(scope, item));
        const oldest = messages[0];

        if (oldest && page.nextCursor) {
            this.cursors.set(`${scope.key}|${oldest.id}`, page.nextCursor);
        }

        return { messages, hasMore: !!page.nextCursor, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
    }

    private toMessage(scope: Scope, item: ChatV2Message): ChatMessage {
        const me = this.requireMe();
        // My side is every customer message for a customer, and every agent message for staff. Staff
        // share each chat like a TalkJS group, so only my own agent messages are mine.
        const isMySide = item.kind === (this.isStaff ? 'AGENT' : 'CUSTOMER');
        const isMine = isMySide && (!this.isStaff || item.authorId === me.id);
        const senderRole: ChatSenderRole = item.kind === 'AGENT' ? 'staff' : item.kind === 'SYSTEM' ? 'system' : 'customer';

        if (!isMySide && item.kind !== 'SYSTEM' && item.authorName && isAfter(item.sequence, scope.peerNameSequence)) {
            scope.peerName = item.authorName;
            scope.peerNameSequence = item.sequence;
        }
        const attachments = item.attachments.flatMap((attachment): ChatAttachment[] => {
            const url = this.resolveApiUrl(attachment.originalUrl);

            if (attachment.kind === 'LEGACY_FILE') {
                const available = attachment.available !== false && !!url;

                return [{
                    id: attachment.id,
                    kind: 'file',
                    url: available ? url : '',
                    name: attachment.fileName || 'File',
                    size: attachment.byteSize ?? 0,
                    mimeType: attachment.mime ?? 'application/octet-stream',
                    available,
                    isProtected: true,
                }];
            }

            return url
                ? [{
                        id: attachment.id,
                        url,
                        name: `image-${attachment.id.slice(0, 8)}.${String(attachment.format).toLowerCase()}`,
                        size: attachment.byteSize ?? 0,
                        mimeType: attachment.mime ?? MIME_BY_FORMAT[String(attachment.format)] ?? 'image/*',
                        ...(attachment.width ? { width: attachment.width } : {}),
                        ...(attachment.height ? { height: attachment.height } : {}),
                        isProtected: true,
                    }]
                : [];
        });
        const hasImages = attachments.some(attachment => attachment.kind !== 'file');
        const hasFiles = attachments.some(attachment => attachment.kind === 'file');
        const kind: ChatMessage['kind'] = hasImages ? 'image' : hasFiles ? 'file' : 'text';

        return {
            id: item.id,
            conversationId: scope.key,
            // Staff accounts split from a customer account share its id, so an id alone doesn't say who
            // wrote it. Anything I didn't write from this side must not carry my id: the UI would take it as mine.
            senderId: isMine ? me.id : item.authorId === me.id ? `${item.kind}:${item.authorId}` : item.authorId,
            senderName: item.authorName ?? (isMine ? me.name : isMySide ? TEAMMATE_NAME : this.peer.name),
            senderRole,
            ...(isMySide && !isMine ? { fromMySide: true } : {}),
            kind,
            text: item.body,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(kind === 'file' && attachments.length === 1 ? { attachment: attachments[0] } : {}),
            ...(item.replyTo ? { replyTo: this.toReplyPreview(item.replyTo) } : {}),
            reactions: toReactions(item.reactions),
            createdAt: new Date(item.sentAt).toISOString(),
            delivery: 'sent',
            sequence: item.sequence,
        };
    }

    private toReplyPreview(reply: ChatV2ReplyPreview): ChatReplyPreview {
        if (!reply.available) {
            return { messageId: reply.messageId, senderName: '', kind: 'text', text: '', available: false, attachmentCount: 0 };
        }

        const isMine = reply.kind === (this.isStaff ? 'AGENT' : 'CUSTOMER');
        const text = reply.body ?? '';

        return {
            messageId: reply.messageId,
            senderName: reply.authorName ?? (isMine ? this.requireMe().name : this.peer.name),
            kind: !text && reply.attachmentCount > 0 ? 'image' : 'text',
            text,
            available: true,
            attachmentCount: reply.attachmentCount,
        };
    }

    /** The quote for a reply I just sent, from the message as the UI has it. */
    private quotePreview(messageId: string): ChatReplyPreview {
        const quoted = this.messages.get(messageId);

        if (!quoted) {
            return { messageId, senderName: '', kind: 'text', text: '', available: true };
        }

        const images = quoted.attachments?.length ?? (quoted.attachment ? 1 : 0);

        return {
            messageId,
            senderName: quoted.senderName,
            kind: quoted.kind,
            text: quoted.text,
            available: !quoted.deletedAt,
            attachmentCount: images,
        };
    }

    private remember(message: ChatMessage): void {
        this.messages.set(message.id, message);
    }

    /** Up to 50 messages of one conversation by id. Ids that aren't in it are left out. */
    private async fetchByIds(scope: Scope, ids: string[]): Promise<ChatMessage[]> {
        if (!scope.remoteId || ids.length === 0) {
            return [];
        }

        const data = await this.request(GET_MESSAGES_BY_IDS, {
            input: { audience: this.audience, conversationId: scope.remoteId, ids: ids.slice(0, BY_IDS_MAX) },
        });

        return this.unwrap(data.chatV2MessagesByIds).map(item => this.toMessage(scope, item));
    }

    /** A message changed in place (`MESSAGE_UPDATED`: its reactions): reload just it, if it's on screen. */
    private async refreshMessage(key: string, messageId: string): Promise<void> {
        const scope = this.scopes.get(key);
        const generation = this.generation;

        if (!scope?.remoteId || !this.viewOf(key).shown.has(messageId)) {
            return;
        }

        try {
            const [message] = await this.fetchByIds(scope, [messageId]);

            if (message && generation === this.generation) {
                this.remember(message);
                this.emit({ type: 'message:updated', message });
            }
        }
        catch {
            // The next refetch (focus, reconnect, another hint) brings it.
        }
    }

    /** One re-check at a time, shared by everyone who needs it (a recovered listener, a rejected query). */
    private recheckCapabilities(): Promise<void> {
        if (this.capabilityRecheck) {
            return this.capabilityRecheck;
        }

        const recheck = this.loadChatCapabilities().finally(() => {
            // A new session may have its own by now.
            if (this.capabilityRecheck === recheck) {
                this.capabilityRecheck = undefined;
            }
        });

        this.capabilityRecheck = recheck;

        return recheck;
    }

    /**
     * What the backend can do. Each release added fields and flags that an older backend rejects, so
     * this asks (staff only) for `staffAlerts`, then `doneAt`, then for `welcomeLinesFallback`, then `welcomeLines`, then `customerId`, then `inboxOrderSearch`, then `followerNames`, then release 1D, then 1C (reply and reactions), then goes without.
     * The answer is taken at once at the end, so nothing sees half of it, and only by the session that asked.
     */
    private async loadChatCapabilities(): Promise<void> {
        const { generation } = this;
        const found = {
            has1C: false,
            has1D: false,
            hasFollowerNames: false,
            hasCustomerId: false,
            hasDoneAt: false,
            hasWelcomeLines: false,
            hasWelcomeLinesFallback: false,
            hasStaffAlerts: false,
            staffStart: false,
            customerUnread: false,
            orderSearch: false,
        };
        let capabilities: Partial<ChatCapabilities> = { reply: false, reactions: false };
        let result: ChatV2Capabilities | null;
        let newest: ChatV2Capabilities | null | undefined;
        const ticket = this.takeTicket();
        /** Set once no other question can help: staff are signed out, or this is about a user before. */
        let end: unknown;
        const ask = async (operation: typeof GET_CAPABILITIES): Promise<ChatV2Capabilities | null> => {
            if (end) {
                throw end;
            }
            try {
                return this.unwrapNullable((await this.request(operation, { input: { audience: this.audience } })).chatV2Capabilities);
            }
            catch (error) {
                if (this.isLate(ticket) || (this.isStaff && getFailureReason(error) === 'signedOut')) {
                    end = error;
                }
                throw error;
            }
        };

        if (this.isStaff) {
            try {
                newest = await ask(GET_CAPABILITIES_STAFF_ALERTS);
                found.hasStaffAlerts = !!newest?.staffAlerts;
            }
            catch (error) {
                // Only the schema says the capability is gone. While the backend can't answer, alerts go on as they are.
                if (this.hasStaffAlerts && !(error instanceof SchemaMismatch)) {
                    return;
                }
            }
        }

        try {
            try {
                try {
                    try {
                        try {
                            try {
                                try {
                                    if (newest === undefined && this.isStaff) {
                                        newest = await ask(GET_CAPABILITIES_DONE_AT).catch(() => undefined);
                                    }
                                    result = newest !== undefined
                                        ? newest
                                        : await ask(GET_CAPABILITIES_WELCOME_FALLBACK);
                                    found.hasDoneAt = !!result?.doneAt;
                                    found.hasWelcomeLinesFallback = !!result?.welcomeLinesFallback;
                                }
                                catch {
                                    result = await ask(GET_CAPABILITIES_WELCOME_LINES);
                                }
                                found.hasWelcomeLines = !!result?.welcomeLines;
                            }
                            catch {
                                result = await ask(GET_CAPABILITIES_CUSTOMER_ID);
                            }
                            found.hasCustomerId = this.isStaff && !!result?.customerId;
                        }
                        catch {
                            result = await ask(GET_CAPABILITIES_ORDER_SEARCH);
                        }
                        found.orderSearch = this.isStaff && !!result?.inboxOrderSearch;
                    }
                    catch {
                        result = await ask(GET_CAPABILITIES_FOLLOWERS);
                    }
                    found.hasFollowerNames = !!result?.followerNames;
                }
                catch {
                    result = await ask(GET_CAPABILITIES_1D);
                }
                found.has1D = true;
                found.staffStart = this.isStaff && !!result?.staffStart;
                found.customerUnread = !this.isStaff && !!result?.customerUnread;
            }
            catch {
                result = await ask(GET_CAPABILITIES);
            }
            found.has1C = true;
            capabilities = {
                reply: !!result?.reply,
                reactions: !!result?.reactions && result.reactionEmojis.length > 0,
                ...(result?.reactionEmojis.length ? { reactionEmojis: result.reactionEmojis } : {}),
                conversationSearch: this.isStaff && !!result?.inboxSearch,
            };
        }
        catch {
            // Before release 1C, or chat can't be reached.
        }
        // Without an answer, what is known stays.
        if (!end && generation === this.generation) {
            const hadStaffAlerts = this.hasStaffAlerts;

            Object.assign(this, found);
            this.capabilities = { ...this.capabilities, ...capabilities, ...(this.isStaff ? { staffAlerts: found.hasStaffAlerts } : {}) };
            if (!this.hasWelcomeLinesFallback) {
                this.dropFallbackWelcome();
            }
            // Before `isReady`, `connect` starts what the backend supports.
            if (this.isReady && hadStaffAlerts !== this.hasStaffAlerts) {
                this.changeAlertMode();
            }
        }
    }

    private resolveApiUrl(path: string | null | undefined): string | undefined {
        if (!path) {
            return undefined;
        }
        if (/^https?:\/\//i.test(path)) {
            return path;
        }

        return path.startsWith('/') && !path.startsWith('//') ? `${this.options.apiOrigin}${path}` : undefined;
    }

    private getWs(): ChatV2WsClient {
        if (this.ws) {
            return this.ws;
        }

        const ws = this.createWsClient({
            url: this.options.graphqlWsUrl,
            connectionParams: { chatV2Audience: this.audience },
            lazy: true,
            retryAttempts: Number.POSITIVE_INFINITY,
            // An old one can close late, when the next is connected already.
            on: { closed: () => this.ws === ws && this.alertSync.lost() },
            // Full jitter, so a backend restart doesn't bring every client back at the same moment.
            retryWait: retries => new Promise(resolve => setTimeout(resolve, jitteredWait(retries))),
            // 4403 is an Origin allowlist problem: retrying can't fix it.
            shouldRetry: event => !isCloseCode(event, ORIGIN_REFUSED),
        });

        this.ws = ws;

        return ws;
    }

    private ensureLive(scope: Scope): void {
        const { remoteId } = scope;

        if (!this.isReady || !remoteId || !this.watchers.get(scope.key) || !this.isOwnScope(scope)) {
            return;
        }
        this.listen(scope.key, () => ({
            query: (this.has1C ? CONVERSATION_UPDATES_1C : CONVERSATION_UPDATES).query,
            variables: { input: { audience: this.audience, conversationId: remoteId } },
        }));
    }

    /**
     * Keeps a hint subscription open for `key` until `stopLive`, reconnecting with backoff. `payload` is
     * asked on every start, since the backend may support another document by then.
     */
    private listen(key: string, payload: () => LivePayload): void {
        if (this.live.has(key)) {
            return;
        }

        const listener: LiveListener = { stopped: false, attempt: 0, isChecked: true };

        this.live.set(key, listener);
        this.startLive(key, payload, listener);
    }

    private startLive(key: string, payload: () => LivePayload, listener: LiveListener): void {
        if (listener.stopped) {
            return;
        }

        const run = {};
        const current = payload();
        const fail = (error: unknown) => this.failLive(key, payload, listener, run, error);

        listener.run = run;
        listener.query = current.query;
        listener.dispose = this.getWs().subscribe<Record<string, ChatV2Signal>>(current, {
            next: ({ data, errors }) => {
                if (listener.run !== run) {
                    return;
                }

                const [firstError] = (errors ?? []) as GraphQLErrorShape[];

                if (firstError) {
                    fail(toLiveError(firstError));

                    return;
                }

                const signal = data ? Object.values(data)[0] : undefined;

                if (signal?.kind === 'LISTENER_READY') {
                    void this.onLiveReady(key, payload, listener, run);

                    return;
                }
                // A reaction changed: reload that message only, without paging or scrolling.
                if (signal?.kind === 'MESSAGE_UPDATED' && signal.messageId) {
                    void this.refreshMessage(key, signal.messageId);

                    return;
                }
                // The customer's last known language changed: only their chats on screen reload, not the inbox.
                if (key === INBOX_KEY && signal?.kind === 'CUSTOMER_LOCALE') {
                    if (signal.customerId) {
                        this.refreshCustomerWelcome(signal.customerId);
                    }

                    return;
                }
                // The other side read, or the customer showed the chat in another language: reload the
                // conversation only. DONE and FOLLOW take the full refresh below.
                if (signal?.kind === 'PEER_READ' || signal?.kind === 'CUSTOMER_LOCALE') {
                    const scope = this.scopes.get(key);

                    if (scope) {
                        void this.reloadConversation(scope);
                    }

                    return;
                }
                if (key === INBOX_KEY && signal && this.hasStaffAlerts) {
                    this.applyStaffSignal(signal);

                    return;
                }
                // Every other hint means "refetch".
                void this.refresh(key);
            },
            error: (error) => {
                const [first] = Array.isArray(error) ? error as GraphQLErrorShape[] : [];

                if (first) {
                    fail(toLiveError(first));
                }
                else if (isCloseCode(error, ORIGIN_REFUSED)) {
                    // graphql-ws already gave up on this socket. Reconnecting can't fix an Origin.
                    fail(new ChatTransportError('chatUnavailable', 'This site is not allowed to open chat.'));
                }
                else if (this.hasStaffAlerts && isCloseCode(error, UNAUTHORIZED)) {
                    fail(new ChatTransportError('signedOut'));
                }
                else {
                    fail(error);
                }
            },
            complete: () => fail(new ChatTransportError('temporary')),
        });
    }

    /** Listening from here on: catch up on what changed before. */
    private async onLiveReady(key: string, payload: () => LivePayload, listener: LiveListener, run: object): Promise<void> {
        const { isChecked } = listener;
        const isBack = !isChecked || listener.attempt > 0;

        listener.attempt = 0;
        listener.isChecked = false;
        this.emit({ type: 'connection', status: 'connected' });
        // Back after a dropped connection: the backend may have changed meanwhile (a deploy or a
        // rollback), so learn what it supports before the catch-up refetch.
        if (!isChecked) {
            await this.recheckCapabilities();
            if (listener.stopped) {
                return;
            }
            if (listener.run === run && payload().query !== listener.query) {
                const { dispose } = listener;

                // Forgotten first, so closing it isn't taken for a failure.
                listener.run = undefined;
                dispose?.();
                listener.isChecked = true;
                this.startLive(key, payload, listener);
                // The new subscription's own READY takes the snapshot.
                if (key === INBOX_KEY && this.hasStaffAlerts) {
                    return;
                }
            }
        }
        if (isBack) {
            this.saveLocales(true);
        }
        if (key === INBOX_KEY) {
            this.renewFallbackWelcome();
            if (this.hasStaffAlerts) {
                this.inboxStart?.open();
                this.alertSync.live(isBack);

                return;
            }
        }
        void this.refresh(key);
    }

    /**
     * One failure per subscription: graphql-ws can report an error and then complete the same one,
     * and only the first may schedule a retry, or the conversation would end up listening twice.
     */
    private failLive(key: string, payload: () => LivePayload, listener: LiveListener, run: object, error: unknown): void {
        if (listener.stopped || listener.run !== run) {
            return;
        }

        const reason = getFailureReason(error) ?? 'temporary';
        const dispose = listener.dispose;

        if (reason === 'signedOut' && this.hasStaffAlerts) {
            this.signOutStaff();

            return;
        }
        if (key === INBOX_KEY) {
            this.alertSync.lost();
        }
        this.isSignedOut ||= reason === 'signedOut';
        listener.isChecked = false;
        listener.run = undefined;
        listener.dispose = undefined;
        dispose?.();
        if (listener.timer) {
            clearTimeout(listener.timer);
            listener.timer = undefined;
        }
        // Access problems won't fix themselves; anything else reconnects with backoff.
        if (reason === 'signedOut' || reason === 'orderUnavailable' || reason === 'chatUnavailable') {
            this.stopLive(key);
            // Replace any "Reconnecting…" this listener showed with a state that says what happened.
            const status = ({ chatUnavailable: 'unavailable', signedOut: 'failed', orderUnavailable: 'connected' } as const)[reason];

            this.emit({ type: 'connection', status });

            return;
        }
        this.emit({ type: 'connection', status: 'reconnecting' });
        listener.timer = setTimeout(() => {
            const start = () => this.startLive(key, payload, listener);

            listener.timer = undefined;
            // The backend doesn't know this document: learn which one it does before asking again.
            if (error instanceof SchemaMismatch) {
                void this.recheckCapabilities().then(() => {
                    listener.isChecked = true;
                    start();
                });
            }
            else {
                start();
            }
        }, jitteredWait(listener.attempt));
        listener.attempt += 1;
    }

    private stopLive(key: string): void {
        const listener = this.live.get(key);

        if (!listener) {
            return;
        }
        listener.stopped = true;
        if (listener.timer) {
            clearTimeout(listener.timer);
        }
        listener.dispose?.();
        this.live.delete(key);
    }

    /** One refetch at a time per conversation (or the inbox); a hint during it schedules exactly one more. */
    private refresh(key: string): Promise<void> {
        return this.runSingle(key, generation => this.refreshKey(key, generation));
    }

    /** Runs `work` once at a time per `name`; asking again meanwhile runs it exactly once more. Never rejects. */
    private async runSingle(name: string, work: (generation: number) => Promise<void>): Promise<void> {
        let state = this.refreshing.get(name);

        if (!state) {
            state = { running: false, dirty: false };
            this.refreshing.set(name, state);
        }
        if (state.running) {
            state.dirty = true;

            return;
        }

        const generation = this.generation;

        state.running = true;
        do {
            state.dirty = false;
            // Stale until the next hint, focus or reconnect, as the backend contract accepts.
            await work(generation).catch(() => undefined);
        } while (state.dirty && generation === this.generation);
        state.running = false;
    }

    private refreshKey(key: string, generation: number): Promise<void> {
        switch (key) {
            case INBOX_KEY:
                return this.refreshInbox(generation);
            case CUSTOMER_INBOX_KEY:
                return this.refreshCustomerUnread(generation);
            default:
                return this.refreshOnce(key, generation);
        }
    }

    private async refreshOnce(key: string, generation: number): Promise<void> {
        const scope = this.scopes.get(key);

        if (!scope?.remoteId) {
            return;
        }
        // Before the thread's first page there is nothing to compare with: that page is the
        // history, and it asks for another refetch once it has loaded.
        const view = this.viewOf(key);

        if (!view.isLoaded) {
            await this.refreshConversation(scope);

            return;
        }

        const { shown, completeTo } = view;
        const fresh: ChatMessage[] = [];
        const updated: ChatMessage[] = [];
        let latest: ChatMessage | undefined;
        let cursor: string | undefined;
        const visited = new Set<string>();

        // Page back to where this view is complete, so a long gap (sleep, offline) has no hole. Not
        // just to a message we have: my own reply can sit on top of messages that never arrived.
        do {
            const page: FetchedPage = await this.fetchPage(scope, LIVE_PAGE, cursor);
            const { messages, nextCursor } = page;

            if (generation !== this.generation || this.views.get(key) !== view) {
                return;
            }

            // A lost MESSAGE_UPDATED hint: a message we have whose reactions changed meanwhile.
            messages.forEach((message) => {
                const previous = this.messages.get(message.id);

                if (shown.has(message.id) && previous && updateKey(previous) !== updateKey(message)) {
                    updated.push(message);
                }
            });
            latest ??= messages.at(-1);
            fresh.unshift(...messages.filter(message => !shown.has(message.id)));
            const next = reaches(messages, completeTo) ? undefined : nextCursor;

            // Never loop on a page that doesn't move back: the next hint or focus tries again.
            if (next && visited.has(next)) {
                return;
            }
            if (next) {
                visited.add(next);
            }
            cursor = next;
        } while (cursor);

        updated.forEach((message) => {
            this.remember(message);
            this.emit({ type: 'message:updated', message });
        });
        fresh.forEach((message) => {
            shown.add(message.id);
            this.remember(message);
            this.emit({ type: 'message:new', message });
        });
        if (isAfter(latest?.sequence, completeTo?.sequence)) {
            view.completeTo = latest;
        }
        this.setLastMessage(scope, latest);
        await this.refreshConversation(scope);
    }

    /**
     * The row of an open chat can tell of a message whose own signal never came. Normally the chat has
     * fetched it a moment later, and then this asks nothing.
     */
    private checkThread(scope: Scope): void {
        const { key } = scope;
        const isBehind = () => {
            const view = this.views.get(key);

            return this.live.has(key) && !!view?.isLoaded && isAfter(scope.lastMessage?.sequence, view.completeTo?.sequence);
        };

        if (!this.hasStaffAlerts || this.threadChecks.has(key) || !isBehind()) {
            return;
        }
        this.threadChecks.set(key, setTimeout(() => {
            this.threadChecks.delete(key);
            if (this.refreshing.get(key)?.running) {
                this.checkThread(scope);
            }
            else if (isBehind()) {
                // Its notice can be lost as well, and once shown the message is read: the alerts come first.
                void this.alertSync.refresh().then(() => isBehind() ? this.refresh(key) : undefined);
            }
        }, THREAD_CHECK_MS));
    }

    /** Focus and coming back online reload what's on screen, since a hint can be lost. */
    private listenToWindow(): void {
        if (typeof window === 'undefined' || this.removeWindowListeners) {
            return;
        }

        const reload = () => {
            [...this.live.keys()].filter(key => !this.hasStaffAlerts || key !== INBOX_KEY).forEach(key => void this.refresh(key));
            this.alertSync.focus();
            this.renewFallbackWelcome();
        };
        // Focus is a new view of the chat; coming back online only makes up for a failed save.
        const onFocus = () => {
            this.saveLocales();
            reload();
        };
        const onOnline = () => {
            this.saveLocales(true);
            reload();
        };

        window.addEventListener('focus', onFocus);
        window.addEventListener('online', onOnline);
        this.removeWindowListeners = () => {
            window.removeEventListener('focus', onFocus);
            window.removeEventListener('online', onOnline);
        };
    }

    private unwrap<T>(response: { success: boolean; message?: string | null; result?: T | null }): T {
        if (!response.success || response.result == null) {
            throw new ChatTransportError('temporary', response.message ?? 'Chat request failed.');
        }

        return response.result;
    }

    private unwrapNullable<T>(response: { success: boolean; message?: string | null; result?: T | null }): T | null {
        if (!response.success) {
            throw new ChatTransportError('temporary', response.message ?? 'Chat request failed.');
        }

        return response.result ?? null;
    }

    /**
     * Sends one operation. A read that fails for a passing reason (`RETRYABLE_DEPENDENCY`, a network
     * error) is tried again with backoff, as the backend guide asks; writes are not, so the UI's
     * Retry stays the user's choice. An `idempotent` write (set-style, like a reaction) is a write
     * that may be repeated, so it is retried like a read. `isCurrent` is asked before every try
     * (`attempt` 0 is the first); `false` cancels the operation without sending it. `once`: the caller
     * repeats it on its own terms.
     */
    private async request<TResult, TVariables>(
        operation: ChatV2Operation<TResult, TVariables>,
        variables: TVariables,
        { write = false, idempotent = false, once = false, isCurrent, signal }: {
            write?: boolean;
            idempotent?: boolean;
            once?: boolean;
            isCurrent?: (attempt: number) => boolean;
            signal?: AbortSignal;
        } = {},
    ): Promise<TResult> {
        const isWrite = write || idempotent;
        const { generation } = this;
        const ticket = this.takeTicket();
        let rechecked = false;

        for (let attempt = 0; ; attempt++) {
            if (isCurrent && !isCurrent(attempt)) {
                throw new ChatCancelledError('No longer needed.');
            }
            this.assertCurrent(ticket);

            let result: TResult;

            try {
                result = await this.requestOnce(this.withConversationFields(operation), variables, isWrite, signal);
            }
            catch (error) {
                this.noteSignedOut(error, generation);
                // The backend no longer knows a field we asked for (rolled back while open): learn what it
                // supports now and send this request once more. A rejected query ran nothing, so a write may repeat.
                if (error instanceof SchemaMismatch && !rechecked && !isCapabilityProbe(operation) && !this.isLate(ticket)) {
                    rechecked = true;
                    await this.recheckCapabilities();
                    attempt -= 1;
                    continue;
                }
                if (once || (write && !idempotent) || attempt + 1 >= READ_ATTEMPTS || !isPassingFailure(error)) {
                    throw error;
                }
                await this.sleep(jitteredWait(attempt + 1));
                continue;
            }
            this.assertCurrent(ticket);

            return result;
        }
    }

    /** Remembers that the session is over, unless the answer belongs to an earlier one. */
    private noteSignedOut(error: unknown, generation: number): void {
        if (generation === this.generation && getFailureReason(error) === 'signedOut') {
            this.isSignedOut = true;
            // Before that, `connect` is still asking and reports it.
            if (this.alertSync.isRunning) {
                this.signOutStaff();
            }
        }
    }

    private async requestOnce<TResult, TVariables>(
        operation: ChatV2Operation<TResult, TVariables>,
        variables: TVariables,
        write: boolean,
        signal?: AbortSignal,
    ): Promise<TResult> {
        let payload: { data?: TResult | null; errors?: GraphQLErrorShape[] };
        let retryAfter: number | undefined;
        const fail = (error: ChatTransportError): never => {
            throw retryAfter ? Object.assign(error, { retryAfter }) : error;
        };

        try {
            const response = await this.fetchImpl(this.options.graphqlUrl, {
                method: 'POST',
                credentials: 'include',
                headers: {
                    'Content-Type': 'application/json',
                    'apollo-require-preflight': 'true',
                    // Authoritative primary reads. Token-based reads are an optimization to agree with BE.
                    'X-Chat-Consistency': 'primary',
                    // Geo mode routes chat writes to the write origin by this header.
                    ...(write ? { 'X-Chat-Route': 'write' } : {}),
                },
                body: JSON.stringify({ query: operation.query, operationName: operation.name, variables }),
                ...(signal ? { signal } : {}),
            });

            retryAfter = parseRetryAfter(response.headers?.get('Retry-After'));
            payload = await response.json() as typeof payload;
        }
        catch {
            return fail(new PassingFailure('Chat request did not complete.'));
        }

        const [firstError] = payload.errors ?? [];

        if (firstError) {
            const code = String(firstError.extensions?.code ?? '');

            // INDETERMINATE_COMMIT: a write whose outcome is unknown. Only idempotent writes repeat it.
            if (code === 'RETRYABLE_DEPENDENCY' || code === 'INDETERMINATE_COMMIT' || code === '503') {
                return fail(new PassingFailure(firstError.message ?? 'Chat is busy.'));
            }
            if (code === 'GRAPHQL_VALIDATION_FAILED') {
                throw new SchemaMismatch(firstError.message ?? 'Chat request was not understood.');
            }
            return fail(toChatV2Error(code, firstError.message));
        }
        if (!payload.data) {
            return fail(new ChatTransportError('temporary', 'Chat response had no data.'));
        }

        return payload.data;
    }
}

export function createChatV2Transport(options: ChatV2TransportOptions): ChatV2Transport {
    return new ChatV2Transport(options);
}
