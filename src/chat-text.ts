'use client';

import { createContext, use } from 'react';

import type { ChatMessage } from './chat.type.ts';

/**
 * English text for every string the chat shows. The host app translates through
 * `ChatProvider`'s `translate`, and anything it leaves untranslated falls back to this.
 */
export const CHAT_COPY = {
    actionCopy: 'Copy text',
    actionDelete: 'Delete',
    actionEdit: 'Edit',
    actionMore: 'More actions',
    actionReact: 'Add reaction',
    actionReply: 'Reply',
    alertDesktop: 'Browser notifications',
    alertDesktopBlocked: 'Notifications are blocked in your browser settings.',
    alertSound: 'Message sound',
    alertsTitle: 'Notification settings',
    attachFile: 'Photo or file',
    attachMenu: 'Attach',
    chatMembers: 'In this chat: {names}',
    chatMembersYou: 'you',
    attachmentBlocked: 'This file type can\'t be sent.',
    attachmentEmpty: 'This file is empty.',
    /** Too many photos for one message. */
    attachmentLimit: 'You can send up to {count} photos in one message.',
    attachmentTooLarge: 'Files can be up to {limit}.',
    attachmentUnsupported: 'This file type can\'t be sent here.',
    attachPhoto: 'Photo',
    back: 'Back to conversations',
    cancel: 'Cancel',
    chatMigrating: 'Chat is moving, back in a few minutes.',
    chatUnavailable: 'Chat is unavailable right now.',
    close: 'Close',
    connectionReconnecting: 'Connection lost. Reconnecting…',
    conversationEmpty: 'No conversations found.',
    conversationLoadMore: 'Show more',
    conversationSearch: 'Search conversations',
    conversationSearchStaff: 'Order code or email',
    /** Placeholder when every conversation can be searched. */
    conversationSearchAll: 'Order code or email',
    /** Placeholder when the server search lists General chats only: it matches the customer's email only. */
    conversationSearchEmail: 'Customer email',
    conversationsAll: 'All',
    conversationsGeneral: 'General',
    conversationsOrders: 'Orders',
    conversationsTitle: 'Messages',
    copied: 'Copied',
    dayToday: 'Today',
    dayYesterday: 'Yesterday',
    deleteConfirmBody: 'This can\'t be undone.',
    deleteConfirmTitle: 'Delete this message?',
    discard: 'Discard',
    downloadFile: 'Download {name}',
    dropFiles: 'Drop files to send',
    edited: 'edited',
    editingMessage: 'Editing message',
    emojiPicker: 'Add emoji',
    failureAttachmentExpired: 'This image expired. Retry or remove it.',
    failureChatUnavailable: 'Chat is unavailable right now.',
    failureInvalidInput: 'This message can\'t be sent.',
    failureMigrating: 'Chat is moving, back in a few minutes.',
    failureNotStarted: 'The customer hasn\'t started this chat yet.',
    failureOrderUnavailable: 'This order isn\'t available in chat.',
    failureOrderUnpaid: 'Order chat starts after payment.',
    failureRateLimited: 'You\'re sending too fast. Wait a moment, then retry.',
    failureSignedOut: 'Please log in again.',
    failureStaleState: 'A newer message arrived. Check it, then try again.',
    failureTemporary: 'Couldn\'t reach chat. Retry in a moment.',
    fileUnavailable: 'File no longer available',
    genericError: 'Something went wrong. Please try again.',
    /** Composer photo tray: stops an upload in progress. */
    imageCancel: 'Cancel upload',
    /** Composer photo tray: the upload failed. */
    imageFailed: 'Upload failed',
    /** Composer photo tray: takes out a photo that is uploaded or failed. */
    imageRemove: 'Remove photo',
    /** Composer photo tray: uploads a failed photo again. */
    imageRetry: 'Retry upload',
    imageUnavailable: 'Image unavailable',
    /** A photo whose real content isn't an accepted image type. `{types}`: e.g. "JPG, PNG, or WebP". */
    imageUnsupported: 'This file type isn\'t supported. Send a {types} photo.',
    /** Composer photo tray, for screen readers: a photo still uploading. */
    imageUploading: 'Uploading {name}',
    liveSupport: 'Live Support',
    /** The launcher button's name while chats are unread. `{count}` is 2 or more. */
    liveSupportUnread: 'Live Support, {count} unread',
    /** The same for exactly one unread message. */
    liveSupportUnreadOne: 'Live Support, 1 unread',
    loadFailed: 'Chat failed to load.',
    loadingOlder: 'Loading earlier messages…',
    locationDenied: 'We couldn\'t get your location. Check your browser permissions.',
    locationOpen: 'Open in maps',
    locationSend: 'Share location',
    locationShareBody: 'Support will see your current location.',
    locationShareConfirm: 'Share',
    locationShareTitle: 'Share your location?',
    locationTitle: 'Shared location',
    messageDeleted: 'This message was deleted.',
    messageInput: 'Type a message…',
    /** Placeholder in the classic look. */
    messageInputClassic: 'Say something...',
    newMessages: '{count} new',
    notSent: 'Not sent',
    online: 'Online',
    offline: 'Offline',
    previewFile: 'File',
    previewImage: 'Photo',
    /** An image-only quote with several images. */
    previewImages: 'Photo × {count}',
    previewLocation: 'Location',
    previewVoice: 'Voice message',
    readTick: 'Read',
    /** Staff: tooltip on "Read" and "Sent", where the customer is not the only one who reads. */
    readByCustomer: 'Read by the customer',
    notReadByCustomer: 'Not read by the customer yet',
    replyingTo: 'Replying to {name}',
    /** The quoted message was removed. */
    replyUnavailable: 'Original message unavailable',
    retry: 'Retry',
    save: 'Save',
    scrollToBottom: 'Go to latest messages',
    searchClose: 'Close search',
    searchCount: '{current} of {total}',
    searchEmpty: 'No results',
    searchNext: 'Next result',
    searchOpen: 'Search in conversation',
    searchPlaceholder: 'Search messages',
    searchPrevious: 'Previous result',
    send: 'Send',
    /** Staff: the other agents who have opened the chat this far. */
    seenBy: 'Seen by {names}',
    sendingTick: 'Sending',
    sentTick: 'Sent',
    /** Tooltip on "Sent". */
    sentTickHint: 'Sent, not read yet',
    /** General chat header (customer side) before any agent has replied in the current case. */
    supportWillReply: 'Our support team will reply here',
    /** Names the list that `/` opens above the message box (staff). */
    templates: 'Message templates',
    templatesHint: '↑ ↓ to choose, Tab or Enter to insert, Esc to close',
    templatesHintLanguages: '↑ ↓ to choose, ← → for the language, Tab or Enter to insert, Esc to close',
    templateLanguage: 'Language of the text',
    templateCustomerLanguage: 'The customer\'s language',
    templateTooLong: 'With this template the message would be too long. The limit is {limit} characters.',
    typingOne: '{name} is typing…',
    typingMany: 'Several people are typing…',
    /** Read by screen readers on a conversation with unread messages. `{count}` is 2 or more. */
    unreadCount: '{count} unread',
    /** The same for exactly one unread message. */
    unreadCountOne: '1 unread',
    unreadDivider: 'Unread messages',
    unreadOrders: 'Unread order chats',
    unreadOrdersBack: 'Back to general chat',
    voiceCancel: 'Cancel recording',
    voiceDenied: 'We couldn\'t access your microphone. Check your browser permissions.',
    voicePause: 'Pause',
    voicePlay: 'Play',
    voiceRecord: 'Record a voice message',
    voiceSend: 'Send voice message',
    voiceUnsupported: 'Voice messages aren\'t supported in this browser.',
    // Copy that already exists in the backend translations. See CHAT_EXISTING_KEYS.
    loginButton: 'Log in',
    loginRequired: 'Please log in',
    loginRequiredDescription: 'Log in to chat with our support team.',
    welcomeGeneral: 'Welcome to support.',
    welcomeGeneralHelp: 'Send us a message and we\'ll help you out.',
    welcomeOrder: 'Your order was created:',
    welcomeOrderHelp: 'Message us here for help with this order.',
} as const;

export type ChatCopyKey = keyof typeof CHAT_COPY;

export type ChatTextValues = Record<string, string | number>;

export function interpolateChatCopy(template: string, values?: ChatTextValues): string {
    if (!values) {
        return template;
    }

    return template.replace(/\{(\w+)\}/g, (placeholder, name: string) => String(values[name] ?? placeholder));
}

/** Returns the translation for a chat text key, or `undefined` to use the English default. */
export type ChatTranslate = (key: ChatCopyKey, values?: ChatTextValues) => string | undefined;

export function createChatText(translate?: ChatTranslate, locale = 'en-US') {
    return {
        /** BCP 47 locale for dates and numbers. */
        locale,
        text(key: ChatCopyKey, values?: ChatTextValues): string {
            return translate?.(key, values) ?? interpolateChatCopy(CHAT_COPY[key], values);
        },
    };
}

export type ChatText = ReturnType<typeof createChatText>;

export const ChatTextContext = createContext<ChatText>(createChatText());

export function useChatText(): ChatText {
    return use(ChatTextContext);
}

/** One-line description of a message, for notifications, the inbox and reply quotes. */
export function getMessagePreview(message: Pick<ChatMessage, 'kind' | 'text' | 'deletedAt'>, { text }: Pick<ChatText, 'text'>): string {
    if (message.deletedAt) {
        return text('messageDeleted');
    }

    switch (message.kind) {
        case 'image':
            return message.text || text('previewImage');
        case 'file':
            return message.text || text('previewFile');
        case 'voice':
            return text('previewVoice');
        case 'location':
            return text('previewLocation');
        default:
            return message.text;
    }
}
