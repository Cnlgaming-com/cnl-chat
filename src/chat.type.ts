/**
 * Native chat domain types and the transport contract.
 *
 * `ChatTransport` is the only thing the UI knows about the backend. `chat-mock.transport.ts` backs
 * previews and tests; `chat-v2.transport.ts` talks to the cnlgaming-be Chat v2 API.
 */

export type ChatConversationKind = 'order' | 'general';

export type ChatSenderRole = 'staff' | 'customer' | 'system';

export type ChatMessageKind = 'text' | 'image' | 'file' | 'voice' | 'location' | 'system';

export type ChatDeliveryStatus = 'sending' | 'sent' | 'failed';

/** `unavailable`: the backend has native chat switched off. `migrating`: conversation import in progress. */
export type ChatConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'unavailable' | 'migrating';

/** Why a send failed, when the backend said. Each maps to customer-facing copy. */
export type ChatFailureReason
    = | 'orderUnpaid'
        | 'orderUnavailable'
        | 'chatUnavailable'
        | 'signedOut'
        | 'rateLimited'
        | 'attachmentExpired'
        | 'invalidInput'
        /** Staff: the customer hasn't started this conversation, so there is nothing to open yet. */
        | 'notStarted'
        /** A newer message arrived before the action was saved: refresh and decide again. */
        | 'staleState'
        | 'migrating'
        | 'temporary';

/** What a backend supports. The UI hides every action whose flag is false. */
export interface ChatCapabilities {
    reply: boolean;
    edit: boolean;
    delete: boolean;
    reactions: boolean;
    /** The emoji a reaction may use, in picker order. `undefined` offers the default six. */
    reactionEmojis?: string[];
    search: boolean;
    typing: boolean;
    presence: boolean;
    voice: boolean;
    location: boolean;
    /** Non-image attachments. */
    files: boolean;
    images: boolean;
    /** `undefined` accepts any inline image type. */
    imageMimeTypes?: string[];
    maxAttachmentBytes: number;
    /** Longest image side the server takes, in px. `undefined`: 4096. */
    maxImageEdge?: number;
    /** Most pixels an image may have. `undefined`: 16 MP. */
    maxImagePixels?: number;
    /** Images one message may carry. `undefined`: no limit. */
    maxAttachmentsPerMessage?: number;
    /** Staff: every conversation can be searched and paged (`ChatTransport.listConversationPage`). */
    conversationSearch?: boolean;
    /** Staff: alerts and unread numbers are pushed (`ChatTransport.staffAlerts`). */
    staffAlerts?: boolean;
}

export interface ChatUser {
    id: string;
    name: string;
    avatarUrl?: string;
}

export interface ChatAttachment {
    /** Backend attachment id, once uploaded. */
    id?: string;
    /** Attachment kind: `'image'` (default) or `'file'` (legacy TalkJS file, download-only). */
    kind?: 'image' | 'file';
    url: string;
    name: string;
    size: number;
    mimeType: string;
    /** `false` when a legacy file's bytes were not imported (`url` is empty). */
    available?: boolean;
    /** Voice messages only. */
    durationSec?: number;
    width?: number;
    height?: number;
    /** The URL needs the login cookie, so it is read through `ChatTransport.loadAttachment`. */
    isProtected?: boolean;
}

export interface ChatLocation {
    latitude: number;
    longitude: number;
}

export interface ChatReplyPreview {
    messageId: string;
    senderName: string;
    kind: ChatMessageKind;
    text: string;
    /** `false` when the quoted message was removed: show a placeholder and don't jump to it. */
    available?: boolean;
    /** Images in the quoted message, for an image-only quote ("Photo × 2"). */
    attachmentCount?: number;
}

export interface ChatReaction {
    emoji: string;
    /** Who reacted. A backend that names reactors without ids leaves it empty and sets `count`/`mine`. */
    userIds: string[];
    /** How many reacted. Defaults to `userIds.length`. */
    count?: number;
    /** I reacted with this emoji. Defaults to `userIds` containing my id. */
    mine?: boolean;
    /** Reactors' display names, for the tooltip. */
    names?: string[];
}

export interface ChatMessage {
    id: string;
    /** Set by the sender and echoed by the server, so an echo replaces its optimistic copy. */
    clientId?: string;
    conversationId: string;
    senderId: string;
    senderName: string;
    senderAvatarUrl?: string;
    /** Who sent the message: `'staff'`, `'customer'`, or `'system'`. */
    senderRole?: ChatSenderRole;
    /**
     * Someone else on my side wrote it: for staff, a teammate. It shows as theirs, with their name,
     * but like my own messages it never alerts, marks unread or names the other side.
     */
    fromMySide?: boolean;
    kind: ChatMessageKind;
    text: string;
    attachment?: ChatAttachment;
    /** Several images in one message. Takes precedence over `attachment` for images. */
    attachments?: ChatAttachment[];
    location?: ChatLocation;
    replyTo?: ChatReplyPreview;
    reactions: ChatReaction[];
    /** Backend order key. Compare as strings; never as numbers. */
    sequence?: string;
    /** ISO 8601. */
    createdAt: string;
    editedAt?: string;
    deletedAt?: string;
    delivery: ChatDeliveryStatus;
    /** 0-100 while the attachment uploads. Client-side only. */
    uploadProgress?: number;
    /** Set with `delivery: 'failed'` when the backend gave a reason. Client-side only. */
    failureReason?: ChatFailureReason;
}

/** Staff: another agent who has read a chat. */
export interface ChatStaffReader {
    id: string;
    name: string;
    /** The newest message they have read. */
    lastReadSequence: string;
}

export interface ChatConversation {
    /** Same scheme as today: `ORDER-<orderId>` or `GENERAL-<userId>`. */
    id: string;
    kind: ChatConversationKind;
    title: string;
    orderCode?: string;
    participants: ChatUser[];
    lastMessage?: ChatMessage;
    unreadCount: number;
    /** `unreadCount` hit the backend's cap: show it as `99+`. */
    unreadCountCapped?: boolean;
    myLastReadAt?: string;
    /** Backend read mark. Preferred over `myLastReadAt` when present. */
    myLastReadSequence?: string;
    peerLastReadAt?: string;
    /** How far the other side has read. Preferred over `peerLastReadAt` when present. */
    peerLastReadSequence?: string;
    /**
     * Staff: the other agents who have opened the chat, and how far each has read. Known once the chat itself
     * was loaded; absent before that and on a backend without `capabilities.staffReaders`.
     */
    staffReaders?: ChatStaffReader[];
    /** Staff: nobody has written yet, so inboxes leave it out. */
    notStarted?: boolean;
    /**
     * Staff: loaded by search, paging or its Order, and not among the newest chats. Its unread count
     * is old news, so don't ring or notify for it. A new message clears this.
     */
    isOutsideInbox?: boolean;
    updatedAt: string;
    /** Backend conversation id, once the conversation exists. Staff links and notices use it. */
    remoteId?: string;
    orderId?: string;
    /** Staff: the work in this conversation was marked done, and no customer message came after. */
    done?: boolean;
    /** Staff: when it was marked done, while `done`. Absent on a backend without `capabilities.doneAt`. */
    doneAt?: string;
    /** Sequence of the last message covered by the most recent Done. */
    doneThroughSequence?: string;
    /**
     * Joined agents in first-reply order: for staff, followers excluding the viewer; for customers,
     * names in General chats (`[]` when none) and absent in Order chats. Undefined when the backend
     * does not supply the field.
     */
    followerNames?: string[];
    /** Whether the viewer is following this conversation. */
    following?: boolean;
    /** Staff: the customer's user id. Undefined when the backend does not supply it. */
    customerId?: string;
    /** Staff: the welcome lines the customer saw, in their language. Undefined until the backend has recorded it. */
    welcomeLines?: string[];
    /** Staff: Mark done is available now. */
    markDoneAvailable?: boolean;
}

export interface ChatOpenParams {
    /** Opens an existing conversation by its backend id (staff, or a link from a notice). */
    conversationId?: string;
    orderId?: string;
    orderCode?: string;
    /** Staff: customer's display name until the server supplies one. Ignored for customers. */
    customerName?: string;
    /** Staff: opens a customer's general conversation by their user id. */
    customerId?: string;
    /** Mirrors `ChatSupport`: don't stamp the conversation id back onto the order or profile. */
    skipUpdateOrder?: boolean;
}

export interface ChatMessageDraft {
    clientId: string;
    conversationId: string;
    kind: Exclude<ChatMessageKind, 'system'>;
    text: string;
    attachment?: ChatAttachment;
    /** Several uploaded images in one message (with or without text). Takes precedence over `attachment`. */
    attachments?: ChatAttachment[];
    location?: ChatLocation;
    replyToId?: string;
}

export interface ChatMessagePage {
    /** Oldest first. */
    messages: ChatMessage[];
    hasMore: boolean;
}

/** Unread messages over all my chats, including ones this client has not opened. */
export interface ChatUnreadSummary {
    total: number;
    /** `total` hit the backend's cap: show it as `99+`. */
    isCapped: boolean;
    conversations: Array<{
        remoteId: string;
        kind: ChatConversationKind;
        orderId?: string;
        orderCode?: string;
        unreadCount: number;
    }>;
}

export interface ChatConversationPage {
    /** In the backend's order. */
    conversations: ChatConversation[];
    nextCursor?: string;
}

export type ChatEvent
    = | { type: 'message:new'; message: ChatMessage }
        | { type: 'message:updated'; message: ChatMessage }
        | { type: 'conversation'; conversation: ChatConversation }
        /** Staff, with `capabilities.staffAlerts`: no longer part of the loaded list. */
        | { type: 'conversation:removed'; conversationIds: string[] }
        /** Staff, with `capabilities.staffAlerts`: too much was missed, so lists on screen load again from the top. */
        | { type: 'conversations:restart' }
        | { type: 'typing'; conversationId: string; user: ChatUser; isTyping: boolean }
        | { type: 'read'; conversationId: string; userId: string; readAt?: string; sequence?: string }
        | { type: 'unread'; unread: ChatUnreadSummary }
        | { type: 'presence'; userId: string; isOnline: boolean }
        /** Staff only: the server refused this session as signed out; the transport has stopped. */
        | { type: 'signedOut' }
        | { type: 'connection'; status: ChatConnectionStatus };

export type ChatEventListener = (event: ChatEvent) => void;

/** A chat whose customer waits for an answer. */
export interface StaffWaitingChat {
    /** Backend conversation id. */
    conversationId: string;
    kind: ChatConversationKind;
    orderId?: string;
    orderCode?: string;
    customerName?: string;
    /** When the first unanswered message was sent, in ms on the server's clock. */
    waitingSince: number;
    isNewSession: boolean;
    revision: number;
}

/** A chat with customer messages this agent has not read. */
export interface StaffUnreadChat extends Omit<StaffWaitingChat, 'waitingSince' | 'isNewSession' | 'revision'> {
    count: number;
}

export interface StaffAlertSnapshot {
    /** `off`: the backend lacks the capability or has it switched off. `signedOut`: the session is over, so nothing rings until the next `connect`. */
    status: 'off' | 'loading' | 'ready' | 'signedOut';
    /** By backend conversation id. */
    waiting: ReadonlyMap<string, StaffWaitingChat>;
    /** This agent's unread customer messages over every chat, loaded or not. */
    unread: { order: number; general: number; total: number };
    /** The chats behind `unread`, by backend conversation id, newest message first. */
    unreadChats: ReadonlyMap<string, StaffUnreadChat>;
    /** Add to `Date.now()` for the server's time. */
    clockOffsetMs: number;
}

/** New customer messages for this agent in one chat. A chat's messages are announced once. */
export interface StaffAlertArrival {
    /** `null` when the backend didn't say. */
    kind: ChatConversationKind | null;
    /** Backend conversation id. */
    conversationId: string;
    customerName?: string;
    preview?: string;
    /** What this agent has not read in the chat now. 0 when a colleague's reply or Done came first, or with `isRead`. */
    unreadCount: number;
    /** This agent's own open chat marked the message read before its notice came, maybe with nobody looking. */
    isRead?: true;
    toast: boolean;
    chime: boolean;
}

export interface StaffAlertStore {
    /** The same object until something changes. */
    getSnapshot: () => StaffAlertSnapshot;
    subscribe: (listener: () => void) => () => void;
    /**
     * Called once per signal or snapshot, with one item per chat and never none. Leave out the chats
     * the agent is active in, then show at most one toast and play at most one chime for the rest.
     */
    onArrival: (listener: (arrivals: readonly StaffAlertArrival[]) => void) => () => void;
    /** Asks the server now, or once it allows it again. Never rejects. */
    refresh: () => Promise<void>;
}

export interface ChatTransport {
    capabilities: ChatCapabilities;
    /** `true` when the local user is staff (admin); `false` or omitted for customers. */
    readonly isStaff?: boolean;
    /** Display name for the support team identity (defaults to `'Cnlgaming Support'`). */
    readonly supportTeamName?: string;
    /** Staff: who waits, unread numbers and arrivals. `off` when the backend lacks the capability or has it switched off. */
    readonly staffAlerts?: StaffAlertStore;
    connect: (me: ChatUser) => Promise<void>;
    disconnect: () => void;
    /**
     * The user, staff or customer, is gone: disconnects and drops everything loaded for them. `disconnect`
     * keeps it for the same user's next `connect`. `ChatProvider` calls it whenever `me` is `null`, also
     * before anyone has signed in.
     */
    forget?: () => void;
    /** Returns the unsubscribe function. */
    subscribe: (listener: ChatEventListener) => () => void;
    listConversations: (params?: { search?: string }) => Promise<ChatConversation[]>;
    /** Get-or-create, like TalkJS `getOrCreateConversation`. */
    openConversation: (params: ChatOpenParams) => Promise<ChatConversation>;
    listMessages: (conversationId: string, options?: { beforeId?: string; limit?: number }) => Promise<ChatMessagePage>;
    sendMessage: (draft: ChatMessageDraft) => Promise<ChatMessage>;
    editMessage: (conversationId: string, messageId: string, text: string) => Promise<ChatMessage>;
    /** Soft delete: returns the message with `deletedAt` set. */
    deleteMessage: (conversationId: string, messageId: string) => Promise<ChatMessage>;
    toggleReaction: (conversationId: string, messageId: string, emoji: string) => Promise<ChatMessage>;
    /** Marks everything up to and including `upTo` as read. */
    markRead: (conversationId: string, upTo: Pick<ChatMessage, 'id' | 'createdAt' | 'sequence'>) => Promise<void>;
    setTyping: (conversationId: string, isTyping: boolean) => void;
    /** Newest first. */
    searchMessages: (conversationId: string, query: string) => Promise<ChatMessage[]>;
    /**
     * Uploads one file. Aborting `signal` cancels it: the promise rejects with an error that
     * `isChatCancelled` recognises (`ChatCancelledError`), and nothing is shown as failed.
     */
    uploadAttachment: (conversationId: string, file: File, onProgress: (percent: number) => void, signal?: AbortSignal) => Promise<ChatAttachment>;
    /**
     * Optional: give up an uploaded attachment that won't be sent (the user removed it). Best
     * effort: never rejects.
     */
    discardAttachment?: (conversationId: string, attachmentId: string) => Promise<void>;
    /** Optional: keep live updates flowing for a conversation while it is on screen. Returns the release. */
    watch?: (conversationId: string) => () => void;
    /** Optional, with `capabilities.conversationSearch`: search or page through every conversation. */
    listConversationPage?: (options: { search?: string; kind?: ChatConversationKind; cursor?: string }) => Promise<ChatConversationPage>;
    /** Optional: read a protected attachment with the login cookie. */
    loadAttachment?: (url: string) => Promise<Blob>;
}
