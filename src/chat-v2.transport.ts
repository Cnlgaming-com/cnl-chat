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
    ChatV2StaffReader,
    ChatV2StaffConversationInput,
} from './chat-v2.operations.ts';
import type { StaffAlertSyncHooks } from './chat-staff-alert.sync.ts';
import type { StaffList } from './chat-staff-row.ts';

import { STAFF_ALERT_DOUBT_MS, StaffAlertState, toKind } from './chat-staff-alert.store.ts';
import { LIVE_START_WAIT_MS, retryAfterMs, snapshotRetryWait, StaffAlertSync } from './chat-staff-alert.sync.ts';
import { applyFollowSignal, applyInboxSignal, isWithinList, mergeStaffReaders, mergeStaffRow, placeOf, StaffRowBuffer } from './chat-staff-row.ts';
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
    GET_CAPABILITIES_SEND_KEY,
    GET_CAPABILITIES_STAFF_ALERTS,
    GET_CAPABILITIES_STAFF_ALERTS_SEND_KEY,
    GET_CAPABILITIES_STAFF_READERS,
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
    withSendKeyMessageField,
    withWelcomeLinesConversationField,
    withFollowerConversationFields,
    withStaffAlertConversationFields,
    withStaffReadersConversationField,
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
/** How often it asks for one missing message: the server may never list it. The next message starts again. */
const THREAD_CHECK_TRIES = 3;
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
/** One try of a chat request fails when it has no full answer after this long. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** The same for the one repeat of a send that got no answer. */
const SEND_REPEAT_TIMEOUT_MS = 10_000;
/** Times to look again, on its own, for what the backend supports after a look failed for a passing reason. */
const CAPABILITY_RETRIES = 3;
/** The longest wait before the first of them. Each later one waits about twice as long. */
const CAPABILITY_RETRY_BASE_MS = 10_000;
/** Tries for staff alerts when they start: the first, and one after a look. */
const ALERT_TRIES = 2;
/** An image upload fails after this long without progress. A slow one that keeps moving goes on. */
export const UPLOAD_IDLE_TIMEOUT_MS = 60_000;
/** After `QUOTA_EXCEEDED` a language save waits this long before it may be sent again. */
const LOCALE_QUOTA_WAIT_MS = 60_000;
/** Tries for one image's bytes when the server answers 503 (busy): the first plus two retries. */
export const UPLOAD_ATTEMPTS = 3;
/** The shortest wait before the first upload retry. Each later retry waits about twice as long. */
const UPLOAD_RETRY_BASE_MS = 1000;
const MIME_BY_FORMAT: Record<string, string> = { JPEG: 'image/jpeg', PNG: 'image/png', WEBP: 'image/webp' };
/** `chatV2MessagesByIds` takes at most this many ids. */
const BY_IDS_MAX = 50;

/**
 * Whether a refetch tells something new of a message on screen. Its client id counts only when it is new:
 * then it was read without its send key before, and its local copy may still show as "Not sent".
 */
function isUpdated(previous: ChatMessage, message: ChatMessage): boolean {
    return updateKey(previous) !== updateKey(message) || (!!message.clientId && !previous.clientId);
}

/** What changes when a message is updated in place: its reactions and its quote. */
function updateKey({ reactions, replyTo }: ChatMessage): string {
    return JSON.stringify([
        reactions.map(reaction => [reaction.emoji, reaction.count, reaction.mine, reaction.names]),
        replyTo && [replyTo.messageId, replyTo.available, replyTo.senderName, replyTo.kind, replyTo.text, replyTo.attachmentCount],
    ]);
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
 * What a chat starts with: everything Chat v2 has. Staff get `conversationSearch` and `staffAlerts` too.
 * Only a backend that rejects something is asked what it supports, and then its answer replaces this.
 */
export const CHAT_V2_CAPABILITIES: ChatCapabilities = {
    reply: true,
    edit: false,
    delete: false,
    reactions: true,
    reactionEmojis: ['👍', '❤️', '😂', '😮', '😢', '🙏'],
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

/** What an older backend may lack: all of it on, or all of it off. Each audience has its own. */
function featuresFor(isStaff: boolean, isOn: boolean) {
    return {
        flags: {
            has1C: isOn,
            has1D: isOn,
            hasFollowerNames: isOn,
            hasCustomerId: isOn && isStaff,
            hasDoneAt: isOn && isStaff,
            hasStaffReaders: isOn && isStaff,
            hasWelcomeLines: isOn,
            hasWelcomeLinesFallback: isOn,
            hasStaffAlerts: isOn && isStaff,
            hasMessageSendKey: isOn,
            staffStart: isOn && isStaff,
            customerUnread: isOn && !isStaff,
            orderSearch: isOn && isStaff,
        },
        capabilities: {
            reply: isOn,
            reactions: isOn,
            reactionEmojis: isOn ? CHAT_V2_CAPABILITIES.reactionEmojis! : [],
            conversationSearch: isOn && isStaff,
            ...(isStaff ? { staffAlerts: isOn } : {}),
        },
    };
}

/**
 * The questions about what is supported, newest first. Each asks for a field that a backend before it
 * rejects. A backend can have `staffAlerts`, `messageSendKey`, both or neither, so each mix has its own.
 */
const CAPABILITY_QUERIES = [
    { query: GET_CAPABILITIES_STAFF_READERS, isStaffOnly: true },
    { query: GET_CAPABILITIES_STAFF_ALERTS_SEND_KEY, isStaffOnly: true },
    { query: GET_CAPABILITIES_STAFF_ALERTS, isStaffOnly: true },
    { query: GET_CAPABILITIES_SEND_KEY },
    { query: GET_CAPABILITIES_DONE_AT, isStaffOnly: true },
    { query: GET_CAPABILITIES_WELCOME_FALLBACK },
    { query: GET_CAPABILITIES_WELCOME_LINES },
    { query: GET_CAPABILITIES_CUSTOMER_ID },
    { query: GET_CAPABILITIES_ORDER_SEARCH },
    { query: GET_CAPABILITIES_FOLLOWERS },
    { query: GET_CAPABILITIES_1D },
    { query: GET_CAPABILITIES },
];

interface Scope {
    key: string;
    kind: 'general' | 'order';
    orderId?: string;
    orderCode?: string;
    /** Backend conversation id, once the conversation exists. */
    remoteId?: string;
    remote?: ChatV2Conversation | null;
    /** Staff: the other agents who have read the chat. Kept here because list rows and signals come without them. */
    staffReaders?: ChatV2StaffReader[];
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

/** Whether a page goes back as far as `message`, so nothing between them is missing. */
function reaches(messages: ChatMessage[], message: ChatMessage | null | undefined): boolean {
    return !!message && messages.some(item => item.id === message.id || !isAfter(item.sequence, message.sequence));
}

interface LiveListener {
    /** The document that fits what the backend supports. Asked on every start, since that may change. */
    document: () => string;
    /** The document every backend with this subscription knows. */
    minimum: string;
    variables: Record<string, unknown>;
    /** The `document` the socket doesn't know although a look didn't say so: `minimum` is used instead. */
    refused?: string | undefined;
    stopped: boolean;
    /** Starts since it was last ready, so 0 unless it is reconnecting. */
    attempt: number;
    /**
     * What the backend supports was checked for this start, so its READY needn't. Used up by that READY:
     * another one means the connection dropped meanwhile, since graphql-ws resubscribes on its own.
     */
    isChecked: boolean;
    /** Its READY is still to come or being handled, and catches up on what changed before it. */
    isCatchingUp: boolean;
    /** The document of the current subscription. */
    query?: string;
    timer?: ReturnType<typeof setTimeout> | undefined;
    dispose?: (() => void) | undefined;
    /** The current subscription. Callbacks from an older one are ignored. */
    run?: object | undefined;
}

function liveQuery({ document, minimum, refused }: LiveListener): string {
    const query = document();

    return query === refused ? minimum : query;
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
     * Customers: the storefront content locale (`ru`, `sp` …); change it with `setLocale`. Unless the
     * backend turns out to have no `welcomeLines`, each chat records it whenever the customer views it, so staff see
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
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let sentBytes = 0;
        const settle = () => {
            clearTimeout(idleTimer);
            signal?.removeEventListener('abort', onAbort);
        };
        // The wait for the answer once every byte is sent counts too.
        const restartIdleTimer = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                settle();
                // Before the abort, whose handler would report a cancel.
                resolve({ status: 0 });
                xhr.abort();
            }, UPLOAD_IDLE_TIMEOUT_MS);
        };

        xhr.open('PUT', url);
        xhr.withCredentials = true;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('x-chat-v2-request', '1');
        xhr.upload.onprogress = (event) => {
            if (event.loaded > sentBytes) {
                sentBytes = event.loaded;
                restartIdleTimer();
            }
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
        restartIdleTimer();
        try {
            xhr.send(file);
        }
        catch (error) {
            settle();
            throw error;
        }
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

/** The server answered that it is busy, and did nothing. */
class BusyRefusal extends PassingFailure {
    override readonly isRefused = true;
}

/** No answer came (time limit, lost connection): a write may have been saved all the same. */
class LostAnswer extends PassingFailure {}

/**
 * The backend rejected the query itself (a field it doesn't know), so it is older than this package.
 * Callers still see a temporary failure; `request` asks what is supported and tries once more.
 */
class SchemaMismatch extends ChatTransportError {
    override readonly isRefused = true;

    constructor(message: string) {
        super('temporary', message);
    }
}

/** Settles like `work`, or fails as a lost answer after `limitMs` and aborts the signal given to it. So does `outer`. */
function withinTimeLimit<T>(work: (signal: AbortSignal) => Promise<T>, limitMs: number, outer?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const stop = () => controller.abort();

    outer?.addEventListener('abort', stop, { once: true });

    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new LostAnswer('Chat request took too long.'));
            controller.abort();
        }, limitMs);

        work(controller.signal).then(resolve, reject).finally(() => {
            clearTimeout(timer);
            outer?.removeEventListener('abort', stop);
        });
    });
}

/** The capability queries: a mismatch on one of them is how a look learns, never a reason for another. */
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

/** Whether staff alerts that failed with this may work later: not when chat is off or the request was rejected. */
function canPass(error: unknown): boolean {
    const reason = getFailureReason(error);

    // The snapshot's own time limit ends it as cancelled.
    return isChatCancelled(error) || ((reason === 'temporary' || reason === 'rateLimited') && !(error instanceof SchemaMismatch));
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
    /** By chat: the missing message `checkThread` last asked for, and how often. */
    private readonly threadTries = new Map<string, { sequence: string; count: number }>();
    private me: ChatUser | null = null;
    private ws: ChatV2WsClient | null = null;
    private mediaLoaded = false;
    /** Release 1C (reply and reactions): messages are read with those fields. Every flag here is set by `setFeatures`. */
    private has1C = false;
    /** Release 1D: receipts and names on conversations, plus the flags below. */
    private has1D = false;
    /** Everything is on as far as known, so there is nothing to ask when a connection is back. */
    private isFull = true;
    private capabilityRecheck: Promise<boolean> | undefined;
    /** The backend has told this session what it supports. */
    private hasLooked = false;
    /** A look turned something on while `connect` was loading without it. */
    private isBehind = false;
    private capabilityRetries = 0;
    private capabilityTimer: ReturnType<typeof setTimeout> | undefined;
    /** Conversation queries ask for follower fields. */
    private hasFollowerNames = false;
    /** Staff: conversation queries ask for `customerId`. */
    private hasCustomerId = false;
    private hasDoneAt = false;
    /** Staff: one chat's queries ask for `staffReaders`. */
    private hasStaffReaders = false;
    /** Staff ask for `welcomeLines`, customers record their locale. */
    private hasWelcomeLines = false;
    /** Orders with no chat get lines, customers record their language without one. */
    private hasWelcomeLinesFallback = false;
    /** Staff: the backend pushes alerts, unread numbers and row changes. */
    private hasStaffAlerts = false;
    /** My own messages are read with the key they were sent with. */
    private hasMessageSendKey = false;
    /** The client id behind each send key used by this user. A key can differ from its client id. */
    private readonly sentClientIds = new Map<string, string>();
    private readonly alertState: StaffAlertState;
    private readonly alertSync: StaffAlertSync;
    /** Why alerts are off although the server didn't say so: they are asked for again. */
    private alertFailure: unknown;
    /** Failures in a row since alerts were last answered, after the tries of `startAlerts`. */
    private alertFailures = 0;
    private alertTimer: ReturnType<typeof setTimeout> | undefined;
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
    /** Bumped when another user connects: requests of the user before end where they are. */
    private account = 0;
    /** The `generation` that `signOutStaff` ended, so its `connect` still says why. */
    private signedOutGeneration: number | undefined;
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
        this.setFeatures(featuresFor(this.isStaff, true));
    }

    async connect(user: ChatUser): Promise<void> {
        if (this.me?.id !== user.id) {
            this.resetState();
        }
        this.me = user;
        this.endSession();

        const { generation } = this;

        try {
            await this.startSession(generation);
        }
        catch (error) {
            if (generation === this.signedOutGeneration) {
                throw new ChatTransportError('signedOut');
            }
            // Disconnected (or connected again) meanwhile: nobody waits for this session any more.
            if (generation === this.generation) {
                throw error;
            }
        }
    }

    private async startSession(generation: number): Promise<void> {
        // The same user is back on a backend known to lack something: it may have it by now.
        if (!this.isFull) {
            await this.look();
            this.stopIfEnded(generation);
        }
        this.isBehind = false;

        if (this.isStaff && this.isSignedOut) {
            this.signOutStaff();
            this.stopIfEnded(generation);
        }

        // Each is also the availability probe: CHAT_V2_DISABLED rejects here with `chatUnavailable`.
        if (this.hasStaffAlerts) {
            await this.connectAlerts(generation);
            this.stopIfEnded(generation);
        }
        // Also when the first snapshot has just told that alerts are off.
        if (this.isStaff && !this.hasStaffAlerts) {
            this.alertState.reset('off');
            await this.refreshInbox(generation);
            this.stopIfEnded(generation);
            // Refused with alerts: starts again as it is now, without the wait before a retry.
            if (!this.live.get(INBOX_KEY)?.run) {
                this.stopLive(INBOX_KEY);
            }
            this.listenToInbox();

            // Upload limits are asked per conversation; any one in the inbox gives the policy.
            const first = [...this.scopes.values()].find(scope => scope.remoteId);

            if (first) {
                await this.loadMediaCapabilities(this.scopeInput(first));
            }
        }
        if (!this.isStaff) {
            const general = this.scopeFor({});

            await this.refreshConversation(general);
            this.stopIfEnded(generation);
            await this.loadMediaCapabilities(this.scopeInput(general));
        }
        this.stopIfEnded(generation);
        this.isReady = true;
        // A look turned them on while the inbox was loading without them.
        if (this.hasStaffAlerts && !this.alertSync.isRunning) {
            // Its READY has gone by. It listens again below, and the snapshot waits for that.
            this.stopLive(INBOX_KEY);
            this.changeAlertMode();
        }
        this.saveLocales();
        this.followCustomerInbox();
        // The same user is back: chats still on screen don't call `watch` again.
        this.scopes.forEach(scope => this.ensureLive(scope));
        this.renewFallbackWelcome();
        if (this.isBehind) {
            this.catchUpWithFeatures();
        }
        if (this.alertFailure) {
            this.retryAlertsLater(this.alertFailure);
        }
        this.listenToWindow();
        this.emit({ type: 'connection', status: 'connected' });
        // Refused for good while connecting, which said nothing: now it says why.
        if (this.isStaff) {
            this.listenToInbox();
        }
    }

    /** Customers: unread messages over all chats, live, where the backend counts them. */
    private followCustomerInbox(): void {
        if (this.customerUnread) {
            void this.refresh(CUSTOMER_INBOX_KEY);
            this.listen(CUSTOMER_INBOX_KEY, {
                document: () => CUSTOMER_INBOX_UPDATES.query,
                minimum: CUSTOMER_INBOX_UPDATES.query,
                variables: { audience: this.audience },
            });
        }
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
        this.threadTries.clear();
        this.capabilityRecheck = undefined;
        this.hasLooked = false;
        this.capabilityRetries = 0;
        clearTimeout(this.capabilityTimer);
        this.forgetAlertFailure();
        this.alertFailures = 0;
        [...this.live.keys()].forEach(key => this.stopLive(key));
        this.rowBuffer.clear();
        this.stopAlerts('loading');
    }

    /** Call after every wait, before touching chats, messages or subscriptions: they may be another user's by now. */
    private stopIfEnded(generation: number): void {
        if (generation !== this.generation) {
            throw new ChatCancelledError('The chat session ended.');
        }
    }

    /** `stopIfEnded` for what the same user may still have after connecting again. */
    private stopIfOtherUser(account: number): void {
        if (account !== this.account) {
            throw new ChatCancelledError('Another user is connected.');
        }
    }

    /**
     * `stopIfOtherUser`, and with staff alerts also when the session is over: the next one loads its own
     * rows and messages, which a late answer of this one must not put back.
     */
    private stopIfLate(generation: number, account: number): void {
        this.stopIfOtherUser(account);
        if (this.hasStaffAlerts) {
            this.stopIfEnded(generation);
        }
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
                const page = await this.fetchConversations({ filter: 'ALL', limit: this.inboxPage, search }, generation);

                this.stopIfEnded(generation);
                this.takeAlertRows(page.items);

                return page.items.map(remote => this.toConversation(this.applyRemote(this.scopeForRemote(remote), remote, read)));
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
        const { generation, account } = this;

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

                this.stopIfEnded(generation);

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
                this.takeAlertRows([remote]);
                this.applyRemote(scope, remote, read);
            }
            finally {
                endRead();
            }
            if (!this.mediaLoaded && scope.remoteId) {
                await this.loadMediaCapabilities(this.scopeInput(scope));
                this.stopIfEnded(generation);
            }

            return this.toConversation(scope);
        }

        const { conversationId } = params;
        const isFiled = !conversationId || [...this.scopes.values()].some(item => item.remoteId === conversationId);
        const scope = isFiled ? this.scopeFor(params) : await this.openById(conversationId, params);

        scope.isPinned = true;
        if (isFiled) {
            await this.refreshConversation(scope);
        }
        this.stopIfLate(generation, account);
        // Already on screen and only now with an id, or not saved so far. Otherwise `watch` saves it.
        // The window also reopens its chat after a reconnect; in the background that waits for focus.
        if (!isPageHidden()) {
            void this.saveLocale(scope, true);
        }
        // Staff upload limits need a conversation to ask about.
        if (!this.mediaLoaded && scope.remoteId) {
            await this.loadMediaCapabilities(this.scopeInput(scope));
            this.stopIfLate(generation, account);
        }

        return this.toConversation(scope);
    }

    /**
     * Opens a chat that no list or signal has told of yet. Only its answer says whether it is an Order's, so
     * it is filed after that, once: the Order may be open already, or be opened while this waits.
     */
    private async openById(conversationId: string, params: ChatOpenParams): Promise<Scope> {
        const { generation } = this;
        const read = this.startRead();
        const endRead = this.beginRead();

        try {
            const data = await this.request(() => (this.has1D ? GET_CONVERSATION_1D : GET_CONVERSATION), { input: { audience: this.audience, conversationId } });

            this.stopIfEnded(generation);

            const remote = this.unwrapNullable(data.chatV2Conversation);
            // Customers have one general chat, filed under their own id.
            const isOwnGeneral = !this.isStaff && remote?.channel === 'GENERAL';
            const scope = isOwnGeneral ? this.scopeFor({}) : remote ? this.scopeForRemote(remote) : this.scopeFor(params);

            scope.isPinned = true;
            if (params.orderCode) {
                scope.orderCode = params.orderCode;
            }
            this.setGivenPeerName(scope, params);
            this.takeAlertRows(remote ? [remote] : []);

            return this.applyRemote(scope, remote, read);
        }
        finally {
            endRead();
        }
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

        // Read for the user before: nothing of it is for the one connected since.
        if (!this.isOwnScope(scope)) {
            throw new ChatCancelledError('Another user is connected.');
        }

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
            this.noteLastMessage(scope, messages.at(-1));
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
        const { account } = this;

        if (draft.kind !== 'text' && draft.kind !== 'image') {
            throw new ChatTransportError('invalidInput', `Chat v2 can't send ${draft.kind} messages.`);
        }

        // Also taken now: another user may be connected when the answer comes.
        const me = this.requireMe();

        await this.startForStaff(scope);

        // A reply needs an existing conversation; the UI only offers it on a message in one.
        const replyToId = this.has1C && scope.remoteId ? draft.replyToId : undefined;
        const images = draft.attachments ?? (draft.attachment ? [draft.attachment] : []);
        const sendKey = toSendKey(draft.clientId);

        if (account === this.account) {
            this.sentClientIds.set(sendKey, draft.clientId);
        }

        const data = await this.request(SEND_MESSAGE, {
            input: {
                ...this.scopeInput(scope),
                sendKey,
                text: draft.text,
                attachmentIds: images.flatMap(image => (image.id ? [image.id] : [])),
                ...(replyToId ? { replyToMessageId: replyToId } : {}),
            },
        }, { write: true, hasSendKey: true, isCurrent: () => account === this.account });
        const result = this.unwrap(data.sendChatV2Message);
        const createdAt = new Date(result.sentAt).toISOString();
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

        // It belongs to the user who sent it: the one connected since gets nothing of it.
        if (!this.isOwnScope(scope)) {
            return message;
        }
        this.remember(message);

        this.noteLastMessage(scope, message);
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

        if (!this.capabilities.reactions || !scope.remoteId) {
            throw new ChatTransportError('invalidInput', 'This chat has no reactions.');
        }

        const me = this.requireMe();
        const current = this.messages.get(messageId) ?? (await this.fetchByIds(scope, [messageId]))[0];

        if (!current) {
            throw new ChatTransportError('invalidInput', `Message ${messageId} is not in this conversation.`);
        }
        // Another user connected while it was read: the reaction isn't theirs.
        if (!this.isOwnScope(scope)) {
            throw new ChatCancelledError('No longer needed.');
        }

        const active = !current.reactions.some(reaction => reaction.emoji === emoji && reaction.mine);
        // Taken as done at once, so a quick second click undoes it instead of repeating it.
        this.remember(withMyReaction(current, emoji, me.id, me.name, active));

        try {
            const result = this.unwrap((await this.request(() => this.capabilities.reactions && SET_REACTION, {
                input: { audience: this.audience, conversationId: scope.remoteId, messageId, emoji, active },
            }, { idempotent: true })).setChatV2Reaction);
            const latest = this.messages.get(messageId) ?? current;
            const message: ChatMessage = { ...latest, reactions: toReactions(result.reactions) };

            if (this.isOwnScope(scope)) {
                this.remember(message);
            }

            return message;
        }
        catch (error) {
            if (this.isOwnScope(scope)) {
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

        const { generation } = this;

        // An open chat reads by itself. What came while the connection was down is announced first.
        await this.alertSync.catchUp();
        // Not silently: the chat would take the message for read, also once the same agent is back.
        this.stopIfEnded(generation);
        // "Read up to this sequence" is set-style: repeating it is safe, so a busy answer is retried.
        await this.request(MARK_READ, {
            input: { audience: this.audience, conversationId: scope.remoteId, sequence: upTo.sequence },
        }, { idempotent: true });
        await this.refreshConversation(scope);
        if (this.customerUnread && this.isOwnScope(scope)) {
            void this.refresh(CUSTOMER_INBOX_KEY);
        }
    }

    /**
     * Intent, bytes (up to `UPLOAD_ATTEMPTS` tries while the server answers 503), then complete.
     *
     * Aborting `signal` rejects with `ChatCancelledError` and, once an intent exists, discards it
     * (best effort). The intent and complete mutations aren't interrupted: their answer is awaited,
     * then dropped. The bytes request and the wait between tries stop at once. Another user connecting
     * meanwhile cancels it too, and nothing more is sent for them.
     */
    async uploadAttachment(conversationId: string, file: File, onProgress: (percent: number) => void, signal?: AbortSignal): Promise<ChatAttachment> {
        const scope = this.requireScope(conversationId);
        const { account } = this;
        const isOver = () => !!signal?.aborted || account !== this.account;

        let intent: { id: string };

        try {
            await this.startForStaff(scope);
            if (isOver()) {
                throw new ChatCancelledError();
            }
            intent = this.unwrap((await this.request(CREATE_IMAGE_INTENT, {
                input: this.scopeInput(scope),
            }, { write: true })).createChatV2ImageIntent);
        }
        catch (error) {
            // Cancelled while the chat or the intent was being made: the user no longer cares why it failed.
            throw isOver() ? new ChatCancelledError() : error;
        }

        const report = (percent: number) => {
            if (!signal?.aborted) {
                onProgress(percent);
            }
        };

        try {
            const done = await this.uploadIntent(intent.id, file, report, isOver, signal);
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
            // Another account can't give it back; the backend's cleanup does.
            if (account === this.account) {
                void this.discardAttachment(conversationId, intent.id);
            }
            // Cancelled first: why it failed after that no longer matters.
            throw isOver() || isChatCancelled(error) ? new ChatCancelledError() : error;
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

    private async uploadIntent(attachmentId: string, file: File, onProgress: (percent: number) => void, isOver: () => boolean, signal?: AbortSignal) {
        const uploadUrl = `${this.options.apiOrigin}/rest/chat-v2/images/${encodeURIComponent(attachmentId)}?audience=${this.audience}`;
        const throwIfOver = () => {
            if (isOver()) {
                throw new ChatCancelledError();
            }
        };

        const { generation } = this;

        throwIfOver();
        onProgress(5);
        for (let attempt = 1; ; attempt += 1) {
            // Also after the wait below: another user may be connected by now.
            throwIfOver();

            const response = await untilAborted(
                this.uploadBytes(uploadUrl, file, fraction => onProgress(5 + Math.round(fraction * 85)), signal),
                signal,
            );

            throwIfOver();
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
        }

        const done = this.unwrap((await this.request(COMPLETE_IMAGE_UPLOAD, {
            input: { audience: this.audience, attachmentId },
        }, { write: true })).completeChatV2ImageUpload);

        // Completed, but the user no longer wants it: the caller discards it.
        throwIfOver();

        return done;
    }

    async loadAttachment(url: string): Promise<Blob> {
        const { generation, account } = this;

        if (this.isStaff && this.isSignedOut) {
            throw new ChatTransportError('signedOut');
        }

        const response = await this.fetchImpl(url, { credentials: 'include' });

        if (!response.ok) {
            const error = uploadStatusError({ status: response.status });

            if (!this.isStaff || this.isApiOrigin(url)) {
                this.noteSignedOut(error, generation);
            }
            throw error;
        }

        const blob = await response.blob();

        this.stopIfOtherUser(account);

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
     * yet fails with `staleState` and is loaded, so nothing is marked done unseen. So does a press whose
     * session ended before Done was sent, with nothing sent or loaded. Accepts the UI id or the backend id.
     */
    async markDone(conversationId: string): Promise<ChatV2MarkDoneResult> {
        const scope = this.scopes.get(conversationId) ?? [...this.scopes.values()].find(item => item.remoteId === conversationId);

        if (!this.isStaff || !scope?.remoteId) {
            throw new ChatTransportError('invalidInput', 'Only staff can mark an existing conversation done.');
        }

        const { key, remoteId } = scope;
        const { generation } = this;
        const isCurrent = () => generation === this.generation;
        const sessionEnded = () => new ChatTransportError('staleState', 'The chat session changed.');
        const view = this.viewOf(key);
        // As it is at the press: a message that arrives during the read below wasn't on screen either.
        const { isLoaded, completeTo } = view;
        const shown = new Set(view.shown);
        const { messages, hasMore } = await this.fetchPage(scope, LIVE_PAGE, undefined, isCurrent).finally(() => {
            if (!isCurrent()) {
                throw sessionEnded();
            }
        });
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
            }, { write: true, isCurrent })).markChatV2Done);

            if (isCurrent()) {
                await this.refreshConversation(scope, isCurrent).catch(() => undefined);
            }

            return { kind: result.kind, done: result.done, changed: result.changed };
        }
        catch (error) {
            // Only `isCurrent` cancels it: the next session must not send this one's Done.
            if (isChatCancelled(error)) {
                throw sessionEnded();
            }
            if (isCurrent() && getFailureReason(error) === 'staleState') {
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
        const isOrderSearch = !!term && kind === 'order';
        const isOrderCursor = !!cursor?.startsWith(ORDER_SEARCH_CURSOR);

        // The backend has no Order search after all: its list ends here, never mixed with plain results.
        if (isOrderSearch && isOrderCursor && !this.orderSearch) {
            return { conversations: [] };
        }
        if (!this.capabilities.conversationSearch || (term && term.length < SEARCH_MIN)) {
            throw new ChatTransportError('invalidInput', 'This search is not available.');
        }

        const { generation } = this;

        // A cursor belongs to the query that made it.
        if (isOrderSearch && (cursor ? isOrderCursor : this.orderSearch)) {
            try {
                return await this.searchOrders(term, cursor?.slice(ORDER_SEARCH_CURSOR.length) || undefined, generation);
            }
            catch (error) {
                this.stopIfEnded(generation);
                if (this.orderSearch || !(error instanceof SchemaMismatch)) {
                    throw error;
                }
                if (cursor) {
                    return { conversations: [] };
                }
                // The plain search below instead.
            }
        }
        if (isOrderCursor) {
            throw new ChatTransportError('invalidInput', 'The page cursor is invalid.');
        }

        if (this.hasStaffAlerts) {
            return this.listStaffPage(term, kind, cursor);
        }

        const read = this.startRead();
        const page = await this.fetchConversations({
            filter: 'ALL',
            limit: INBOX_PAGE,
            ...(kind ? { channel: kind === 'order' ? 'ORDER' : 'GENERAL' } : {}),
            ...(term ? { search: term } : {}),
            ...(cursor ? { cursor } : {}),
        }, generation);

        this.stopIfEnded(generation);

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
            this.stopIfEnded(generation);
        }
        // Alerts were turned off while it waited: the plain list instead.
        if (!this.hasStaffAlerts) {
            return this.listConversationPage({ ...(term ? { search: term } : {}), ...(kind ? { kind } : {}), ...(cursor ? { cursor } : {}) });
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
            }, generation);

            this.stopIfEnded(generation);
            // The list started again meanwhile: this page belongs below rows that are gone.
            if ((!term && cursor && this.lists.get(listKey) !== list)) {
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
    private async searchOrders(term: string, cursor: string | undefined, generation: number): Promise<ChatConversationPage> {
        const endRead = this.beginRead();

        try {
            return await this.readOrderSearch(term, cursor, generation);
        }
        finally {
            endRead();
        }
    }

    private async readOrderSearch(term: string, cursor: string | undefined, generation: number): Promise<ChatConversationPage> {
        const read = this.startRead();
        const data = await this.request(() => this.orderSearch && INBOX_ORDER_SEARCH, {
            input: { audience: this.audience, search: term, filter: 'ALL', limit: this.inboxPage, ...(cursor ? { cursor } : {}) },
        });

        this.stopIfEnded(generation);

        const page = this.unwrap(data.chatV2InboxOrderSearch);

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

    /** Call `stopIfEnded` before using the page. */
    private async fetchConversations(input: Omit<ChatV2PageInput, 'audience'>, generation: number) {
        const data = await this.request(() => (this.has1D ? GET_CONVERSATIONS_1D : GET_CONVERSATIONS), { input: { audience: this.audience, ...input } }, { isCurrent: () => generation === this.generation });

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

        // From the answer itself: the merged row below can be the alert snapshot's, which has no readers.
        if (this.isStaff && remote?.staffReaders) {
            scope.staffReaders = mergeStaffReaders(scope.staffReaders, remote.staffReaders);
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
        this.listen(INBOX_KEY, {
            document: () => (this.hasStaffAlerts ? INBOX_UPDATES_STAFF_ALERTS : this.hasWelcomeLinesFallback ? INBOX_UPDATES_WITH_CUSTOMER : INBOX_UPDATES).query,
            minimum: INBOX_UPDATES.query,
            variables: { audience: this.audience },
        });
    }

    /**
     * Listens, then takes the first snapshot. A list is loaded only when an inbox asks for it. When the
     * backend can't be reached, nothing is left running, as if alerts had not been tried.
     */
    private async connectAlerts(generation: number): Promise<void> {
        const { isFull } = this;
        const started = this.startAlerts();

        this.listenToInbox();
        try {
            await started;
        }
        catch (error) {
            this.stopIfEnded(generation);
            this.stopAlerts('loading');
            this.stopLive(INBOX_KEY);
            clearTimeout(this.capabilityTimer);
            this.isFull = isFull;
            throw error;
        }
    }

    /**
     * Ends with alerts ready or off, so nobody waits for alerts that don't come. The first snapshot also
     * tells whether the server's switch is on. When it fails, one look tells whether the backend has
     * alerts at all; if so, it is asked once more, and after that later, with the inbox working without
     * them. Fails only when the backend can't be reached.
     */
    private async startAlerts(): Promise<void> {
        const { generation } = this;
        const isSettled = () => generation !== this.generation || !this.hasStaffAlerts || !this.alertSync.failure;

        this.forgetAlertFailure();
        this.holdLists();
        this.lists.clear();
        this.alertState.reset('loading');
        await this.alertSync.start();
        if (isSettled()) {
            return;
        }

        const { failure } = this.alertSync;

        // A rejected request has had its look already, and its second try.
        if (!(failure instanceof SchemaMismatch)) {
            const isKnown = await this.recheckCapabilities();

            if (isSettled()) {
                return;
            }
            if (!isKnown) {
                throw isChatCancelled(failure) ? new LostAnswer('Chat request took too long.') : failure;
            }
            await this.alertSync.refresh();
            if (isSettled()) {
                return;
            }
        }
        this.loseAlerts(this.alertSync.failure);
    }

    /** Alerts failed: goes on without them. Asks for them again later, unless the failure is an answer (rejected, say). */
    private loseAlerts(error: unknown): void {
        this.turnOffAlerts();
        if (canPass(error)) {
            this.retryAlertsLater(error);
        }
    }

    /**
     * Not left to `capabilityTimer`: that one gives up after a few looks, and each of its looks would turn
     * alerts on, and so start the lists again, before knowing that they are answered. The waits go on
     * where the snapshot's own retries were.
     */
    private retryAlertsLater(error: unknown): void {
        clearTimeout(this.alertTimer);
        this.alertFailure = error;
        // `connect` does it once it is done.
        if (this.isReady) {
            this.alertFailures += 1;
            this.alertTimer = setTimeout(() => void this.retryAlerts(), snapshotRetryWait(ALERT_TRIES + this.alertFailures, retryAfterMs(error)));
        }
    }

    private forgetAlertFailure(): void {
        clearTimeout(this.alertTimer);
        this.alertFailure = undefined;
    }

    /**
     * Asks for alerts without using them, so the inbox stays as it is. Once they are answered with the switch
     * on, a look turns them on, and what is waiting or unread by then is the start, not news.
     */
    private async retryAlerts(): Promise<void> {
        const { generation } = this;
        const isOver = () => generation !== this.generation || this.hasStaffAlerts || this.isSignedOut;

        if (isOver()) {
            return;
        }
        this.alertFailure = undefined;
        try {
            const data = await this.requestOnce(GET_STAFF_ALERTS, this.alertInput(), false);

            // A look that fails is one more failure. One that says no is an answer.
            if (!isOver() && this.takeAlertPage(data) && !await this.look() && !isOver()) {
                this.retryAlertsLater(new LostAnswer('Chat could not say what it supports.'));
            }
        }
        catch (error) {
            this.noteSignedOut(error, generation);
            if (!isOver() && canPass(error)) {
                this.retryAlertsLater(error);
            }
        }
    }

    private alertInput(input: Parameters<StaffAlertSyncHooks['fetchPage']>[0] = {}) {
        return { input: { audience: this.audience, ...input }, capabilities: { audience: this.audience } };
    }

    /** The page, or nothing when the server's switch is off. */
    private takeAlertPage(data: ReturnType<NonNullable<typeof GET_STAFF_ALERTS['__types']>>) {
        const page = this.unwrap(data.chatV2StaffAlerts);

        // Someone else signed in here: the cookie is theirs by now, and so are these chats.
        if (page.viewerId !== this.me?.id) {
            this.dropUser();
            throw new ChatTransportError('signedOut');
        }

        return this.unwrapNullable(data.chatV2Capabilities)?.staffAlerts ? page : undefined;
    }

    /** The first page of a list waits for live updates, but not forever. */
    private holdLists(): void {
        let open = () => undefined as void;
        const opened = new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, LIVE_START_WAIT_MS);

            open = () => {
                clearTimeout(timer);
                resolve();
            };
        });

        this.inboxStart = { opened, open };
    }

    private stopAlerts(status: 'loading' | 'off' | 'signedOut'): void {
        this.alertSync.stop();
        this.inboxStart?.open();
        this.inboxStart = undefined;
        this.lists.clear();
        this.needsListRestart = false;
        this.alertState.reset(status);
    }

    /** The server's switch is off, or alerts can't be read: goes on like a backend without them, and looks again after a reconnect. */
    private turnOffAlerts(): void {
        this.isFull = false;
        this.hasStaffAlerts = false;
        this.capabilities = { ...this.capabilities, staffAlerts: false };
        this.changeAlertMode();
        this.live.forEach((listener, key) => this.restartIfOutdated(key, listener));
    }

    /** The backend gained or lost `staffAlerts` (a deploy, a rollback or its switch). */
    private changeAlertMode(): void {
        const { generation } = this;

        if (!this.hasStaffAlerts) {
            this.stopAlerts('off');
        }
        // Until then `connect` starts what the backend supports.
        if (!this.isReady) {
            return;
        }
        if (this.hasStaffAlerts) {
            void this.startAlerts().catch((error: unknown) => {
                if (generation === this.generation && this.hasStaffAlerts) {
                    this.loseAlerts(error);
                }
                // It only rejects when the app ended the session inside an event.
            }).catch(() => undefined);
        }
        else {
            void this.loadPlainInbox(generation).catch(() => undefined);
        }
        // Rows loaded the other way have no versions, or no previews.
        this.restartLists();
    }

    /** What `connect` loads for staff without alerts, with the chat already open. */
    private async loadPlainInbox(generation: number): Promise<void> {
        await this.refresh(INBOX_KEY);
        this.stopIfEnded(generation);

        const first = [...this.scopes.values()].find(scope => scope.remoteId);

        if (!this.mediaLoaded && first) {
            await this.loadStaffMedia(first, generation);
        }
    }

    private restartLists(): void {
        this.needsListRestart = this.hasStaffAlerts;
        this.emit({ type: 'conversations:restart' });
    }

    /**
     * The session is over: no request, timer or subscription is left, also in a hidden tab, until the
     * next `connect`. Only for a clear answer; a network error, 429 or 5xx never comes here.
     */
    private signOutStaff(generation = this.generation, isExpired = true): void {
        if (generation === this.signedOutGeneration) {
            return;
        }

        // Captured before disconnect/resetState can alter `hasStaffAlerts`.
        const alertStatus = isExpired && !this.hasStaffAlerts ? 'off' : 'signedOut';
        const stopped = this.generation + 1;

        this.signedOutGeneration = generation;
        this.disconnect();
        if (this.generation !== stopped) {
            return;
        }
        this.isSignedOut = true;
        this.alertState.reset(alertStatus);
        if (this.generation !== stopped) {
            return;
        }
        this.announce({ type: 'connection', status: 'failed' });
        if (isExpired && this.generation === stopped) {
            this.announce({ type: 'signedOut' });
        }
    }

    /** Another agent is signed in now: unlike after an expired session, nothing of this one stays, on screen either. */
    private dropUser(): void {
        const conversationIds = [...this.scopes.keys()];
        const { generation } = this;

        this.forget();
        // Told to the UI only, which keeps an open chat while it is on. The next `connect` turns it on again.
        this.capabilities = { ...this.capabilities, staffAlerts: false };
        this.emit({ type: 'conversation:removed', conversationIds });
        this.signOutStaff(generation, false);
    }

    /** `StaffAlertSync` is the only one that repeats this request. */
    private async fetchAlertPage(input: Parameters<StaffAlertSyncHooks['fetchPage']>[0], signal: AbortSignal) {
        if (!input.cursor) {
            this.snapshotRead = this.startRead();
        }

        const data = await untilAborted(this.request(() => this.hasStaffAlerts && GET_STAFF_ALERTS, this.alertInput(input), {
            once: true,
            signal,
            isCurrent: () => !signal.aborted,
        }), signal);

        const page = this.takeAlertPage(data);

        // Before anything of the page is used: with the switch off it can be out of date.
        if (!page) {
            this.turnOffAlerts();
            throw new ChatCancelledError('Staff alerts are switched off.');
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
        this.alertFailures = 0;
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
        // A subscription on its minimum brings no notices, so only a snapshot tells of the message.
        if (this.live.get(INBOX_KEY)?.refused) {
            this.alertSync.recheck(0);
        }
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
                }, generation);

                this.stopIfEnded(generation);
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
        const result = this.unwrap((await this.request(() => this.customerUnread && GET_CUSTOMER_UNREAD, { input: { audience: this.audience } })).chatV2CustomerUnread);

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

    /** Not to listeners added meanwhile: once one of them has switched the user, they are the next user's. */
    private announce(event: ChatEvent): void {
        const { generation } = this;

        for (const listener of [...this.listeners]) {
            if (generation !== this.generation) {
                return;
            }
            if (this.listeners.has(listener)) {
                listener(event);
            }
        }
    }

    /** `announce`, for work that goes on after it: fails as cancelled when the app ended the session inside a listener. */
    private emit(event: ChatEvent): void {
        const { generation } = this;

        this.announce(event);
        this.stopIfEnded(generation);
    }

    private resetState(): void {
        this.disconnect();
        this.account += 1;
        this.scopes.clear();
        this.cursors.clear();
        this.views.clear();
        this.mediaLoaded = false;
        this.messages.clear();
        this.sentClientIds.clear();
        this.capabilities = { ...CHAT_V2_CAPABILITIES };
        this.setFeatures(featuresFor(this.isStaff, true));
        this.isFull = true;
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

        const withReaders = this.hasStaffReaders ? withStaffReadersConversationField(withDoneAt) : withDoneAt;

        return this.hasStaffAlerts ? withStaffAlertConversationFields(withReaders) : withReaders;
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
            ...(this.isStaff && scope.staffReaders ? { staffReaders: scope.staffReaders.map(({ agentId, name, lastReadSequence }) => ({ id: agentId, name, lastReadSequence })) } : {}),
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

            const data = await this.request(() => this.hasWelcomeLinesFallback && GET_STAFF_WELCOME_LINES, { input: { audience: this.audience, orderId } });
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
    private reloadConversation(scope: Scope, withLines = true): Promise<void> {
        return this.runSingle(`conversation:${scope.key}`, () => this.refreshConversation(scope, undefined, withLines));
    }

    /** `withLines`: with no chat yet, also reads its welcome lines, unless someone else is about to. */
    private async refreshConversation(scope: Scope, isCurrent?: () => boolean, withLines = true): Promise<void> {
        // A late step for a chat of the user before: the one connected now has their own copy of it.
        if (!this.isOwnScope(scope)) {
            return;
        }

        const generation = this.generation;
        const read = this.startRead();
        const endRead = this.beginRead();

        try {
            const data = await this.request(() => (this.has1D ? GET_CONVERSATION_1D : GET_CONVERSATION), { input: this.scopeInput(scope) }, isCurrent ? { isCurrent } : {});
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
        if (withLines && !this.isLoadingFallback(scope)) {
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
        const page = await this.fetchConversations({ filter: 'ALL', limit: INBOX_PAGE }, generation);

        this.stopIfEnded(generation);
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

    private withMessageFields<TResult, TVariables>(operation: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
        return this.hasMessageSendKey ? withSendKeyMessageField(operation) : operation;
    }

    private async fetchPage(scope: Scope, limit: number, cursor?: string, isCurrent?: () => boolean): Promise<FetchedPage> {
        const data = await this.request(() => (this.has1C ? this.withMessageFields(GET_MESSAGES_1C) : GET_MESSAGES), {
            input: { audience: this.audience, conversationId: scope.remoteId!, limit, ...(cursor ? { cursor } : {}) },
        }, isCurrent ? { isCurrent } : {});
        const page = this.unwrap(data.chatV2Messages);
        const messages = page.items.map(item => this.toMessage(scope, item));
        const oldest = messages[0];

        if (oldest && page.nextCursor && this.isOwnScope(scope)) {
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
        // A quote never goes away, so one missing here only wasn't read.
        const replyTo = item.replyTo ? this.toReplyPreview(item.replyTo) : this.messages.get(item.id)?.replyTo;
        // Sent from here: it takes the place of its local copy, whatever became of the send's own answer.
        const clientId = isMine && item.sendKey ? this.sentClientIds.get(item.sendKey) : undefined;

        return {
            id: item.id,
            ...(clientId ? { clientId } : {}),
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
            ...(replyTo ? { replyTo } : {}),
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

    /** Answers can arrive out of order: an older message never replaces a newer one. */
    private noteLastMessage(scope: Scope, message: ChatMessage | undefined): void {
        if (message && !(scope.lastMessage && isAfter(scope.lastMessage.sequence, message.sequence))) {
            scope.lastMessage = message;
        }
    }

    private remember(message: ChatMessage): void {
        this.messages.set(message.id, message);
    }

    /** Up to 50 messages of one conversation by id. Ids that aren't in it are left out. */
    private async fetchByIds(scope: Scope, ids: string[]): Promise<ChatMessage[]> {
        if (!scope.remoteId || ids.length === 0) {
            return [];
        }

        const data = await this.request(() => this.has1C && this.withMessageFields(GET_MESSAGES_BY_IDS), {
            input: { audience: this.audience, conversationId: scope.remoteId, ids: ids.slice(0, BY_IDS_MAX) },
        });

        return this.unwrap(data.chatV2MessagesByIds).map(item => this.toMessage(scope, item));
    }

    /** A message changed in place (`MESSAGE_UPDATED`: its reactions): reload just it, if it's on screen. */
    private async refreshMessage(key: string, messageId: string): Promise<void> {
        const scope = this.scopes.get(key);
        const generation = this.generation;
        // Taken before the read: once the chat is left, its next opening loads newer copies itself.
        const view = this.viewOf(key);

        if (!scope?.remoteId || !view.shown.has(messageId)) {
            return;
        }

        try {
            const [message] = await this.fetchByIds(scope, [messageId]);

            if (message && generation === this.generation && this.views.get(key) === view) {
                this.remember(message);
                this.emit({ type: 'message:updated', message });
            }
        }
        catch {
            // The next refetch (focus, reconnect, another hint) brings it.
        }
    }

    /** Turns on what `features` has, and turns off the rest. */
    private setFeatures({ flags, capabilities }: ReturnType<typeof featuresFor>): void {
        const hadStaffAlerts = this.hasStaffAlerts;

        Object.assign(this, flags);
        this.capabilities = { ...this.capabilities, ...capabilities };
        if (!this.hasWelcomeLinesFallback) {
            this.dropFallbackWelcome();
        }

        const unreadListener = this.live.get(CUSTOMER_INBOX_KEY);

        if (unreadListener && !this.customerUnread) {
            this.stopLive(CUSTOMER_INBOX_KEY);
            // It was the one reconnecting, and never will.
            if (unreadListener.attempt > 0 && [...this.live.values()].every(listener => listener.attempt === 0)) {
                this.emit({ type: 'connection', status: 'connected' });
            }
        }
        if (hadStaffAlerts !== this.hasStaffAlerts) {
            this.changeAlertMode();
        }
    }

    /**
     * The backend rejected a request as unknown: asks what it supports. True when that is known now, so
     * asking again may help.
     *
     * When the backend can't tell, nothing known changes. Only a chat that can't start without an answer
     * (a read, before `connect` is done and before any look has succeeded in this session) goes on with
     * what every backend has; a later look turns the rest on. After that, messages are still read without
     * their send key, and a chat without its readers: it must load whether or not the newest field is there.
     */
    private async learnFromRejection(isRead: boolean, query: string): Promise<boolean> {
        const { generation } = this;

        if (await this.recheckCapabilities()) {
            return true;
        }
        if (!isRead || generation !== this.generation) {
            return false;
        }
        if (this.isReady || this.hasLooked) {
            const asksSendKey = query.includes(' sendKey ');
            const asksReaders = query.includes(' staffReaders ');

            this.hasMessageSendKey &&= !asksSendKey;
            this.hasStaffReaders &&= !asksReaders;

            return asksSendKey || asksReaders;
        }
        this.setFeatures(featuresFor(this.isStaff, false));

        return true;
    }

    /**
     * A look at the start, after a reconnect or after a failed look. Its success also gives subscriptions
     * on their minimum the full document again. One that a rejection caused doesn't: during a deploy the
     * full document, its rejection and the next look could keep each other going.
     */
    private async look(): Promise<boolean> {
        const isKnown = await this.recheckCapabilities();

        if (isKnown) {
            this.live.forEach((listener, key) => {
                listener.refused = undefined;
                this.restartIfOutdated(key, listener);
            });
        }

        return isKnown;
    }

    /** One look at a time, shared by everyone who needs it. False when it failed or its session is over. Never rejects. */
    private recheckCapabilities(): Promise<boolean> {
        if (this.capabilityRecheck) {
            return this.capabilityRecheck;
        }

        // It only rejects when the app ended the session inside an event.
        const recheck = this.loadChatCapabilities().catch(() => false).finally(() => {
            // A new session may have its own by now.
            if (this.capabilityRecheck === recheck) {
                this.capabilityRecheck = undefined;
            }
        });

        this.capabilityRecheck = recheck;

        return recheck;
    }

    /**
     * Asks what the backend supports. Each release added fields and flags that an older backend rejects, so
     * this goes down `CAPABILITY_QUERIES` to the first it knows; one that knows none is from before 1C.
     * The answer replaces everything at once, and only for the session that asked. When the backend
     * can't tell (busy, no answer), nothing known changes and it is asked again later.
     */
    private async loadChatCapabilities(): Promise<boolean> {
        const { generation, isStaff } = this;
        const isCurrent = () => generation === this.generation;
        const found = featuresFor(isStaff, false);

        for (const { query } of CAPABILITY_QUERIES.filter(({ isStaffOnly }) => isStaff || !isStaffOnly)) {
            try {
                const data = await this.request(query, { input: { audience: this.audience } }, { isCurrent });
                const result = this.unwrapNullable(data.chatV2Capabilities);
                const emojis = result?.reactionEmojis ?? [];

                // A flag this query didn't ask for is missing, so it counts as off.
                found.flags = {
                    has1C: true,
                    has1D: query !== GET_CAPABILITIES,
                    hasFollowerNames: !!result?.followerNames,
                    hasCustomerId: isStaff && !!result?.customerId,
                    hasDoneAt: isStaff && !!result?.doneAt,
                    hasStaffReaders: isStaff && !!result?.staffReaders,
                    hasWelcomeLines: !!result?.welcomeLines,
                    hasWelcomeLinesFallback: !!result?.welcomeLinesFallback,
                    hasStaffAlerts: isStaff && !!result?.staffAlerts,
                    hasMessageSendKey: !!result?.messageSendKey,
                    staffStart: isStaff && !!result?.staffStart,
                    customerUnread: !isStaff && !!result?.customerUnread,
                    orderSearch: isStaff && !!result?.inboxOrderSearch,
                };
                found.capabilities = {
                    reply: !!result?.reply,
                    reactions: !!result?.reactions && emojis.length > 0,
                    reactionEmojis: emojis,
                    conversationSearch: isStaff && !!result?.inboxSearch,
                    ...(isStaff ? { staffAlerts: !!result?.staffAlerts } : {}),
                };
                break;
            }
            catch (error) {
                if (!isCurrent()) {
                    return false;
                }
                // Only a rejected query tells an older backend. Any other failure tells nothing.
                if (!(error instanceof SchemaMismatch)) {
                    this.missCapabilities(error);

                    return false;
                }
            }
        }
        if (!isCurrent()) {
            return false;
        }

        const hasGained = Object.entries(found.flags).some(([flag, isOn]) => isOn && !this[flag as keyof typeof found.flags]);

        this.isFull = JSON.stringify(found) === JSON.stringify(featuresFor(isStaff, true));
        this.hasLooked = true;
        this.capabilityRetries = 0;
        clearTimeout(this.capabilityTimer);
        this.setFeatures(found);
        this.live.forEach((listener, key) => this.restartIfOutdated(key, listener));
        if (hasGained) {
            this.catchUpWithFeatures();
        }

        return true;
    }

    /** Keeps what is known, and looks again after a while. After `CAPABILITY_RETRIES` only a reconnect does. */
    private missCapabilities(error: unknown): void {
        const reason = getFailureReason(error);

        this.isFull = false;
        clearTimeout(this.capabilityTimer);
        // Any other reason (signed out, chat switched off) doesn't pass on its own.
        if ((reason !== 'temporary' && reason !== 'rateLimited') || this.capabilityRetries >= CAPABILITY_RETRIES) {
            return;
        }

        const backoff = Math.min(RETRY_MAX_MS, CAPABILITY_RETRY_BASE_MS * 2 ** this.capabilityRetries);

        this.capabilityRetries += 1;
        this.capabilityTimer = setTimeout(() => void this.look(), backoff / 2 + Math.random() * (backoff / 2));
    }

    /** A look turned something on: starts what `connect` would have started, and reloads what is on screen. */
    private catchUpWithFeatures(): void {
        if (!this.isReady) {
            this.isBehind = true;

            return;
        }
        // Alerts that have only started load their lists themselves, once live updates are there.
        const isStartingAlerts = this.hasStaffAlerts && this.alertState.getSnapshot().status === 'loading';

        [...this.live.keys()].filter(key => key !== INBOX_KEY || !isStartingAlerts).forEach(key => void this.refresh(key));
        if (!this.live.has(CUSTOMER_INBOX_KEY)) {
            this.followCustomerInbox();
        }
        this.saveLocales(true);

        const inbox = this.live.get(INBOX_KEY);

        // Otherwise the inbox renews them itself, once it listens.
        if (!inbox?.run || !inbox.isCatchingUp) {
            this.renewFallbackWelcome();
        }
        this.scopes.forEach((scope) => {
            if (!scope.remoteId && this.watchers.get(scope.key)) {
                void this.reloadConversation(scope, false);
            }
        });
    }

    private isApiOrigin(url: string): boolean {
        try {
            return new URL(url, this.options.apiOrigin).origin === new URL(this.options.apiOrigin).origin;
        }
        catch {
            return false;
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
            on: {
                closed: () => {
                    if (this.ws === ws) {
                        this.alertSync.lost();
                        // It subscribes again by itself, and then each says READY once more.
                        this.live.forEach((listener) => {
                            listener.isCatchingUp = true;
                        });
                    }
                },
            },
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
        this.listen(scope.key, {
            document: () => (this.has1C ? CONVERSATION_UPDATES_1C : CONVERSATION_UPDATES).query,
            minimum: CONVERSATION_UPDATES.query,
            variables: { input: { audience: this.audience, conversationId: remoteId } },
        });
    }

    /** Keeps a hint subscription open for `key` until `stopLive`, reconnecting with backoff. */
    private listen(key: string, subscription: Pick<LiveListener, 'document' | 'minimum' | 'variables'>): void {
        if (this.live.has(key)) {
            return;
        }

        const listener: LiveListener = { ...subscription, stopped: false, attempt: 0, isChecked: true, isCatchingUp: true };

        this.live.set(key, listener);
        this.startLive(key, listener);
    }

    /** Subscribes again when the backend supports another document by now. */
    private restartIfOutdated(key: string, listener: LiveListener): void {
        if (!listener.run || liveQuery(listener) === listener.query) {
            return;
        }

        const { dispose } = listener;

        // Forgotten first, so closing it isn't taken for a failure.
        listener.run = undefined;
        dispose?.();
        listener.isChecked = true;
        this.startLive(key, listener);
    }

    private startLive(key: string, listener: LiveListener): void {
        if (listener.stopped) {
            return;
        }

        const run = {};
        const query = liveQuery(listener);

        listener.isCatchingUp = true;
        const fail = (error: unknown) => this.failLive(key, listener, run, error);

        listener.run = run;
        listener.query = query;
        listener.dispose = this.getWs().subscribe<Record<string, ChatV2Signal>>({ query, variables: listener.variables }, {
            next: ({ data, errors }) => {
                if (listener.stopped || listener.run !== run) {
                    return;
                }

                const [firstError] = (errors ?? []) as GraphQLErrorShape[];

                if (firstError) {
                    fail(toLiveError(firstError));

                    return;
                }

                const signal = data ? Object.values(data)[0] : undefined;

                if (signal?.kind === 'LISTENER_READY') {
                    // It only rejects when the app ended the session inside an event.
                    void this.onLiveReady(key, listener, run).catch(() => undefined);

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
                // The other side or a colleague read, or the customer showed the chat in another language: reload the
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
                else if (this.isStaff && isCloseCode(error, UNAUTHORIZED)) {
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
    private async onLiveReady(key: string, listener: LiveListener, run: object): Promise<void> {
        const { isChecked } = listener;
        const isBack = !isChecked || listener.attempt > 0;

        listener.isCatchingUp = true;
        listener.attempt = 0;
        listener.isChecked = false;
        // Staff listen before `connect` knows whether chat is there at all: it says so itself.
        if (key !== INBOX_KEY || this.isReady) {
            this.emit({ type: 'connection', status: 'connected' });
        }
        if (listener.stopped) {
            return;
        }
        // Back after a dropped connection: a backend that lacked something may have it by now (a deploy),
        // so ask before the catch-up refetch. A rollback shows by itself: that refetch is rejected.
        if (!isChecked) {
            if (!this.isFull || listener.refused) {
                await this.look();
            }
            if (listener.stopped) {
                return;
            }
            if (listener.run === run) {
                this.restartIfOutdated(key, listener);
            }
            // The new subscription's own READY takes the snapshot.
            if (key === INBOX_KEY && this.hasStaffAlerts && listener.run !== run) {
                return;
            }
        }
        if (isBack) {
            this.saveLocales(true);
        }
        // A look has replaced this subscription: the new one's READY catches up on the welcome lines.
        if (listener.run === run) {
            listener.isCatchingUp = false;
        }
        if (key === INBOX_KEY) {
            if (!listener.isCatchingUp) {
                this.renewFallbackWelcome();
            }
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
    private failLive(key: string, listener: LiveListener, run: object, error: unknown): void {
        if (listener.stopped || listener.run !== run) {
            return;
        }

        const reason = getFailureReason(error) ?? 'temporary';
        const dispose = listener.dispose;

        if (reason === 'signedOut' && this.isStaff) {
            this.signOutStaff();

            return;
        }
        if (key === INBOX_KEY) {
            this.alertSync.lost();
            if (!this.isReady) {
                // `connect` waits for the first snapshot, which needn't wait for this subscription any more.
                this.alertSync.recheck(0);
            }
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
        const isFinal = reason === 'signedOut' || reason === 'orderUnavailable' || reason === 'chatUnavailable';

        if (isFinal) {
            this.stopLive(key);
        }
        else {
            // Before the event, so a session that the app ends inside it takes the timer along.
            listener.timer = setTimeout(() => void this.restartLive(key, listener, error instanceof SchemaMismatch), jitteredWait(listener.attempt));
            listener.attempt += 1;
        }
        if (key === INBOX_KEY && !this.isReady) {
            return;
        }
        // Replace any "Reconnecting…" a stopped listener showed with a state that says what happened.
        this.announce({ type: 'connection', status: isFinal ? ({ chatUnavailable: 'unavailable', signedOut: 'failed', orderUnavailable: 'connected' } as const)[reason] : 'reconnecting' });
    }

    /**
     * Starts a failed subscription again. When the backend didn't know its document, a look tells which one
     * it does. If it can't (it fails, or the socket is on another version than the look), this
     * subscription alone goes on with its minimum, and doesn't look again until it is back.
     */
    private async restartLive(key: string, listener: LiveListener, isRejected: boolean): Promise<void> {
        const { query } = listener;

        listener.timer = undefined;
        if (isRejected) {
            // Unless another look has changed the document since, or one was already no help.
            if (query === listener.document() && query !== listener.refused) {
                await this.recheckCapabilities();
                if (query === listener.document()) {
                    listener.refused = query;
                }
            }
            listener.isChecked = true;
        }
        this.startLive(key, listener);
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
        const isCurrent = () => generation === this.generation;

        if (!view.isLoaded) {
            await this.refreshConversation(scope, isCurrent);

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
            const page: FetchedPage = await this.fetchPage(scope, LIVE_PAGE, cursor, isCurrent);
            const { messages, nextCursor } = page;

            if (!isCurrent() || this.views.get(key) !== view) {
                return;
            }

            // A lost MESSAGE_UPDATED hint, or a message first read without its quote or send key.
            messages.forEach((message) => {
                const previous = this.messages.get(message.id);

                if (shown.has(message.id) && previous && isUpdated(previous, message)) {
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
        this.noteLastMessage(scope, latest);
        await this.refreshConversation(scope, isCurrent);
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

        const sequence = scope.lastMessage?.sequence;
        const tries = this.threadTries.get(key);
        const count = tries && tries.sequence === sequence ? tries.count : 0;

        if (!sequence || !this.hasStaffAlerts || this.threadChecks.has(key) || !isBehind() || count >= THREAD_CHECK_TRIES) {
            return;
        }
        this.threadChecks.set(key, setTimeout(() => {
            this.threadChecks.delete(key);
            if (this.refreshing.get(key)?.running) {
                this.checkThread(scope);
            }
            else if (isBehind()) {
                // Its notice can be lost as well, and once shown the message is read: the alerts come first.
                const { generation } = this;

                this.threadTries.set(key, { sequence, count: count + 1 });
                void this.alertSync.refresh().then(() => generation === this.generation && isBehind() ? this.refresh(key) : undefined);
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
     * (`attempt` 0 is the first) and before re-checking what the backend supports; `false` cancels the
     * operation without sending anything more. So does another user connecting meanwhile. Each try has
     * `REQUEST_TIMEOUT_MS`; running out of time counts as a lost request. A write with a send key
     * (`hasSendKey`) that got no answer is sent once more, unless its session ended: the backend knows the
     * key, so it answers for a message it had saved and never saves it twice.
     *
     * Give a function for an operation that depends on what the backend supports: it is asked on every
     * try, and a falsy answer means the backend doesn't have it. When the backend rejects the operation as
     * unknown, that is looked up and the operation is sent once more. A write rejected again fails. A read
     * rejected again (a deploy under way) counts as failed for a passing reason, so it gets the tries of
     * any read, each with one look at most.
     *
     * `once`: the caller repeats a failed read on its own terms. `signal` stops the request itself.
     */
    private async request<TResult, TVariables>(
        operation: ChatV2Operation<TResult, TVariables> | (() => ChatV2Operation<TResult, TVariables> | false),
        variables: TVariables,
        { write = false, idempotent = false, hasSendKey = false, once = false, isCurrent, signal }: {
            write?: boolean;
            idempotent?: boolean;
            hasSendKey?: boolean;
            once?: boolean;
            isCurrent?: (attempt: number) => boolean;
            signal?: AbortSignal;
        } = {},
    ): Promise<TResult> {
        const isWrite = write || idempotent;
        const { generation, account } = this;
        // A write that was sent may have been saved, so its answer still counts for the same user.
        const stopIfLate = () => (isWrite ? this.stopIfOtherUser(account) : this.stopIfLate(generation, account));
        const stopIfOver = (attempt: number) => {
            if (isCurrent && !isCurrent(attempt)) {
                throw new ChatCancelledError('No longer needed.');
            }
            stopIfLate();
            // For staff nothing is asked for a session that is over. `connect` starts the next one.
            if (this.isStaff && this.isSignedOut) {
                throw new ChatTransportError('signedOut');
            }
        };
        const pick = () => {
            const picked = typeof operation === 'function' ? operation() : operation;

            return picked && this.withConversationFields(picked);
        };
        let rechecked = false;

        for (let attempt = 0; ; attempt++) {
            stopIfOver(attempt);

            const current = pick();

            if (!current) {
                throw new SchemaMismatch('The backend does not have this.');
            }
            try {
                const data = await this.requestOnce(current, variables, isWrite, { signal });

                stopIfLate();

                return data;
            }
            catch (error) {
                this.noteSignedOut(error, generation);
                const isRejected = error instanceof SchemaMismatch && !isCapabilityProbe(current);

                // A rejected query ran nothing, so a write may be sent again too.
                if (isRejected && !rechecked) {
                    rechecked = true;
                    stopIfOver(attempt);

                    const next = pick();
                    // Another request's look may have found out while this one was on its way.
                    const isKnown = !next || next.query !== current.query;

                    // Its session is over: looking is up to the next one.
                    if (generation !== this.generation || !(isKnown || await this.learnFromRejection(!isWrite, current.query))) {
                        throw error;
                    }
                    attempt -= 1;
                    continue;
                }
                if (hasSendKey && error instanceof LostAnswer && generation === this.generation && !this.isSignedOut && (!isCurrent || isCurrent(attempt))) {
                    const data = await this.requestOnce(current, variables, isWrite, { limitMs: SEND_REPEAT_TIMEOUT_MS }).catch((repeatError: unknown) => {
                        this.noteSignedOut(repeatError, generation);
                        // Not the repeat's own reason (a quota, say): the message may still be saved.
                        throw error;
                    });

                    this.stopIfOtherUser(account);

                    return data;
                }
                if (once || (write && !idempotent) || attempt + 1 >= READ_ATTEMPTS || !(isPassingFailure(error) || (isRejected && !isWrite && generation === this.generation))) {
                    throw error;
                }
                // Only a rejected read gets here with it set by this try: the next one may look again.
                rechecked &&= !isRejected;
                await this.sleep(jitteredWait(attempt + 1));
            }
        }
    }

    /** Remembers that the session is over, unless the answer belongs to an earlier one. */
    private noteSignedOut(error: unknown, generation: number): void {
        if (generation === this.generation && getFailureReason(error) === 'signedOut') {
            this.isSignedOut = true;
            if (this.isStaff) {
                this.signOutStaff(generation);
            }
        }
    }

    private async requestOnce<TResult, TVariables>(
        operation: ChatV2Operation<TResult, TVariables>,
        variables: TVariables,
        write: boolean,
        { limitMs = REQUEST_TIMEOUT_MS, signal: outer }: { limitMs?: number; signal?: AbortSignal | undefined } = {},
    ): Promise<TResult> {
        let payload: { data?: TResult | null; errors?: GraphQLErrorShape[] };
        let retryAfter: number | undefined;
        const fail = (error: ChatTransportError): never => {
            throw retryAfter ? Object.assign(error, { retryAfter }) : error;
        };

        try {
            payload = await withinTimeLimit(async (signal) => {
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
                    signal,
                    body: JSON.stringify({ query: operation.query, operationName: operation.name, variables }),
                });

                retryAfter = parseRetryAfter(response.headers?.get('Retry-After'));

                return await response.json() as typeof payload;
            }, limitMs, outer);
        }
        catch (error) {
            // Something did answer, but not chat: a proxy's error page, say.
            if (error instanceof SyntaxError) {
                return fail(new PassingFailure('Chat answer could not be read.'));
            }
            throw new LostAnswer('Chat request did not complete.');
        }

        const [firstError] = payload.errors ?? [];

        if (firstError) {
            const code = String(firstError.extensions?.code ?? '');

            // INDETERMINATE_COMMIT: a write whose outcome is unknown. Only idempotent writes repeat it.
            if (code === 'RETRYABLE_DEPENDENCY') {
                return fail(new BusyRefusal(firstError.message ?? 'Chat is busy.'));
            }
            if (code === 'INDETERMINATE_COMMIT' || code === '503') {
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
