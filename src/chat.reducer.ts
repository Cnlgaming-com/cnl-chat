import type { ChatConversation, ChatFailureReason, ChatMessage, ChatUser } from './chat.type.ts';

export interface ChatThreadState {
    status: 'loading' | 'ready' | 'error';
    loadFailure?: ChatFailureReason;
    messages: ChatMessage[];
    hasMore: boolean;
    isLoadingOlder: boolean;
    typingUsers: ChatUser[];
    peerLastReadAt?: string;
    peerLastReadSequence?: string;
    /** Frozen when the thread opens, so the divider doesn't move as messages get read. */
    unreadAnchorId?: string;
}

export type ChatThreadAction
    = | { type: 'load-start' }
        | { type: 'load-success'; messages: ChatMessage[]; hasMore: boolean; unreadAnchorId?: string }
        | { type: 'load-error'; reason?: ChatFailureReason }
        | { type: 'older-start' }
        | { type: 'older-success'; messages: ChatMessage[]; hasMore: boolean }
        | { type: 'older-error' }
        | { type: 'upsert'; message: ChatMessage }
        | { type: 'complete'; message: ChatMessage }
        | { type: 'patch'; clientId: string; patch: Partial<ChatMessage> }
        | { type: 'resend'; clientId: string }
        | { type: 'remove'; clientId: string }
        | { type: 'typing'; user: ChatUser; isTyping: boolean }
        | { type: 'read'; readAt?: string; sequence?: string };

export function createThreadState({ peerLastReadAt, peerLastReadSequence }: Pick<ChatConversation, 'peerLastReadAt' | 'peerLastReadSequence'> = {}): ChatThreadState {
    return {
        status: 'loading',
        messages: [],
        hasMore: false,
        isLoadingOlder: false,
        typingUsers: [],
        ...(peerLastReadAt ? { peerLastReadAt } : {}),
        ...(peerLastReadSequence ? { peerLastReadSequence } : {}),
    };
}

function sortByCreatedAt(messages: ChatMessage[]): ChatMessage[] {
    return [...messages].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * Inserts or replaces a message. A live refetch can deliver the server copy of my own message
 * before its send call returns, so every copy matching the id or the client id is collapsed into
 * one. The client id is kept so the bubble isn't remounted.
 */
function upsertMessage(messages: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
    const matches = (message: ChatMessage) => message.id === incoming.id
        || (!!incoming.clientId && message.clientId === incoming.clientId);
    const previous = messages.find(matches);
    const merged = !incoming.clientId && previous?.clientId ? { ...incoming, clientId: previous.clientId } : incoming;

    return sortByCreatedAt([...messages.filter(message => !matches(message) && !(merged.clientId && message.clientId === merged.clientId)), merged]);
}

/** The local copy of a message that isn't known as saved. Once it is, a late failure of its send changes nothing. */
function isUnsent(message: ChatMessage, clientId: string): boolean {
    return message.clientId === clientId && message.delivery !== 'sent';
}

/** Leaves out the local copies of messages that `loaded` has as saved. */
function withoutSentCopies(messages: ChatMessage[], loaded: ChatMessage[]): ChatMessage[] {
    const saved = new Set(loaded.flatMap(({ clientId, delivery }) => (clientId && delivery === 'sent' ? [clientId] : [])));

    return messages.filter(({ clientId, delivery }) => delivery === 'sent' || !clientId || !saved.has(clientId));
}

export function threadReducer(state: ChatThreadState, action: ChatThreadAction): ChatThreadState {
    switch (action.type) {
        case 'load-start': {
            const { loadFailure: _loadFailure, ...rest } = state;

            return { ...rest, status: 'loading' };
        }
        case 'load-success': {
            // Keep what arrived while loading (live messages, sends started early by drop or paste),
            // but let the loaded copy win for anything the page already has.
            const loadedIds = new Set(action.messages.map(message => message.id));
            const extra = withoutSentCopies(state.messages.filter(message => !loadedIds.has(message.id)), action.messages);
            const { loadFailure: _loadFailure, ...rest } = state;

            return {
                ...rest,
                status: 'ready',
                messages: extra.reduce(upsertMessage, sortByCreatedAt(action.messages)),
                hasMore: action.hasMore,
                ...(action.unreadAnchorId ? { unreadAnchorId: action.unreadAnchorId } : {}),
            };
        }
        case 'load-error':
            return {
                ...state,
                status: 'error',
                ...(action.reason ? { loadFailure: action.reason } : {}),
            };
        case 'older-start':
            return { ...state, isLoadingOlder: true };
        case 'older-success': {
            const known = new Set(state.messages.map(message => message.id));

            return {
                ...state,
                isLoadingOlder: false,
                hasMore: action.hasMore,
                messages: sortByCreatedAt([...action.messages.filter(message => !known.has(message.id)), ...withoutSentCopies(state.messages, action.messages)]),
            };
        }
        case 'older-error':
            return { ...state, isLoadingOlder: false };
        case 'upsert':
            return {
                ...state,
                messages: upsertMessage(state.messages, action.message),
                // A message from someone means they have stopped typing it.
                typingUsers: state.typingUsers.filter(user => user.id !== action.message.senderId),
            };
        case 'complete':
            // The answer to a send whose message is shown already, with newer reactions and working photos.
            return {
                ...state,
                messages: state.messages.map((message) => {
                    if (message.id !== action.message.id) {
                        return message;
                    }

                    const { clientId, reactions, replyTo, attachment, attachments } = message;

                    return {
                        ...message,
                        ...action.message,
                        reactions,
                        ...(clientId ? { clientId } : {}),
                        ...(replyTo ? { replyTo } : {}),
                        ...(attachment ? { attachment } : {}),
                        ...(attachments ? { attachments } : {}),
                    };
                }),
            };
        case 'patch':
            return {
                ...state,
                messages: state.messages.map(message => (isUnsent(message, action.clientId) ? { ...message, ...action.patch } : message)),
            };
        case 'resend':
            return {
                ...state,
                messages: state.messages.map((message) => {
                    if (!isUnsent(message, action.clientId)) {
                        return message;
                    }

                    const { failureReason: _failureReason, ...rest } = message;

                    return { ...rest, delivery: 'sending' };
                }),
            };
        case 'remove':
            return { ...state, messages: state.messages.filter(message => !isUnsent(message, action.clientId)) };
        case 'typing': {
            const others = state.typingUsers.filter(user => user.id !== action.user.id);

            return { ...state, typingUsers: action.isTyping ? [...others, action.user] : others };
        }
        case 'read': {
            // A read mark only moves forward.
            const { readAt, sequence } = action;
            const isNewerTime = !!readAt && !(state.peerLastReadAt && Date.parse(state.peerLastReadAt) >= Date.parse(readAt));
            const isNewerSequence = !!sequence && !(state.peerLastReadSequence && state.peerLastReadSequence >= sequence);

            if (!isNewerTime && !isNewerSequence) {
                return state;
            }

            return {
                ...state,
                ...(isNewerTime ? { peerLastReadAt: readAt } : {}),
                ...(isNewerSequence ? { peerLastReadSequence: sequence } : {}),
            };
        }
        default:
            return state;
    }
}

/**
 * Keeps the inbox newest-first and free of duplicates. `byRemoteId`: chats with the same time go by
 * their backend id, the greater first, like the backend's pages. Otherwise the latest update goes first.
 */
export function upsertConversation(conversations: ChatConversation[], incoming: ChatConversation, byRemoteId = false): ChatConversation[] {
    const tie = (a: ChatConversation, b: ChatConversation) => {
        const [aId, bId] = [a.remoteId ?? '', b.remoteId ?? ''];

        return !byRemoteId || aId === bId ? 0 : aId > bId ? -1 : 1;
    };

    return [incoming, ...conversations.filter(conversation => conversation.id !== incoming.id)]
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || tie(a, b));
}
