'use client';

import type { ReactNode } from 'react';

import { message as antdMessage } from 'antd';
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ChatAlertPreferences } from './chat-alert.util.ts';
import type { ChatTranslate } from './chat-text.ts';
import type { ChatCapabilities, ChatConnectionStatus, ChatConversation, ChatMessage, ChatTransport, ChatUnreadSummary, ChatUser } from './chat.type.ts';

import { DEFAULT_ALERT_PREFERENCES, loadAlertPreferences, playMessageSound, saveAlertPreferences, showDesktopNotification } from './chat-alert.util.ts';
import { ChatAccountReadyContext, ChatDraftsContext, ChatDraftStore } from './chat-drafts.ts';
import { ChatTextContext, createChatText, getMessagePreview } from './chat-text.ts';
import { getFailureReason } from './chat-transport.error.ts';
import type { ChatAppearance } from './chat-theme.ts';

import { upsertConversation } from './chat.reducer.ts';
import { DEFAULT_SUPPORT_TEAM_NAME } from './chat.util.ts';

interface ChatContextValue {
    transport: ChatTransport;
    capabilities: ChatCapabilities;
    /** `null` when logged out. */
    me: ChatUser | null;
    connection: ChatConnectionStatus;
    conversations: ChatConversation[];
    totalUnread: number;
    /** Unread messages over all my chats. `null` when the backend doesn't say. */
    unread: ChatUnreadSummary | null;
    isUserOnline: (userId: string) => boolean;
    retryConnection: () => void;
    alertPreferences: ChatAlertPreferences;
    setAlertPreferences: (preferences: ChatAlertPreferences) => void;
    /** Marks a conversation as on screen: no alerts, and live updates on. Returns the release function. */
    watchConversation: (conversationId: string) => () => void;
    notify: ChatNotify;
    /** What a logged-out visitor sees in place of the chat. */
    loginPrompt: ReactNode;
    /** Whether the chat plays its own sound and shows the alert settings button. */
    alertsEnabled: boolean;
    appearance: ChatAppearance;
    /** `true` when the local user is staff (admin). */
    isStaff: boolean;
    /** Display name for the support team identity (defaults to `'Cnlgaming Support'`). */
    supportTeamName: string;
    /** Called after a message is saved. */
    onMessageSent?: ((conversation: ChatConversation, message: ChatMessage) => void) | undefined;
}

/** Short confirmations and errors, shown the host app's way. */
export interface ChatNotify {
    error: (text: string) => void;
    success: (text: string) => void;
}

const DEFAULT_NOTIFY: ChatNotify = {
    error: text => void antdMessage.error(text),
    success: text => void antdMessage.success(text),
};

const ChatContext = createContext<ChatContextValue | null>(null);

// eslint-disable-next-line react-refresh/only-export-components
export function useChat(): ChatContextValue {
    const context = use(ChatContext);

    if (!context) {
        throw new Error('useChat must be used within a ChatProvider');
    }

    return context;
}

/** Chime for messages from others, unless they're already on screen in a visible tab. */
// eslint-disable-next-line react-refresh/only-export-components
export function shouldAlert(message: ChatMessage, meId: string | undefined, isWatched: boolean, isPageHidden: boolean): boolean {
    return message.senderId !== meId && !message.fromMySide && message.kind !== 'system' && (!isWatched || isPageHidden);
}

export interface ChatProviderProps {
    transport: ChatTransport;
    /** `null` when logged out. */
    me: ChatUser | null;
    children?: ReactNode;
    /** Translates chat text. Return `undefined` for a key to keep its English default. */
    translate?: ChatTranslate;
    /** BCP 47 locale for dates and numbers. Defaults to `en-US`. */
    locale?: string;
    /** Defaults to AntD `message`. */
    notify?: ChatNotify;
    /** Replaces the default "log in to chat" text, e.g. with the app's login form. */
    loginPrompt?: ReactNode;
    /**
     * The chat's own message sound and its settings button. Turn off when the app rings on its own,
     * as the admin app's ringer does. Defaults to on. Browser notifications follow the user's own
     * switch (`alertPreferences.desktop`, off until they turn it on) either way.
     */
    alerts?: boolean;
    /** `dark` (default) or `classic`, the light look of the TalkJS chat it replaces. */
    appearance?: ChatAppearance;
    /** Support team display name. Overrides the transport's `supportTeamName`; defaults to `'Cnlgaming Support'`. */
    supportTeamName?: string;
    /** Called after each message is saved, e.g. to stop an alert for that conversation. */
    onMessageSent?: (conversation: ChatConversation, message: ChatMessage) => void;
}

export function ChatProvider({ transport, me, children, translate, locale, notify = DEFAULT_NOTIFY, loginPrompt, alerts = true, appearance = 'dark', supportTeamName, onMessageSent }: ChatProviderProps) {
    const [connection, setConnection] = useState<ChatConnectionStatus>('connecting');
    const [conversations, setConversations] = useState<ChatConversation[]>([]);
    const [unread, setUnread] = useState<ChatUnreadSummary | null>(null);
    const [onlineUsers, setOnlineUsers] = useState<ReadonlySet<string>>(() => new Set());
    const [alertPreferences, setPreferencesState] = useState<ChatAlertPreferences>(DEFAULT_ALERT_PREFERENCES);
    const [attempt, setAttempt] = useState(0);
    const watched = useRef(new Map<string, number>());
    const preferencesRef = useRef(alertPreferences);
    const meId = me?.id;
    const meRef = useRef(me);
    const chatText = useMemo(() => createChatText(translate, locale), [translate, locale]);
    const chatTextRef = useRef(chatText);
    const alertsRef = useRef(alerts);
    // `meId` isn't read, but another user must never get this one's drafts.
    const drafts = useMemo(() => new ChatDraftStore(transport), [transport, meId]); // eslint-disable-line react-hooks/exhaustive-deps

    /** The account, by its drafts, whose connection has been tried. The same user reconnecting stays ready. */
    const [readyAccount, setReadyAccount] = useState<ChatDraftStore | null>(null);
    const isAccountReady = !meId || readyAccount === drafts;

    // Before the connection's effect, so it is cleared first. Reconnecting as the same user keeps it.
    useEffect(() => () => drafts.clear(), [drafts]);

    useEffect(() => {
        meRef.current = me;
        chatTextRef.current = chatText;
        alertsRef.current = alerts;
    }, [me, chatText, alerts]);

    useEffect(() => {
        const stored = loadAlertPreferences();
        preferencesRef.current = stored;
        setPreferencesState(stored); // eslint-disable-line react-hooks/set-state-in-effect
    }, []);

    const setAlertPreferences = useCallback((preferences: ChatAlertPreferences) => {
        preferencesRef.current = preferences;
        setPreferencesState(preferences);
        saveAlertPreferences(preferences);
    }, []);

    useEffect(() => {
        return transport.subscribe((event) => {
            switch (event.type) {
                case 'connection':
                    setConnection(event.status);
                    break;
                case 'conversation':
                    setConversations(current => upsertConversation(current, event.conversation));
                    break;
                case 'unread':
                    setUnread(event.unread);
                    break;
                case 'presence':
                    setOnlineUsers((current) => {
                        const next = new Set(current);

                        if (event.isOnline) {
                            next.add(event.userId);
                        }
                        else {
                            next.delete(event.userId);
                        }

                        return next;
                    });
                    break;
                case 'message:new': {
                    const isWatched = (watched.current.get(event.message.conversationId) ?? 0) > 0;
                    const { sound, desktop } = preferencesRef.current;

                    if (shouldAlert(event.message, meRef.current?.id, isWatched, document.hidden)) {
                        if (sound && alertsRef.current) {
                            playMessageSound();
                        }
                        if (desktop && document.hidden) {
                            showDesktopNotification(event.message.senderName, getMessagePreview(event.message, chatTextRef.current));
                        }
                    }
                    break;
                }
                default:
                    break;
            }
        });
    }, [transport]);

    useEffect(() => {
        if (!meId) {
            return;
        }

        let cancelled = false;

        // eslint-disable-next-line react-hooks/set-state-in-effect
        setConnection('connecting');
        transport.connect(meRef.current!)
            .finally(() => {
                if (!cancelled) {
                    setReadyAccount(drafts);
                }
            })
            .then(() => transport.listConversations())
            .then((list) => {
                if (!cancelled) {
                    setConversations(list);
                    setConnection('connected');
                }
            })
            .catch((error: unknown) => {
                if (!cancelled) {
                    const reason = getFailureReason(error);

                    setConnection(reason === 'chatUnavailable' ? 'unavailable' : reason === 'migrating' ? 'migrating' : 'failed');
                }
            });

        return () => {
            cancelled = true;
            transport.disconnect();
            setConversations([]);
            setUnread(null);
        };
    }, [transport, meId, drafts, attempt]);

    const watchConversation = useCallback((conversationId: string) => {
        const map = watched.current;
        const releaseLive = transport.watch?.(conversationId);

        map.set(conversationId, (map.get(conversationId) ?? 0) + 1);

        return () => {
            map.set(conversationId, (map.get(conversationId) ?? 1) - 1);
            releaseLive?.();
        };
    }, [transport]);

    const isStaff = !!transport.isStaff;
    const resolvedSupportTeamName = supportTeamName?.trim() || transport.supportTeamName?.trim() || DEFAULT_SUPPORT_TEAM_NAME;

    const value = useMemo<ChatContextValue>(() => ({
        transport,
        capabilities: transport.capabilities,
        me,
        // Until then it is still what the user before had.
        connection: isAccountReady ? connection : 'connecting',
        conversations,
        // The summary also counts chats this page has never opened.
        totalUnread: unread?.total ?? conversations.reduce((total, conversation) => total + conversation.unreadCount, 0),
        unread,
        isUserOnline: userId => onlineUsers.has(userId),
        retryConnection: () => setAttempt(current => current + 1),
        alertPreferences,
        setAlertPreferences,
        watchConversation,
        notify,
        loginPrompt,
        alertsEnabled: alerts,
        appearance,
        isStaff,
        supportTeamName: resolvedSupportTeamName,
        onMessageSent,
    }), [transport, me, isAccountReady, connection, conversations, unread, onlineUsers, alertPreferences, setAlertPreferences, watchConversation, notify, loginPrompt, alerts, appearance, isStaff, resolvedSupportTeamName, onMessageSent]);

    return (
        <ChatContext value={value}>
            <ChatDraftsContext value={drafts}>
                <ChatAccountReadyContext value={isAccountReady}>
                    <ChatTextContext value={chatText}>{children}</ChatTextContext>
                </ChatAccountReadyContext>
            </ChatDraftsContext>
        </ChatContext>
    );
}
