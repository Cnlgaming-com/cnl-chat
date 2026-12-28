import type {
    ChatAttachment,
    ChatCapabilities,
    ChatConnectionStatus,
    ChatConversation,
    ChatEvent,
    ChatEventListener,
    ChatMessage,
    ChatMessageDraft,
    ChatOpenParams,
    ChatTransport,
    ChatUser,
} from './chat.type.ts';

import { ChatCancelledError } from './chat-transport.error.ts';
import { DEFAULT_SUPPORT_TEAM_NAME } from './chat.util.ts';

/** The mock supports every feature, so the preview shows the full UI. */
export const MOCK_CHAT_CAPABILITIES: ChatCapabilities = {
    reply: true,
    edit: true,
    delete: true,
    reactions: true,
    search: true,
    typing: true,
    presence: true,
    voice: true,
    location: true,
    files: true,
    images: true,
    maxAttachmentBytes: 25 * 1024 * 1024,
    maxAttachmentsPerMessage: 3,
};

const SUPPORT: ChatUser = { id: 'mock-support', name: 'Cnlgaming Support' };
const AGENT_MAI: ChatUser = { id: 'mock-agent-mai', name: 'Mai' };
const AGENT_BAO: ChatUser = { id: 'mock-agent-bao', name: 'Bao' };
const PAGE_SIZE = 30;
const HOUR_MS = 60 * 60 * 1000;

const SAMPLE_IMAGE = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><rect width="480" height="270" fill="#116360"/><text x="240" y="145" fill="#7cf3e0" font-family="sans-serif" font-size="24" text-anchor="middle">Delivery screenshot</text></svg>',
)}`;

const AUTO_REPLIES = [
    'Thanks for the message. Let me check that for you.',
    'Got it. This usually takes about 15 minutes.',
    'All done on our side. Anything else I can help with?',
];

export interface MockChatTransportOptions {
    latencyMs?: number;
    typingMs?: number;
    autoReply?: boolean;
    /** `true` to simulate the staff (admin) side. Defaults to `false` (customer). */
    isStaff?: boolean;
    /** Display name for the support team identity. Defaults to `'Cnlgaming Support'`. */
    supportTeamName?: string;
}

export interface MockChatTransport extends ChatTransport {
    /** Preview controls. Nothing here is part of the `ChatTransport` contract. */
    /** `from` defaults to the support account; pass another person to make a group. */
    simulateIncoming: (conversationId: string, text?: string, from?: ChatUser) => void;
    setFailSends: (shouldFail: boolean) => void;
    setFailConnect: (shouldFail: boolean) => void;
    setConnection: (status: ChatConnectionStatus) => void;
}

interface MockThread {
    conversation: ChatConversation;
    messages: ChatMessage[];
}

/** In-memory backend for the preview page and tests. Never ships to customers. */
export function createMockChatTransport(options: MockChatTransportOptions = {}): MockChatTransport {
    const { latencyMs = 250, typingMs = 1200, autoReply = true, isStaff = false } = options;
    const supportTeamName = options.supportTeamName?.trim() || DEFAULT_SUPPORT_TEAM_NAME;
    const support: ChatUser = { id: SUPPORT.id, name: supportTeamName };
    const listeners = new Set<ChatEventListener>();
    const threads = new Map<string, MockThread>();
    /** What only happens while connected: `disconnect` stops it. */
    const timers = new Set<ReturnType<typeof setTimeout>>();
    /** Requests on their way, which outlast a reconnect as real ones do. They end with their user. */
    const requests = new Set<ReturnType<typeof setTimeout>>();
    let me: ChatUser = { id: 'mock-me', name: 'You' };
    let sequence = 0;
    let replyIndex = 0;
    let failSends = false;
    let failConnect = false;

    const emit = (event: ChatEvent) => listeners.forEach(listener => listener(event));

    const later = (callback: () => void, delay: number, group = timers) => {
        const timer = setTimeout(() => {
            group.delete(timer);
            callback();
        }, delay);
        group.add(timer);
    };

    const respond = <T>(produce: () => T, group = requests): Promise<T> => new Promise((resolve, reject) => {
        later(() => {
            try {
                resolve(produce());
            }
            catch (error) {
                reject(error);
            }
        }, latencyMs, group);
    });

    const nextId = () => {
        sequence += 1;

        return `mock-${sequence}`;
    };

    const threadOf = (conversationId: string): MockThread => {
        const thread = threads.get(conversationId);

        if (!thread) {
            throw new Error(`Unknown conversation: ${conversationId}`);
        }

        return thread;
    };

    const messageOf = (thread: MockThread, messageId: string): ChatMessage => {
        const message = thread.messages.find(item => item.id === messageId);

        if (!message) {
            throw new Error(`Unknown message: ${messageId}`);
        }

        return message;
    };

    const nextSequence = () => String(sequence).padStart(10, '0');

    const buildMessage = (conversationId: string, sender: ChatUser, text: string, createdAt: string, extra: Partial<ChatMessage> = {}): ChatMessage => {
        const id = nextId();
        const role = extra.senderRole
            ?? (extra.kind === 'system'
                ? 'system'
                : sender.id === me.id
                    ? (isStaff ? 'staff' : 'customer')
                    : (isStaff ? 'customer' : 'staff'));

        return {
            id,
            conversationId,
            senderId: sender.id,
            senderName: sender.name,
            senderRole: role,
            kind: 'text',
            text,
            reactions: [],
            sequence: nextSequence(),
            createdAt,
            delivery: 'sent',
            ...extra,
        };
    };

    const replaceMessage = (thread: MockThread, updated: ChatMessage): ChatMessage => {
        thread.messages = thread.messages.map(item => (item.id === updated.id ? updated : item));
        if (thread.conversation.lastMessage?.id === updated.id) {
            thread.conversation = { ...thread.conversation, lastMessage: updated };
            emit({ type: 'conversation', conversation: thread.conversation });
        }
        emit({ type: 'message:updated', message: updated });

        return updated;
    };

    const appendMessage = (thread: MockThread, message: ChatMessage, countsAsUnread: boolean) => {
        thread.messages.push(message);
        thread.conversation = {
            ...thread.conversation,
            lastMessage: message,
            updatedAt: message.createdAt,
            unreadCount: thread.conversation.unreadCount + (countsAsUnread ? 1 : 0),
        };
        emit({ type: 'message:new', message });
        emit({ type: 'conversation', conversation: thread.conversation });
    };

    const createThread = (conversation: Omit<ChatConversation, 'participants' | 'unreadCount' | 'updatedAt'>): MockThread => {
        const thread: MockThread = {
            conversation: { ...conversation, participants: [me, support], unreadCount: 0, updatedAt: new Date().toISOString() },
            messages: [],
        };
        threads.set(conversation.id, thread);

        return thread;
    };

    const seed = () => {
        threads.clear();
        const now = Date.now();
        const stamp = (offsetMs: number) => new Date(now - offsetMs).toISOString();

        const general = createThread({
            id: `GENERAL-${me.id}`,
            kind: 'general',
            title: supportTeamName,
            followerNames: [AGENT_MAI.name, AGENT_BAO.name],
            following: isStaff,
        });
        for (let index = 60; index > 0; index -= 1) {
            const fromMe = index % 3 === 0;
            const sender = fromMe ? me : (index === 2 ? AGENT_MAI : index === 1 ? AGENT_BAO : support);
            general.messages.push(buildMessage(
                general.conversation.id,
                sender,
                fromMe ? `Earlier question number ${61 - index}` : `Earlier answer number ${61 - index}, see https://cnlgaming.com/en/topup`,
                stamp((index + 2) * 6 * HOUR_MS),
                { senderRole: fromMe ? (isStaff ? 'staff' : 'customer') : 'staff' },
            ));
        }
        const doneThrough = general.messages.at(-3)?.sequence;
        if (doneThrough) {
            general.conversation.doneThroughSequence = doneThrough;
        }
        general.conversation.lastMessage = general.messages.at(-1)!;
        general.conversation.updatedAt = stamp(3 * HOUR_MS);
        general.conversation.myLastReadAt = stamp(0);
        general.conversation.peerLastReadAt = stamp(0);

        const order = createThread({ id: 'ORDER-48213', kind: 'order', title: 'CNL-48213', orderCode: 'CNL-48213' });
        const question = buildMessage(order.conversation.id, me, 'Hi, how long will delivery take?', stamp(50 * 60 * 1000));
        const answer = buildMessage(order.conversation.id, AGENT_MAI, 'About 15 minutes. I\'ll message you when it\'s done.', stamp(48 * 60 * 1000), {
            senderRole: 'staff',
            reactions: [{ emoji: '👍', userIds: [me.id] }],
        });
        const proof = buildMessage(order.conversation.id, AGENT_MAI, '', stamp(9 * 60 * 1000), {
            senderRole: 'staff',
            kind: 'image',
            attachment: { url: SAMPLE_IMAGE, name: 'delivery.svg', size: 48210, mimeType: 'image/png' },
        });
        const done = buildMessage(order.conversation.id, AGENT_MAI, 'Your order is delivered. Here is the receipt.', stamp(8 * 60 * 1000), {
            senderRole: 'staff',
        });
        order.messages.push(question, answer, proof, done);
        order.conversation.lastMessage = done;
        order.conversation.updatedAt = done.createdAt;
        order.conversation.myLastReadAt = answer.createdAt;
        order.conversation.peerLastReadAt = question.createdAt;
        order.conversation.unreadCount = 2;

        const older = createThread({ id: 'ORDER-47120', kind: 'order', title: 'CNL-47120', orderCode: 'CNL-47120' });
        const closed = buildMessage(older.conversation.id, AGENT_BAO, 'Thanks for shopping with us!', stamp(72 * HOUR_MS), {
            senderRole: 'staff',
        });
        older.messages.push(closed);
        older.conversation.lastMessage = closed;
        older.conversation.updatedAt = closed.createdAt;
        older.conversation.myLastReadAt = closed.createdAt;
    };

    const simulateIncoming: MockChatTransport['simulateIncoming'] = (conversationId, text, from = support) => {
        const thread = threadOf(conversationId);
        const reply = text ?? AUTO_REPLIES[replyIndex % AUTO_REPLIES.length] ?? '';
        replyIndex += 1;

        emit({ type: 'typing', conversationId, user: from, isTyping: true });
        later(() => {
            emit({ type: 'typing', conversationId, user: from, isTyping: false });
            appendMessage(thread, buildMessage(conversationId, from, reply, new Date().toISOString()), true);
        }, typingMs);
    };

    return {
        capabilities: MOCK_CHAT_CAPABILITIES,
        isStaff,
        supportTeamName,
        async connect(user) {
            // Reconnecting must keep the conversation, like a real backend would.
            if (threads.size === 0 || me.id !== user.id) {
                requests.forEach(clearTimeout);
                requests.clear();
                me = user;
                seed();
            }
            await respond(() => {
                if (failConnect) {
                    throw new Error('Mock connection failure');
                }
            }, timers);
            emit({ type: 'connection', status: 'connected' });
            emit({ type: 'presence', userId: SUPPORT.id, isOnline: true });
        },
        disconnect() {
            timers.forEach(clearTimeout);
            timers.clear();
        },
        subscribe(listener) {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        listConversations: (params?: { search?: string }) => respond(() => {
            const needle = params?.search?.trim().toLowerCase();

            return [...threads.values()]
                .map(thread => thread.conversation)
                .filter(conversation => !needle
                    || conversation.title.toLowerCase().includes(needle)
                    || conversation.id.toLowerCase().includes(needle)
                    || (conversation.orderCode?.toLowerCase().includes(needle) ?? false))
                .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        }),
        openConversation: (params: ChatOpenParams) => respond(() => {
            const id = params.orderId ? `ORDER-${params.orderId}` : params.customerId ? `GENERAL-${params.customerId}` : `GENERAL-${me.id}`;
            const existing = threads.get(id);

            if (existing) {
                return existing.conversation;
            }

            const code = params.orderCode ?? params.orderId ?? '';

            return createThread(params.orderId
                ? { id, kind: 'order', title: code, orderCode: code }
                : { id, kind: 'general', title: supportTeamName }).conversation;
        }),
        listMessages: (conversationId, { beforeId, limit = PAGE_SIZE } = {}) => respond(() => {
            const { messages } = threadOf(conversationId);
            const found = beforeId ? messages.findIndex(message => message.id === beforeId) : messages.length;
            const end = found < 0 ? messages.length : found;
            const start = Math.max(0, end - limit);

            return { messages: messages.slice(start, end), hasMore: start > 0 };
        }),
        sendMessage: (draft: ChatMessageDraft) => respond(() => {
            if (failSends) {
                throw new Error('Mock send failure');
            }

            const thread = threadOf(draft.conversationId);
            const replied = draft.replyToId ? messageOf(thread, draft.replyToId) : undefined;
            const attachment = draft.attachment ?? draft.attachments?.[0];
            const message = buildMessage(draft.conversationId, me, draft.text, new Date().toISOString(), {
                clientId: draft.clientId,
                kind: draft.kind,
                ...(draft.attachments ? { attachments: draft.attachments } : {}),
                ...(attachment ? { attachment } : {}),
                ...(draft.location ? { location: draft.location } : {}),
                ...(replied
                    ? { replyTo: { messageId: replied.id, senderName: replied.senderName, kind: replied.kind, text: replied.text } }
                    : {}),
            });

            appendMessage(thread, message, false);

            if (autoReply) {
                later(() => {
                    const readAt = new Date().toISOString();
                    thread.conversation = { ...thread.conversation, peerLastReadAt: readAt };
                    emit({ type: 'read', conversationId: draft.conversationId, userId: SUPPORT.id, readAt });
                }, typingMs / 2);
                later(() => simulateIncoming(draft.conversationId), typingMs);
            }

            return message;
        }),
        editMessage: (conversationId, messageId, text) => respond(() => {
            const thread = threadOf(conversationId);

            return replaceMessage(thread, { ...messageOf(thread, messageId), text, editedAt: new Date().toISOString() });
        }),
        deleteMessage: (conversationId, messageId) => respond(() => {
            const thread = threadOf(conversationId);
            const { attachment: _attachment, location: _location, replyTo: _replyTo, ...rest } = messageOf(thread, messageId);

            return replaceMessage(thread, { ...rest, text: '', reactions: [], deletedAt: new Date().toISOString() });
        }),
        toggleReaction: (conversationId, messageId, emoji) => respond(() => {
            const thread = threadOf(conversationId);
            const message = messageOf(thread, messageId);
            const existing = message.reactions.find(reaction => reaction.emoji === emoji);
            const others = message.reactions.filter(reaction => reaction.emoji !== emoji);
            const userIds = existing?.userIds.includes(me.id)
                ? existing.userIds.filter(id => id !== me.id)
                : [...(existing?.userIds ?? []), me.id];

            return replaceMessage(thread, {
                ...message,
                reactions: userIds.length > 0 ? [...others, { emoji, userIds }] : others,
            });
        }),
        markRead: (conversationId, { createdAt: readAt }) => respond(() => {
            const thread = threadOf(conversationId);
            thread.conversation = { ...thread.conversation, unreadCount: 0, myLastReadAt: readAt };
            emit({ type: 'conversation', conversation: thread.conversation });
        }),
        setTyping() {
            // The mock support agent doesn't react to the customer typing.
        },
        searchMessages: (conversationId, query) => respond(() => {
            const needle = query.trim().toLowerCase();

            return threadOf(conversationId).messages.filter(message => !message.deletedAt && message.text.toLowerCase().includes(needle)).reverse();
        }),
        uploadAttachment: (_conversationId, file, onProgress, signal) => new Promise<ChatAttachment>((resolve, reject) => {
            let percent = 0;

            const tick = () => {
                if (signal?.aborted) {
                    reject(new ChatCancelledError());

                    return;
                }
                if (failSends) {
                    reject(new Error('Mock upload failure'));

                    return;
                }

                percent += 25;
                onProgress(percent);

                if (percent >= 100) {
                    resolve({
                        id: `mock-attachment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                        url: URL.createObjectURL(file),
                        name: file.name,
                        size: file.size,
                        mimeType: file.type || 'application/octet-stream',
                    });

                    return;
                }

                later(tick, latencyMs, requests);
            };

            signal?.addEventListener('abort', () => reject(new ChatCancelledError()), { once: true });
            later(tick, latencyMs, requests);
        }),
        discardAttachment: async () => undefined,
        simulateIncoming,
        setFailSends(shouldFail) {
            failSends = shouldFail;
        },
        setFailConnect(shouldFail) {
            failConnect = shouldFail;
        },
        setConnection(status) {
            emit({ type: 'connection', status });
        },
    };
}
