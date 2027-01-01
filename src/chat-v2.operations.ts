/**
 * The Chat v2 GraphQL operations this package sends, with their variable and result types.
 *
 * Written by hand so the package doesn't depend on either app's generated schema. Keep each type
 * in step with its document, and run `pnpm check:schema <graphql url>` against a backend to check
 * every document still validates. Backend reference: cnlgaming-be
 * docs/specs/chat-v2/fe-integration-guide.md.
 */

/** A GraphQL document with its variables and result, so `request` is typed end to end. */
export interface ChatV2Operation<TResult, TVariables> {
    name: string;
    query: string;
    /** Type-only marker. Never set at runtime. */
    readonly __types?: (variables: TVariables) => TResult;
}

function operation<TResult, TVariables>(name: string, query: string): ChatV2Operation<TResult, TVariables> {
    return { name, query: query.trim() };
}

export const CHAT_V2_AUDIENCE = { CUSTOMER: 'CUSTOMER', STAFF: 'STAFF' } as const;
export type ChatV2Audience = typeof CHAT_V2_AUDIENCE[keyof typeof CHAT_V2_AUDIENCE];

export type ChatV2Channel = 'GENERAL' | 'ORDER';
export type ChatV2AuthorKind = 'AGENT' | 'CUSTOMER' | 'SYSTEM';
export type ChatV2SendResultKind = 'CREATED' | 'REPLAYED' | 'CONTENT_REMOVED';
export type ChatV2SignalKind = 'LISTENER_READY' | 'MESSAGE' | 'MESSAGE_UPDATED' | 'READ_STATE' | 'PEER_READ' | 'CUSTOMER_LOCALE' | 'DONE' | 'FOLLOW' | 'INBOX' | 'NEW_NOTICE';
export type ChatV2InboxFilter = 'ALL' | 'FOLLOWING';
export type ChatV2DoneResultKind = 'COMPLETED' | 'REPLAYED' | 'UNCHANGED';
export type ChatV2ImageFormat = 'JPEG' | 'PNG' | 'WEBP';
export type ChatV2AttachmentKind = 'IMAGE' | 'LEGACY_FILE';

/** Every Chat v2 query and mutation answers in this envelope. */
export interface ChatV2Response<T> {
    success: boolean;
    message?: string | null;
    result?: T | null;
}

/** `conversationId` once the conversation exists; `channel` (+ `orderId`) before that. Never both. */
export interface ChatV2ScopeInput {
    audience: ChatV2Audience;
    channel?: ChatV2Channel;
    conversationId?: string;
    orderId?: string;
}

export interface ChatV2StaffConversationInput {
    audience: ChatV2Audience;
    channel: ChatV2Channel;
    orderId?: string;
    customerId?: string;
}

export interface ChatV2PageInput {
    audience: ChatV2Audience;
    filter?: ChatV2InboxFilter;
    limit?: number;
    cursor?: string;
    /** Release 1D. */
    channel?: ChatV2Channel;
    /** Staff inbox: an Order code or email. Release 1D also matches the start of either, or part of a name. */
    search?: string;
}

export interface ChatV2Conversation {
    id: string;
    channel: ChatV2Channel;
    orderId?: string | null;
    latestMessageSequence: string;
    lastMessageAt?: string | null;
    /** An empty string when nothing has been read yet. */
    lastReadSequence: string;
    unreadCount: number;
    unreadCountCapped: boolean;
    /** Marked done, and no customer message since. A customer message clears it. */
    done: boolean;
    doneRevision: number;
    /** Sequence of the last message the most recent Done covered. */
    doneThroughSequence?: string | null;
    /** Staff only: when the most recent Done was saved. Not asked for on a backend known to lack it. */
    doneAt?: string | null;
    /** Staff viewers get followers (excluding the viewer) in first-reply order; customers get names in GENERAL (`[]` when none) and `null` in ORDER. */
    followerNames?: string[] | null;
    /** Whether the viewer follows this conversation. */
    following?: boolean | null;
    markDoneAvailable: boolean;
    /** Release 1D: how far the other side has read. Empty when they have read nothing. */
    peerLastReadSequence?: string | null;
    /** Staff only, asked for where one chat is read: the other agents who have read it. Not asked for on a backend known to lack it. */
    staffReaders?: ChatV2StaffReader[] | null;
    /** Release 1D, staff only. */
    customerName?: string | null;
    /** Release 1D, staff only. */
    orderCode?: string | null;
    /** Staff only: the customer's user id. Not asked for on a backend known to lack it. */
    customerId?: string | null;
    /** Staff only: the welcome lines in the customer's language. Not asked for on a backend known to lack them. */
    welcomeLines?: string[] | null;
    /** `followVersion` and the fields below: staff only, asked for only when `capabilities.staffAlerts` is true. Orders `following`. */
    followVersion?: number | null;
    /** This agent's unread customer messages. `null` when they were never notified. */
    agentUnreadCount?: number | null;
    /** Orders `agentUnreadCount`. */
    agentUnreadVersion?: number | null;
    /** Goes up with every message, Done and follow. Orders everything else on the conversation. */
    revision?: number | null;
    /** `null` when no customer message waits for an answer. */
    alert?: ChatV2Alert | null;
    lastMessage?: ChatV2LastMessage | null;
}

/** Another agent who has read the chat, and how far. */
export interface ChatV2StaffReader {
    agentId: string;
    name: string;
    lastReadSequence: string;
}

/** An unanswered customer message that the team is reminded of. */
export interface ChatV2Alert {
    /** When the first unanswered message was sent. */
    waitingSince: string;
    isNewSession: boolean;
}

export interface ChatV2LastMessage {
    id: string;
    kind: ChatV2AuthorKind;
    sequence: string;
    sentAt: string;
    /** `null`: this agent may not read it, or it has no text. */
    preview?: string | null;
    hasAttachment: boolean;
}

export interface ChatV2Attachment {
    id: string;
    kind?: ChatV2AttachmentKind | null;
    fileName?: string | null;
    available?: boolean | null;
    byteSize?: number | null;
    format?: ChatV2ImageFormat | null;
    width?: number | null;
    height?: number | null;
    mime?: string | null;
    /** Backend-relative and protected: read it with the session cookie. */
    originalUrl?: string | null;
}

export interface ChatV2Message {
    id: string;
    authorId: string;
    authorName?: string | null;
    kind: ChatV2AuthorKind;
    sequence: string;
    sentAt: string;
    contentFormat: string;
    body: string;
    attachments: ChatV2Attachment[];
    /** Release 1C. Missing when read with the pre-1C fields. */
    replyTo?: ChatV2ReplyPreview | null;
    /** Release 1C. Missing when read with the pre-1C fields. */
    reactions?: ChatV2Reaction[];
    /** The key it was sent with. Null unless I wrote it. Missing on older backends. */
    sendKey?: string | null;
}

/** The quoted message, resolved when read. Only `messageId` is set once the original is gone. */
export interface ChatV2ReplyPreview {
    messageId: string;
    available: boolean;
    sequence?: string | null;
    authorName?: string | null;
    kind?: ChatV2AuthorKind | null;
    /** At most 200 code points, no ellipsis. Empty for an image-only original. */
    body?: string | null;
    attachmentCount: number;
}

/** One emoji on one message: reactors by display name, never by id. */
export interface ChatV2Reaction {
    emoji: string;
    count: number;
    mine: boolean;
    names: string[];
}

export interface ChatV2Capabilities {
    reply: boolean;
    reactions: boolean;
    reactionEmojis: string[];
    /** Release 1D. Missing when read with the 1C fields. */
    staffStart?: boolean;
    inboxSearch?: boolean;
    readReceipts?: boolean;
    customerUnread?: boolean;
    /** Backend supports `followerNames` on conversations. */
    followerNames?: boolean;
    /** Staff: backend has `chatV2InboxOrderSearch`. Missing on older backends. */
    inboxOrderSearch?: boolean;
    /** Staff conversations carry `customerId`. Missing on older backends. */
    customerId?: boolean;
    /** Customers set the chat's locale; staff conversations carry `welcomeLines`. Missing on older backends. */
    welcomeLines?: boolean;
    /**
     * Customers record their language without a chat; staff read an Order with no chat with
     * `chatV2StaffWelcomeLines` and get `CUSTOMER_LOCALE` with `customerId` on the inbox. Missing on older backends.
     */
    welcomeLinesFallback?: boolean;
    /** Staff conversations carry `doneAt`. Missing on older backends. */
    doneAt?: boolean;
    /** Staff: signals carry the new values, and `chatV2StaffAlerts` answers what waits and is unread. Missing on older backends. */
    staffAlerts?: boolean;
    /** Messages carry `sendKey`. Missing on older backends. */
    messageSendKey?: boolean;
    /** Staff conversations carry `staffReaders`, and staff get `PEER_READ` when a colleague reads. Missing on older backends. */
    staffReaders?: boolean;
}

/** Staff: a chat with an unanswered customer message. */
export interface ChatV2WaitingChat {
    conversationId: string;
    channel: ChatV2Channel;
    orderId?: string | null;
    orderCode?: string | null;
    customerName?: string | null;
    waitingSince: string;
    isNewSession: boolean;
    revision: number;
}

/** Staff: a chat with messages this agent was notified of and has not read. */
export interface ChatV2UnreadChat {
    conversationId: string;
    channel: ChatV2Channel;
    orderId?: string | null;
    orderCode?: string | null;
    customerName?: string | null;
    count: number;
    version: number;
    lastSequence: string;
    /** The newest message that may chime. `null` when none may. */
    audibleSequence?: string | null;
}

/** One page of `chatV2StaffAlerts`. `changed`, `tooManyChanged` and `watermark` count on the first page only. */
export interface ChatV2StaffAlertsPage {
    waiting: ChatV2WaitingChat[];
    unread: ChatV2UnreadChat[];
    /** Conversations changed since `since`. Empty without it. */
    changed: ChatV2Conversation[];
    tooManyChanged: boolean;
    nextCursor?: string | null;
    /** Sent back as the next `since`. */
    watermark: string;
    serverTime: string;
    /** The agent this answer was made for. */
    viewerId: string;
}

/** Staff: Order search over every Order, with or without a chat. */
export interface ChatV2InboxOrderSearchInput {
    audience: ChatV2Audience;
    /** Trimmed; 1-2 characters answer an empty page. */
    search: string;
    /** Opaque, from the previous page. Not interchangeable with a `chatV2Conversations` cursor. */
    cursor?: string;
    /** 1-50. */
    limit?: number;
    filter?: ChatV2InboxFilter;
}

/** One Order: its chat (`null` before anyone writes, or empty with `latestMessageSequence: ""`). */
export interface ChatV2InboxOrderSearchRow {
    orderId: string;
    orderCode?: string | null;
    customerId?: string | null;
    customerName?: string | null;
    conversation?: ChatV2Conversation | null;
}

export interface ChatV2InboxOrderSearchPage {
    items: ChatV2InboxOrderSearchRow[];
    nextCursor?: string | null;
}

/** Release 1D: the customer's unread messages over all their chats. */
export interface ChatV2CustomerUnread {
    unreadCount: number;
    unreadCountCapped: boolean;
    items: Array<{
        conversationId: string;
        channel: ChatV2Channel;
        orderId?: string | null;
        orderCode?: string | null;
        unreadCount: number;
    }>;
}

export interface ChatV2Signal {
    kind: ChatV2SignalKind;
    conversationId?: string | null;
    /** A notice's `READ_STATE`: what this agent read through, or `null` when a reply or Done cleared it. */
    sequence?: string | null;
    /** `MESSAGE` and `MESSAGE_UPDATED`: the message concerned. */
    messageId?: string | null;
    /** `CUSTOMER_LOCALE` on the staff inbox: the customer whose language changed. */
    customerId?: string | null;
    /** The fields below are asked for only when `capabilities.staffAlerts` is true. `INBOX`: without it the signal only means "reload". */
    revision?: number | null;
    channel?: ChatV2Channel | null;
    orderId?: string | null;
    orderCode?: string | null;
    customerName?: string | null;
    done?: boolean | null;
    /** Messages since the last Done, an agent's too: Mark done has something to close. */
    hasOpenWork?: boolean | null;
    /** `INBOX`: when the most recent Done was saved. Kept after the chat opens again. */
    doneAt?: string | null;
    alert?: ChatV2Alert | null;
    lastMessage?: ChatV2LastMessage | null;
    /** `FOLLOW`. */
    following?: boolean | null;
    followVersion?: number | null;
    /** `NEW_NOTICE` and the notice's `READ_STATE`. */
    unreadCount?: number | null;
    unreadVersion?: number | null;
    arrival?: ChatV2Arrival | null;
}

/** The customer messages one `NEW_NOTICE` stands for. */
export interface ChatV2Arrival {
    sequence: string;
    /** The newest of them that may chime. `null` when all are quiet. */
    audibleSequence?: string | null;
    preview?: string | null;
}

const CONVERSATION_FIELDS = 'id channel orderId latestMessageSequence lastMessageAt lastReadSequence unreadCount unreadCountCapped done doneRevision doneThroughSequence markDoneAvailable';
/** Release 1D (read receipts, names, staff start, search). A backend without it rejects these fields. */
/**
 * Follower conversation fields, added to conversation queries unless the backend is known to lack
 * them (`capabilities.followerNames`).
 */
const FOLLOWER_CONVERSATION_FIELDS = 'followerNames following';

/** The same operation with the follower conversation fields after `doneThroughSequence`. */
export function withFollowerConversationFields<TResult, TVariables>(op: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
    return op.query.includes('doneThroughSequence')
        ? { name: op.name, query: op.query.replaceAll('doneThroughSequence', `doneThroughSequence ${FOLLOWER_CONVERSATION_FIELDS}`) }
        : op;
}

/** Added to staff conversation queries unless the backend is known to lack it (`capabilities.customerId`). */
export function withCustomerIdConversationField<TResult, TVariables>(op: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
    return op.query.includes('doneThroughSequence')
        ? { name: op.name, query: op.query.replaceAll('doneThroughSequence', 'doneThroughSequence customerId') }
        : op;
}

/** Added to staff conversation queries unless the backend is known to lack it (`capabilities.doneAt`). */
export function withDoneAtConversationField<TResult, TVariables>(op: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
    return op.query.includes('doneThroughSequence')
        ? { name: op.name, query: op.query.replaceAll('doneThroughSequence', 'doneThroughSequence doneAt') }
        : op;
}

/**
 * Added where staff read one chat (never to lists: the backend looks its readers up chat by chat), unless the
 * backend is known to lack it (`capabilities.staffReaders`).
 */
export function withStaffReadersConversationField<TResult, TVariables>(op: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
    return op.name === GET_CONVERSATION_1D.name || op.name === GET_STAFF_CONVERSATION.name
        ? { name: op.name, query: op.query.replaceAll('doneThroughSequence', 'doneThroughSequence staffReaders { agentId name lastReadSequence }') }
        : op;
}

const ALERT_FIELDS = 'waitingSince isNewSession';
const LAST_MESSAGE_FIELDS = 'id kind sequence sentAt preview hasAttachment';
const STAFF_ALERT_CONVERSATION_FIELDS = `agentUnreadCount agentUnreadVersion followVersion revision alert { ${ALERT_FIELDS} } lastMessage { ${LAST_MESSAGE_FIELDS} }`;

/**
 * Used for conversation queries only when the backend advertises `capabilities.staffAlerts`: the
 * versioned fields, in place of `unreadCount`, which the backend counts message by message.
 */
export function withStaffAlertConversationFields<TResult, TVariables>(op: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
    return op.query.includes('doneThroughSequence')
        ? {
                name: op.name,
                query: op.query
                    .replaceAll('unreadCount unreadCountCapped ', '')
                    .replaceAll('doneThroughSequence', `doneThroughSequence ${STAFF_ALERT_CONVERSATION_FIELDS}`),
            }
        : op;
}

const CONVERSATION_FIELDS_1D = `${CONVERSATION_FIELDS} peerLastReadSequence customerName orderCode`;
const ATTACHMENT_FIELDS = 'id kind fileName available byteSize format width height mime originalUrl';
const MESSAGE_FIELDS = `id authorId authorName kind sequence sentAt contentFormat body attachments { ${ATTACHMENT_FIELDS} }`;
const REACTION_FIELDS = 'emoji count mine names';
/** Release 1C (reply and reactions). A backend without it rejects these fields. */
const MESSAGE_FIELDS_1C = `${MESSAGE_FIELDS} replyTo { messageId available sequence authorName kind body attachmentCount } reactions { ${REACTION_FIELDS} }`;

/** Added to message queries unless the backend is known to lack it (`capabilities.messageSendKey`). */
export function withSendKeyMessageField<TResult, TVariables>(op: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
    return { name: op.name, query: op.query.replaceAll('sentAt contentFormat', 'sentAt sendKey contentFormat') };
}

type GetMessagesResult = { chatV2Messages: ChatV2Response<{ items: ChatV2Message[]; nextCursor?: string | null }> };
type GetMessagesVariables = { input: { audience: ChatV2Audience; conversationId: string; limit?: number; cursor?: string } };

export const GET_CONVERSATION = operation<
    { chatV2Conversation: ChatV2Response<ChatV2Conversation> },
    { input: ChatV2ScopeInput }
>('GetChatV2Conversation', `
query GetChatV2Conversation($input: Input_ChatV2Scope!) {
  chatV2Conversation(input: $input) { success message result { ${CONVERSATION_FIELDS} } }
}`);

export const GET_STAFF_CONVERSATION = operation<
    { chatV2StaffConversation: ChatV2Response<ChatV2Conversation> },
    { input: ChatV2StaffConversationInput }
>('GetChatV2StaffConversation', `
query GetChatV2StaffConversation($input: Input_ChatV2StaffConversation!) {
  chatV2StaffConversation(input: $input) { success message result { ${CONVERSATION_FIELDS} } }
}`);

export const GET_CONVERSATION_1D = operation<
    { chatV2Conversation: ChatV2Response<ChatV2Conversation> },
    { input: ChatV2ScopeInput }
>('GetChatV2ConversationWithReceipts', `
query GetChatV2ConversationWithReceipts($input: Input_ChatV2Scope!) {
  chatV2Conversation(input: $input) { success message result { ${CONVERSATION_FIELDS_1D} } }
}`);

/** Staff: the chat of an Order or customer, made when there is none yet. Safe to repeat. */
export const OPEN_CONVERSATION = operation<
    { openChatV2Conversation: ChatV2Response<ChatV2Conversation> },
    { input: { audience: ChatV2Audience; channel: ChatV2Channel; orderId?: string; customerId?: string } }
>('OpenChatV2Conversation', `
mutation OpenChatV2Conversation($input: Input_OpenChatV2Conversation!) {
  openChatV2Conversation(input: $input) { success message result { ${CONVERSATION_FIELDS_1D} } }
}`);

export const GET_CONVERSATIONS_1D = operation<
    { chatV2Conversations: ChatV2Response<{ items: ChatV2Conversation[]; nextCursor?: string | null }> },
    { input: ChatV2PageInput }
>('GetChatV2ConversationsWithReceipts', `
query GetChatV2ConversationsWithReceipts($input: Input_ChatV2Page!) {
  chatV2Conversations(input: $input) { success message result { items { ${CONVERSATION_FIELDS_1D} } nextCursor } }
}`);

export const GET_CUSTOMER_UNREAD = operation<
    { chatV2CustomerUnread: ChatV2Response<ChatV2CustomerUnread> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CustomerUnread', `
query GetChatV2CustomerUnread($input: Input_ChatV2CustomerUnread!) {
  chatV2CustomerUnread(input: $input) {
    success message
    result { unreadCount unreadCountCapped items { conversationId channel orderId orderCode unreadCount } }
  }
}`);

export const GET_CONVERSATIONS = operation<
    { chatV2Conversations: ChatV2Response<{ items: ChatV2Conversation[]; nextCursor?: string | null }> },
    { input: ChatV2PageInput }
>('GetChatV2Conversations', `
query GetChatV2Conversations($input: Input_ChatV2Page!) {
  chatV2Conversations(input: $input) { success message result { items { ${CONVERSATION_FIELDS} } nextCursor } }
}`);

/** Messages without reply and reactions, for a backend before release 1C. */
export const GET_MESSAGES = operation<GetMessagesResult, GetMessagesVariables>('GetChatV2Messages', `
query GetChatV2Messages($input: Input_ChatV2Messages!) {
  chatV2Messages(input: $input) {
    success message
    result { items { ${MESSAGE_FIELDS} } nextCursor }
  }
}`);

/** Messages with their quoted message and reactions (release 1C). */
export const GET_MESSAGES_1C = operation<GetMessagesResult, GetMessagesVariables>('GetChatV2MessagesWithReactions', `
query GetChatV2MessagesWithReactions($input: Input_ChatV2Messages!) {
  chatV2Messages(input: $input) {
    success message
    result { items { ${MESSAGE_FIELDS_1C} } nextCursor }
  }
}`);

/** Up to 50 messages of one conversation by id, oldest first; unknown ids are left out. */
export const GET_MESSAGES_BY_IDS = operation<
    { chatV2MessagesByIds: ChatV2Response<ChatV2Message[]> },
    { input: { audience: ChatV2Audience; conversationId: string; ids: string[] } }
>('GetChatV2MessagesByIds', `
query GetChatV2MessagesByIds($input: Input_ChatV2MessagesByIds!) {
  chatV2MessagesByIds(input: $input) { success message result { ${MESSAGE_FIELDS_1C} } }
}`);

/** What the server supports now (release 1C). A backend without it rejects the query. */
export const GET_CAPABILITIES = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2Capabilities', `
query GetChatV2Capabilities($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) { success message result { reply reactions reactionEmojis } }
}`);

/** The same with release 1D's flags. A 1C backend rejects it, so ask with `GET_CAPABILITIES` next. */
export const GET_CAPABILITIES_1D = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesFull', `
query GetChatV2CapabilitiesFull($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread }
  }
}`);

/** The same with `followerNames`. A 1D backend rejects it, so ask with `GET_CAPABILITIES_1D` next. */
export const GET_CAPABILITIES_FOLLOWERS = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesFollowers', `
query GetChatV2CapabilitiesFollowers($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames }
  }
}`);

/** The same with `inboxOrderSearch`. An older backend rejects it, so ask with `GET_CAPABILITIES_FOLLOWERS` next. */
export const GET_CAPABILITIES_ORDER_SEARCH = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesOrderSearch', `
query GetChatV2CapabilitiesOrderSearch($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch }
  }
}`);

/** Added to staff conversation queries unless the backend is known to lack it (`capabilities.welcomeLines`). */
export function withWelcomeLinesConversationField<TResult, TVariables>(op: ChatV2Operation<TResult, TVariables>): ChatV2Operation<TResult, TVariables> {
    return op.query.includes('doneThroughSequence')
        ? { name: op.name, query: op.query.replaceAll('doneThroughSequence', 'doneThroughSequence welcomeLines') }
        : op;
}

/** Staff only: the same with `doneAt`. An older backend rejects it, so ask with `GET_CAPABILITIES_WELCOME_FALLBACK` next. */
export const GET_CAPABILITIES_DONE_AT = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesDoneAt', `
query GetChatV2CapabilitiesDoneAt($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch customerId welcomeLines welcomeLinesFallback doneAt }
  }
}`);

/** The same with `messageSendKey`. A backend can have it without `staffAlerts`, or the other way round. */
export const GET_CAPABILITIES_SEND_KEY = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesSendKey', `
query GetChatV2CapabilitiesSendKey($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch customerId welcomeLines welcomeLinesFallback doneAt messageSendKey }
  }
}`);

/** Staff only: the same with `staffReaders`, on top of everything below. */
export const GET_CAPABILITIES_STAFF_READERS = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesStaffReaders', `
query GetChatV2CapabilitiesStaffReaders($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch customerId welcomeLines welcomeLinesFallback doneAt staffAlerts messageSendKey staffReaders }
  }
}`);

/** Staff only: the same with both `staffAlerts` and `messageSendKey`. A backend with only one of them rejects it. */
export const GET_CAPABILITIES_STAFF_ALERTS_SEND_KEY = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesStaffAlertsSendKey', `
query GetChatV2CapabilitiesStaffAlertsSendKey($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch customerId welcomeLines welcomeLinesFallback doneAt staffAlerts messageSendKey }
  }
}`);

/** Staff only: the same with `staffAlerts`. An older backend rejects it, so ask with `GET_CAPABILITIES_DONE_AT` next. */
export const GET_CAPABILITIES_STAFF_ALERTS = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesStaffAlerts', `
query GetChatV2CapabilitiesStaffAlerts($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch customerId welcomeLines welcomeLinesFallback doneAt staffAlerts }
  }
}`);

/**
 * Staff only: every waiting and unread chat, and what changed since `since`. Asks for the server's switch in
 * the same request: with it off the backend answers all the same, but nothing keeps the answer up to date.
 */
export const GET_STAFF_ALERTS = operation<
    { chatV2Capabilities: ChatV2Response<Pick<ChatV2Capabilities, 'staffAlerts'>>; chatV2StaffAlerts: ChatV2Response<ChatV2StaffAlertsPage> },
    { input: { audience: ChatV2Audience; since?: string; cursor?: string }; capabilities: { audience: ChatV2Audience } }
>('GetChatV2StaffAlerts', `
query GetChatV2StaffAlerts($input: Input_ChatV2StaffAlerts!, $capabilities: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $capabilities) { success message result { staffAlerts } }
  chatV2StaffAlerts(input: $input) {
    success message
    result {
      waiting { conversationId channel orderId orderCode customerName waitingSince isNewSession revision }
      unread { conversationId channel orderId orderCode customerName count version lastSequence audibleSequence }
      changed { ${CONVERSATION_FIELDS_1D} }
      tooManyChanged nextCursor watermark serverTime viewerId
    }
  }
}`);

/** The same with `welcomeLinesFallback`. An older backend rejects it, so ask with `GET_CAPABILITIES_WELCOME_LINES` next. */
export const GET_CAPABILITIES_WELCOME_FALLBACK = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesWelcomeFallback', `
query GetChatV2CapabilitiesWelcomeFallback($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch customerId welcomeLines welcomeLinesFallback }
  }
}`);

/** The same with `welcomeLines`. An older backend rejects it, so ask with `GET_CAPABILITIES_CUSTOMER_ID` next. */
export const GET_CAPABILITIES_WELCOME_LINES = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesWelcomeLines', `
query GetChatV2CapabilitiesWelcomeLines($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch customerId welcomeLines }
  }
}`);

/** The same with `customerId`. An older backend rejects it, so ask with `GET_CAPABILITIES_ORDER_SEARCH` next. */
export const GET_CAPABILITIES_CUSTOMER_ID = operation<
    { chatV2Capabilities: ChatV2Response<ChatV2Capabilities> },
    { input: { audience: ChatV2Audience } }
>('GetChatV2CapabilitiesCustomerId', `
query GetChatV2CapabilitiesCustomerId($input: Input_ChatV2Capabilities!) {
  chatV2Capabilities(input: $input) {
    success message
    result { reply reactions reactionEmojis staffStart inboxSearch readReceipts customerUnread followerNames inboxOrderSearch customerId }
  }
}`);

/**
 * Staff: Orders matching `search`, chats with messages first, then paid Orders nobody has written in.
 * Follower fields are added by `withFollowerConversationFields` like the other conversation queries.
 */
export const INBOX_ORDER_SEARCH = operation<
    { chatV2InboxOrderSearch: ChatV2Response<ChatV2InboxOrderSearchPage> },
    { input: ChatV2InboxOrderSearchInput }
>('InboxOrderSearch', `
query InboxOrderSearch($input: Input_ChatV2InboxOrderSearch!) {
  chatV2InboxOrderSearch(input: $input) {
    success message
    result { items { orderId orderCode customerId customerName conversation { ${CONVERSATION_FIELDS_1D} } } nextCursor }
  }
}`);

/** Set-style: `active` turns my emoji on or off, so repeating it is safe. */
export const SET_REACTION = operation<
    { setChatV2Reaction: ChatV2Response<{ messageId: string; reactions: ChatV2Reaction[]; consistencyToken?: string | null }> },
    { input: { audience: ChatV2Audience; conversationId: string; messageId: string; emoji: string; active: boolean } }
>('SetChatV2Reaction', `
mutation SetChatV2Reaction($input: Input_SetChatV2Reaction!) {
  setChatV2Reaction(input: $input) { success message result { messageId reactions { ${REACTION_FIELDS} } consistencyToken } }
}`);

export const GET_MEDIA_CAPABILITIES = operation<
    { chatV2MediaCapabilities: ChatV2Response<{ uploadAvailable: boolean; formats: ChatV2ImageFormat[]; maxAttachments: number; maxBytes: number; maxEdge: number; maxPixels: number }> },
    { input: ChatV2ScopeInput }
>('GetChatV2MediaCapabilities', `
query GetChatV2MediaCapabilities($input: Input_ChatV2Scope!) {
  chatV2MediaCapabilities(input: $input) { success message result { uploadAvailable formats maxAttachments maxBytes maxEdge maxPixels } }
}`);

export const SEND_MESSAGE = operation<
    { sendChatV2Message: ChatV2Response<{ kind: ChatV2SendResultKind; conversationId: string; messageId: string; sequence: string; sentAt: string }> },
    { input: ChatV2ScopeInput & { sendKey: string; text: string; attachmentIds: string[]; replyToMessageId?: string } }
>('SendChatV2Message', `
mutation SendChatV2Message($input: Input_SendChatV2Message!) {
  sendChatV2Message(input: $input) { success message result { kind conversationId messageId sequence sentAt } }
}`);

export const MARK_READ = operation<
    { markChatV2Read: ChatV2Response<{ lastReadSequence: string }> },
    { input: { audience: ChatV2Audience; conversationId: string; sequence: string } }
>('MarkChatV2Read', `
mutation MarkChatV2Read($input: Input_MarkChatV2Read!) {
  markChatV2Read(input: $input) { success message result { lastReadSequence } }
}`);

/**
 * Customers only, on a backend with `capabilities.welcomeLines`: the language the chat is shown in.
 * Without `conversationId` (needs `welcomeLinesFallback`) only the customer's last known language.
 */
export const SET_CUSTOMER_LOCALE = operation<
    { setChatV2CustomerLocale: ChatV2Response<{ changed: boolean }> },
    { input: { conversationId?: string; locale: string } }
>('SetChatV2CustomerLocale', `
mutation SetChatV2CustomerLocale($input: Input_SetChatV2CustomerLocale!) {
  setChatV2CustomerLocale(input: $input) { success message result { changed } }
}`);

/** Staff only, on a backend with `capabilities.welcomeLinesFallback`: an Order with no chat yet. */
export const GET_STAFF_WELCOME_LINES = operation<
    { chatV2StaffWelcomeLines: ChatV2Response<{ customerId?: string | null; lines: string[] } | null> },
    { input: { audience: ChatV2Audience; orderId: string } }
>('GetChatV2StaffWelcomeLines', `
query GetChatV2StaffWelcomeLines($input: Input_ChatV2StaffWelcomeLines!) {
  chatV2StaffWelcomeLines(input: $input) { success message result { customerId lines } }
}`);

/** Staff only. `expectedLatestMessageSequence` comes from a fresh conversation read. */
export const MARK_DONE = operation<
    { markChatV2Done: ChatV2Response<{ kind: ChatV2DoneResultKind; changed: boolean; done: boolean; doneRevision: number }> },
    { input: { audience: ChatV2Audience; conversationId: string; expectedLatestMessageSequence: string; doneKey: string } }
>('MarkChatV2Done', `
mutation MarkChatV2Done($input: Input_MarkChatV2Done!) {
  markChatV2Done(input: $input) { success message result { kind changed done doneRevision } }
}`);

export const CREATE_IMAGE_INTENT = operation<
    { createChatV2ImageIntent: ChatV2Response<{ id: string; state: string }> },
    { input: ChatV2ScopeInput }
>('CreateChatV2ImageIntent', `
mutation CreateChatV2ImageIntent($input: Input_ChatV2ImageIntent!) {
  createChatV2ImageIntent(input: $input) { success message result { id state } }
}`);

export const COMPLETE_IMAGE_UPLOAD = operation<
    { completeChatV2ImageUpload: ChatV2Response<ChatV2Attachment & { state: string }> },
    { input: { audience: ChatV2Audience; attachmentId: string } }
>('CompleteChatV2ImageUpload', `
mutation CompleteChatV2ImageUpload($input: Input_ChatV2ImageId!) {
  completeChatV2ImageUpload(input: $input) { success message result { state ${ATTACHMENT_FIELDS} } }
}`);

/**
 * Gives up an image that was never sent: any state but `BOUND` (sent), which fails with
 * `STALE_STATE`. Repeating it is safe; an image already discarded answers `success` again.
 */
export const DISCARD_IMAGE = operation<
    { discardChatV2Image: ChatV2Response<{ id: string; state: string }> },
    { input: { audience: ChatV2Audience; attachmentId: string } }
>('DiscardChatV2Image', `
mutation DiscardChatV2Image($input: Input_ChatV2ImageId!) {
  discardChatV2Image(input: $input) { success message result { id state } }
}`);

/** Refetch hints for one open conversation. */
export const CONVERSATION_UPDATES = operation<
    { chatV2Updates: ChatV2Signal },
    { input: { audience: ChatV2Audience; conversationId: string } }
>('ChatV2Updates', `
subscription ChatV2Updates($input: Input_ChatV2Messages!) {
  chatV2Updates(input: $input) { kind conversationId sequence }
}`);

/** The same hints naming their message, so `MESSAGE_UPDATED` (a reaction) refreshes just it (release 1C). */
export const CONVERSATION_UPDATES_1C = operation<
    { chatV2Updates: ChatV2Signal },
    { input: { audience: ChatV2Audience; conversationId: string } }
>('ChatV2UpdatesWithMessage', `
subscription ChatV2UpdatesWithMessage($input: Input_ChatV2Messages!) {
  chatV2Updates(input: $input) { kind conversationId sequence messageId }
}`);

/** Staff only: refetch hints for the shared inbox. */
export const INBOX_UPDATES = operation<
    { chatV2Inbox: ChatV2Signal },
    { audience: ChatV2Audience }
>('ChatV2InboxUpdates', `
subscription ChatV2InboxUpdates($audience: E_ChatV2Audience!) {
  chatV2Inbox(audience: $audience) { kind conversationId sequence }
}`);

/** The same with `customerId`, on a backend with `capabilities.welcomeLinesFallback`. */
export const INBOX_UPDATES_WITH_CUSTOMER = operation<
    { chatV2Inbox: ChatV2Signal },
    { audience: ChatV2Audience }
>('ChatV2InboxUpdatesWithCustomer', `
subscription ChatV2InboxUpdatesWithCustomer($audience: E_ChatV2Audience!) {
  chatV2Inbox(audience: $audience) { kind conversationId sequence customerId }
}`);

/**
 * On a backend with `capabilities.staffAlerts`: signals carry the row's new values, and this agent's
 * notices come over the same subscription.
 */
export const INBOX_UPDATES_STAFF_ALERTS = operation<
    { chatV2Inbox: ChatV2Signal },
    { audience: ChatV2Audience }
>('ChatV2InboxUpdatesStaffAlerts', `
subscription ChatV2InboxUpdatesStaffAlerts($audience: E_ChatV2Audience!) {
  chatV2Inbox(audience: $audience, withNotices: true) {
    kind conversationId sequence customerId
    revision channel orderId orderCode customerName done doneAt hasOpenWork alert { ${ALERT_FIELDS} } lastMessage { ${LAST_MESSAGE_FIELDS} }
    following followVersion
    unreadCount unreadVersion arrival { sequence audibleSequence preview }
  }
}`);

/** Customers only: refetch hints over all their chats, for the unread badge (release 1D). */
export const CUSTOMER_INBOX_UPDATES = operation<
    { chatV2CustomerInbox: ChatV2Signal },
    { audience: ChatV2Audience }
>('ChatV2CustomerInboxUpdates', `
subscription ChatV2CustomerInboxUpdates($audience: E_ChatV2Audience!) {
  chatV2CustomerInbox(audience: $audience) { kind conversationId sequence }
}`);

export const CHAT_V2_OPERATIONS = [
    GET_CONVERSATION,
    GET_STAFF_CONVERSATION,
    GET_CONVERSATION_1D,
    GET_CONVERSATIONS,
    GET_CONVERSATIONS_1D,
    OPEN_CONVERSATION,
    GET_CUSTOMER_UNREAD,
    GET_CAPABILITIES_1D,
    GET_CAPABILITIES_FOLLOWERS,
    GET_CAPABILITIES_ORDER_SEARCH,
    withStaffReadersConversationField(GET_CONVERSATION_1D),
    withStaffReadersConversationField(GET_STAFF_CONVERSATION),
    GET_CAPABILITIES_STAFF_READERS,
    GET_CAPABILITIES_STAFF_ALERTS_SEND_KEY,
    GET_CAPABILITIES_STAFF_ALERTS,
    GET_CAPABILITIES_SEND_KEY,
    GET_CAPABILITIES_DONE_AT,
    GET_CAPABILITIES_WELCOME_FALLBACK,
    GET_CAPABILITIES_WELCOME_LINES,
    GET_CAPABILITIES_CUSTOMER_ID,
    GET_STAFF_ALERTS,
    INBOX_ORDER_SEARCH,
    CUSTOMER_INBOX_UPDATES,
    GET_MESSAGES,
    GET_MESSAGES_1C,
    withSendKeyMessageField(GET_MESSAGES_1C),
    GET_MESSAGES_BY_IDS,
    GET_CAPABILITIES,
    SET_REACTION,
    GET_MEDIA_CAPABILITIES,
    SEND_MESSAGE,
    MARK_READ,
    SET_CUSTOMER_LOCALE,
    GET_STAFF_WELCOME_LINES,
    MARK_DONE,
    CREATE_IMAGE_INTENT,
    COMPLETE_IMAGE_UPLOAD,
    DISCARD_IMAGE,
    CONVERSATION_UPDATES,
    CONVERSATION_UPDATES_1C,
    INBOX_UPDATES,
    INBOX_UPDATES_WITH_CUSTOMER,
    INBOX_UPDATES_STAFF_ALERTS,
] as const;
