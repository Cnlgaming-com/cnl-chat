import type { ChatAttachment, ChatCapabilities, ChatConversation, ChatConversationKind, ChatMessage, ChatReaction, ChatStaffReader, ChatUser } from './chat.type.ts';

const GROUP_WINDOW_MS = 5 * 60 * 1000;

/** Default display name for the support team identity. */
export const DEFAULT_SUPPORT_TEAM_NAME = 'Cnlgaming Support';

/**
 * Staff who replied in the current case (after `doneThroughSequence`, or all loaded staff messages
 * when `doneThroughSequence` is absent). A message with no sequence yet counts as after Done.
 * De-duplicated by `senderId` in order of first reply after Done; skips empty names and imported
 * agentless support messages whose name equals `supportTeamName`.
 */
export function caseStaff(
    messages: readonly ChatMessage[],
    doneThroughSequence: string | undefined,
    supportTeamName: string = DEFAULT_SUPPORT_TEAM_NAME,
): ChatUser[] {
    const teamName = supportTeamName.trim();
    const staff = new Map<string, ChatUser>();

    for (const message of messages) {
        if (message.kind === 'system' || message.senderRole !== 'staff') {
            continue;
        }
        if (doneThroughSequence && message.sequence && message.sequence <= doneThroughSequence) {
            continue;
        }

        const name = message.senderName.trim();

        // Imported agentless support messages carry the default team name whatever this host calls the team.
        if (!name || name === teamName || name === DEFAULT_SUPPORT_TEAM_NAME) {
            continue;
        }
        if (!staff.has(message.senderId)) {
            staff.set(message.senderId, {
                id: message.senderId,
                name,
                ...(message.senderAvatarUrl ? { avatarUrl: message.senderAvatarUrl } : {}),
            });
        }
    }

    return [...staff.values()];
}

/**
 * Everyone but me who has written in the loaded messages, in the order they first wrote, with
 * the name from their latest message. Several agents answering one customer make a group, as in
 * TalkJS, where every support agent was a participant.
 */
export function chatMembers(messages: readonly ChatMessage[], meId: string): ChatUser[] {
    const members = new Map<string, ChatUser>();

    for (const message of messages) {
        if (message.kind === 'system' || message.senderId === meId) {
            continue;
        }
        members.set(message.senderId, {
            id: message.senderId,
            name: message.senderName,
            ...(message.senderAvatarUrl ? { avatarUrl: message.senderAvatarUrl } : {}),
        });
    }

    return [...members.values()];
}

export const CHAT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const CHAT_MAX_TEXT_LENGTH = 4000;

const BLOCKED_EXTENSIONS = new Set(['exe', 'bat', 'cmd', 'com', 'msi', 'scr', 'ps1', 'vbs', 'jar', 'apk', 'sh']);

export type ChatTimelineItem
    = | { type: 'day'; key: string; date: string }
        | { type: 'unread'; key: string }
        | { type: 'message'; key: string; message: ChatMessage; isGroupStart: boolean; isGroupEnd: boolean };

function isSameDay(a: string, b: string): boolean {
    return new Date(a).toDateString() === new Date(b).toDateString();
}

function canGroup(previous: ChatMessage | undefined, next: ChatMessage | undefined): boolean {
    if (!previous || !next || previous.kind === 'system' || next.kind === 'system') {
        return false;
    }

    return previous.senderId === next.senderId
        && isSameDay(previous.createdAt, next.createdAt)
        && Date.parse(next.createdAt) - Date.parse(previous.createdAt) <= GROUP_WINDOW_MS;
}

/** Turns a flat message list into day separators, the unread divider and grouped bubbles. */
export function buildTimeline(messages: ChatMessage[], unreadAnchorId?: string): ChatTimelineItem[] {
    const items: ChatTimelineItem[] = [];

    messages.forEach((message, index) => {
        const previous = messages[index - 1];
        const next = messages[index + 1];
        const startsDay = !previous || !isSameDay(previous.createdAt, message.createdAt);
        const isUnreadAnchor = message.id === unreadAnchorId;

        if (startsDay) {
            items.push({ type: 'day', key: `day-${message.id}`, date: message.createdAt });
        }
        if (isUnreadAnchor) {
            items.push({ type: 'unread', key: 'unread' });
        }

        items.push({
            type: 'message',
            key: message.clientId ?? message.id,
            message,
            isGroupStart: startsDay || isUnreadAnchor || !canGroup(previous, message),
            isGroupEnd: next?.id === unreadAnchorId || !canGroup(message, next),
        });
    });

    return items;
}

/**
 * First message from someone else that arrived after my last read. A backend read sequence wins
 * over a timestamp; sequences are fixed-width strings, so string order is message order.
 */
export function findFirstUnreadId(messages: ChatMessage[], meId: string, lastReadAt?: string, lastReadSequence?: string): string | undefined {
    const readAt = lastReadAt ? Date.parse(lastReadAt) : Number.NEGATIVE_INFINITY;
    const isUnread = (message: ChatMessage) => (lastReadSequence && message.sequence
        ? message.sequence > lastReadSequence
        : Date.parse(message.createdAt) > readAt);

    return messages.find(message => message.senderId !== meId && !message.fromMySide && message.kind !== 'system' && isUnread(message))?.id;
}

/**
 * Staff: the names of the other agents who have read up to `message`, newest mark first. Its author and the
 * viewer are left out. A customer message's author is never an agent, though the two accounts can share an id.
 */
export function staffWhoSaw(message: ChatMessage, readers: readonly ChatStaffReader[] | undefined, meId: string): string {
    const { sequence } = message;

    return sequence && message.delivery === 'sent'
        ? (readers ?? []).filter(({ id, lastReadSequence }) => lastReadSequence >= sequence && id !== meId && (message.senderRole === 'customer' || id !== message.senderId)).map(({ name }) => name).join(', ')
        : '';
}

/** A backend sequence wins over a timestamp, as in `findFirstUnreadId`. */
export function isReadByPeer(message: ChatMessage, peerLastReadAt?: string, peerLastReadSequence?: string): boolean {
    if (message.sequence && peerLastReadSequence) {
        return message.sequence <= peerLastReadSequence;
    }

    return !!peerLastReadAt && Date.parse(peerLastReadAt) >= Date.parse(message.createdAt);
}

export type ChatTextToken = { type: 'text'; value: string } | { type: 'link'; value: string; href: string };

const LINK_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

/** Splits message text into plain text and links. React renders the tokens, so no HTML is injected. */
export function tokenizeText(text: string): ChatTextToken[] {
    const tokens: ChatTextToken[] = [];
    let cursor = 0;

    for (const match of text.matchAll(LINK_PATTERN)) {
        const start = match.index;
        const value = match[0].replace(TRAILING_PUNCTUATION, '');

        if (start > cursor) {
            tokens.push({ type: 'text', value: text.slice(cursor, start) });
        }
        tokens.push({ type: 'link', value, href: value.toLowerCase().startsWith('www.') ? `https://${value}` : value });
        cursor = start + value.length;
    }

    if (cursor < text.length) {
        tokens.push({ type: 'text', value: text.slice(cursor) });
    }

    return tokens;
}

/** Splits text around case-insensitive matches. Odd indexes are the matches. */
export function splitByQuery(text: string, query: string): string[] {
    const trimmed = query.trim();

    if (!trimmed) {
        return [text];
    }

    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    return text.split(new RegExp(`(${escaped})`, 'gi'));
}

/** Attachment URLs come from the API, so anything that could execute in an href is refused. */
export function isSafeAttachmentUrl(url: string): boolean {
    return /^(?:https?:|blob:)/i.test(url) || (url.startsWith('/') && !url.startsWith('//'));
}

export function formatFileSize(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }

    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(totalSeconds: number): string {
    const seconds = Math.max(0, Math.floor(totalSeconds));

    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * Why a file was refused. `attachmentLimit`: the message already has as many photos as it may carry.
 * `imageUnsupported`: the file's real content isn't an image type the chat takes (a PDF renamed
 * `.jpg`), found by reading its first bytes after it was picked.
 */
export type ChatAttachmentError = 'attachmentEmpty' | 'attachmentTooLarge' | 'attachmentBlocked' | 'attachmentUnsupported' | 'attachmentLimit' | 'imageUnsupported';

const IMAGE_TYPE_NAMES: Record<string, string> = {
    'image/jpeg': 'JPG',
    'image/png': 'PNG',
    'image/webp': 'WebP',
    'image/gif': 'GIF',
    'image/heic': 'HEIC',
    'image/heif': 'HEIC',
    'image/avif': 'AVIF',
};

/** What a photo may be, for people: "JPG, PNG, or WebP" (the list follows the locale). Without a list from the server, the usual four. */
export function describeImageTypes(imageMimeTypes: readonly string[] | undefined, locale = 'en-US'): string {
    const names = [...new Set((imageMimeTypes ?? ['image/jpeg', 'image/png', 'image/webp', 'image/gif']).map(type => IMAGE_TYPE_NAMES[type]).filter((name): name is string => !!name))];

    return new Intl.ListFormat(locale, { type: 'disjunction' }).format(names);
}

/** The values the refusal texts (`ChatAttachmentError` keys) fill in. */
export function attachmentErrorValues(capabilities: Pick<ChatCapabilities, 'maxAttachmentBytes' | 'maxAttachmentsPerMessage' | 'imageMimeTypes'>, locale?: string) {
    return {
        limit: formatFileSize(capabilities.maxAttachmentBytes),
        count: capabilities.maxAttachmentsPerMessage ?? 1,
        types: describeImageTypes(capabilities.imageMimeTypes, locale),
    };
}

type AttachmentLimits = Pick<ChatCapabilities, 'files' | 'images' | 'imageMimeTypes' | 'maxAttachmentBytes'>;

const DEFAULT_LIMITS: AttachmentLimits = { files: true, images: true, maxAttachmentBytes: CHAT_MAX_ATTACHMENT_BYTES };

/** Quick client-side feedback only. The backend validates the real bytes. */
export function validateAttachment(file: Pick<File, 'name' | 'size' | 'type'>, limits: AttachmentLimits = DEFAULT_LIMITS): ChatAttachmentError | undefined {
    const isImage = isInlineImage(file.type);

    if (file.size === 0) {
        return 'attachmentEmpty';
    }
    if (BLOCKED_EXTENSIONS.has(file.name.split('.').pop()?.toLowerCase() ?? '')) {
        return 'attachmentBlocked';
    }
    if (isImage ? !limits.images || (limits.imageMimeTypes && !limits.imageMimeTypes.includes(file.type)) : !limits.files) {
        return 'attachmentUnsupported';
    }
    if (file.size > limits.maxAttachmentBytes) {
        return 'attachmentTooLarge';
    }

    return undefined;
}

/** SVG is sent as a plain file: it can carry script if a browser ever opens it directly. */
export function isInlineImage(mimeType: string): boolean {
    return mimeType.startsWith('image/') && mimeType !== 'image/svg+xml';
}

export function filterConversations(
    conversations: ChatConversation[],
    kind: ChatConversationKind | 'all',
    query: string,
): ChatConversation[] {
    const needle = query.trim().toLowerCase();

    return conversations.filter((conversation) => {
        if (kind !== 'all' && conversation.kind !== kind) {
            return false;
        }

        return !needle
            || conversation.title.toLowerCase().includes(needle)
            || (conversation.orderCode ?? '').toLowerCase().includes(needle);
    });
}

/** Identifies one message to send. A retry reuses it, so the backend saves the message once. */
export function createClientId(): string {
    return `local-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** A message's images (or its one file or voice clip), in order. */
export function attachmentsOf(message: Pick<ChatMessage, 'attachment' | 'attachments'>): ChatAttachment[] {
    return message.attachments?.length ? message.attachments : message.attachment ? [message.attachment] : [];
}

/** Without a server URL the local preview is the only way to show what was sent. `previews` are in the order sent. */
export function withLocalPreviews(message: ChatMessage, previews: Array<string | undefined>): ChatMessage {
    const withPreview = (attachment: ChatAttachment, index: number): ChatAttachment => (attachment.url || !previews[index]
        ? attachment
        : { ...attachment, url: previews[index], isProtected: false });

    return {
        ...message,
        ...(message.attachment ? { attachment: withPreview(message.attachment, 0) } : {}),
        ...(message.attachments ? { attachments: message.attachments.map(withPreview) } : {}),
    };
}

/** How many people reacted with this emoji. */
export function reactionCount(reaction: ChatReaction): number {
    return reaction.count ?? reaction.userIds.length;
}

/** Whether I reacted with this emoji. */
export function isMyReaction(reaction: ChatReaction, meId: string): boolean {
    return reaction.mine ?? reaction.userIds.includes(meId);
}

/**
 * `message` with my `emoji` reaction switched on or off, as the server will answer. Used to show a
 * reaction at once and roll it back if the server refuses.
 */
export function withMyReaction(message: ChatMessage, emoji: string, meId: string, meName: string, active: boolean): ChatMessage {
    const existing = message.reactions.find(reaction => reaction.emoji === emoji);
    const wasMine = existing ? isMyReaction(existing, meId) : false;

    if (wasMine === active) {
        return message;
    }

    const count = (existing ? reactionCount(existing) : 0) + (active ? 1 : -1);
    const userIds = active ? [...(existing?.userIds ?? []), meId] : (existing?.userIds ?? []).filter(id => id !== meId);
    const names = [...(existing?.names ?? [])];

    if (active) {
        names.push(meName);
    }
    else if (names.includes(meName)) {
        // Someone else may share my name: drop one copy only.
        names.splice(names.indexOf(meName), 1);
    }
    const next: ChatReaction = { emoji, userIds, count, mine: active, names };

    if (count <= 0) {
        return { ...message, reactions: message.reactions.filter(reaction => reaction.emoji !== emoji) };
    }

    return {
        ...message,
        reactions: existing
            ? message.reactions.map(reaction => (reaction.emoji === emoji ? next : reaction))
            : [...message.reactions, next],
    };
}

/** Sequences are fixed-width sortable strings (ULID-like); decimal ones are compared as numbers. */
export function isAfter(sequence: string | null | undefined, than: string | null | undefined): boolean {
    if (!sequence) {
        return false;
    }
    if (!than) {
        return true;
    }
    try {
        return BigInt(sequence) > BigInt(than);
    }
    catch {
        return sequence > than;
    }
}
