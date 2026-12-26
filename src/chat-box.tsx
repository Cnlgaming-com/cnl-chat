'use client';

import { Button, Spin } from 'antd';
import { useEffect, useState } from 'react';

import type { ChatConversation, ChatFailureReason } from './chat.type.ts';

import { useChat } from './chat-provider.tsx';
import { useChatText } from './chat-text.ts';
import { chatThemeStyle } from './chat-theme.ts';
import { getFailureReason } from './chat-transport.error.ts';
import { ChatWindow } from './chat-window.tsx';

export interface ChatBoxProps {
    className?: string;
    orderId?: string;
    skipUpdateOrder?: boolean;
    orderCode?: string;
    /** Staff: customer's display name until the server supplies one. Ignored for customers. */
    customerName?: string;
    customerId?: string;
    autoFocus?: boolean;
    headerActions?: React.ReactNode;
}

/** Used when the host app passes no `loginPrompt` to `ChatProvider`. */
function DefaultLoginPrompt() {
    const { text } = useChatText();

    return (
        <div className="flex h-full min-h-64 flex-col items-center justify-center bg-(--cnl-chat-surface) px-4 text-center">
            <div className="mb-2 font-medium text-(--cnl-chat-text)">{text('loginRequired')}</div>
            <div className="text-sm text-(--cnl-chat-muted)">{text('loginRequiredDescription')}</div>
        </div>
    );
}

/** Same props as `ChatSupport`, so moving a surface to the new chat is a one-line swap. */
export function ChatBox({ className, orderId, skipUpdateOrder, orderCode, customerName, customerId, autoFocus, headerActions }: ChatBoxProps) {
    const { transport, me, connection, retryConnection, loginPrompt, appearance, capabilities, isStaff } = useChat();
    const themeStyle = chatThemeStyle(appearance);
    const { text } = useChatText();
    const [conversation, setConversation] = useState<ChatConversation | null>(null);
    /** Why opening failed; `null` while it hasn't. */
    const [openFailure, setOpenFailure] = useState<ChatFailureReason | 'unknown' | null>(null);
    const [openAttempt, setOpenAttempt] = useState(0);
    const openKey = `${orderId ?? ''}|${customerId ?? ''}`;
    /** The `openKey` that `conversation` answers. */
    const [openedKey, setOpenedKey] = useState<string | null>(null);
    const meId = me?.id;
    const [shownFor, setShownFor] = useState(meId);

    // Nothing the former agent opened or typed stays.
    if (isStaff && shownFor !== meId) {
        setShownFor(meId);
        setConversation(null);
        setOpenFailure(null);
    }

    /** A lost session must not take the open chat and its unsent draft away: the same agent may sign in again. */
    const keepsOpen = !!capabilities.staffAlerts && !!conversation && openedKey === openKey;
    const isFilled = className?.includes('h-full');
    const frameClass = isFilled ? 'h-full min-h-0' : 'h-[500px] min-h-[60vh] max-h-[80vh]';

    useEffect(() => {
        if (!meId || connection !== 'connected') {
            return;
        }

        let cancelled = false;

        // eslint-disable-next-line react-hooks/set-state-in-effect
        setOpenFailure(null);
        transport.openConversation({
            ...(orderId ? { orderId } : {}),
            ...(orderCode ? { orderCode } : {}),
            ...(customerName?.trim() ? { customerName: customerName.trim() } : {}),
            ...(customerId ? { customerId } : {}),
            ...(skipUpdateOrder ? { skipUpdateOrder } : {}),
        })
            .then((opened) => {
                if (!cancelled) {
                    setConversation(opened);
                    setOpenedKey(openKey);
                }
            })
            .catch((error: unknown) => {
                if (!cancelled) {
                    setOpenFailure(getFailureReason(error) ?? 'unknown');
                }
            });

        return () => {
            cancelled = true;
        };
    }, [transport, meId, connection, orderId, orderCode, customerName, customerId, openKey, skipUpdateOrder, openAttempt]);

    // Keep the header current: a chat that starts on the first message gets the server's name and code.
    useEffect(() => transport.subscribe((event) => {
        if (event.type === 'conversation') {
            setConversation(current => (current?.id === event.conversation.id ? event.conversation : current));
        }
    }), [transport]);

    if (!me) {
        return <div style={themeStyle} className={`${frameClass} w-full ${className ?? ''}`}>{loginPrompt ?? <DefaultLoginPrompt />}</div>;
    }

    if ((connection === 'failed' && !keepsOpen) || connection === 'unavailable' || connection === 'migrating' || openFailure) {
        let message = text('loadFailed');

        if (connection === 'unavailable') {
            message = text('chatUnavailable');
        }
        else if (connection === 'migrating' || openFailure === 'migrating') {
            message = text('chatMigrating');
        }
        else if (openFailure === 'notStarted') {
            message = text('failureNotStarted');
        }

        return (
            <div style={themeStyle} className={`flex ${frameClass} w-full flex-col items-center justify-center gap-3 bg-(--cnl-chat-surface) px-4 text-center text-(--cnl-chat-text) ${className ?? ''}`}>
                <div className="font-medium">{message}</div>
                <Button
                    type="primary"
                    onClick={() => (openFailure ? setOpenAttempt(attempt => attempt + 1) : retryConnection())}
                    className="h-auto! rounded-lg! bg-(--cnl-chat-accent)! px-6! py-2!"
                >
                    {text('retry')}
                </Button>
            </div>
        );
    }

    if (!conversation) {
        return (
            <div style={themeStyle} className={`flex ${frameClass} w-full items-center justify-center bg-(--cnl-chat-surface) ${className ?? ''}`}>
                <Spin />
            </div>
        );
    }

    return (
        <div className={`${frameClass} w-full ${className ?? ''}`}>
            <ChatWindow
                key={conversation.id}
                conversation={conversation}
                {...(autoFocus ? { autoFocus } : {})}
                {...(headerActions ? { headerActions } : {})}
            />
        </div>
    );
}
