'use client';

import { Button, Spin } from 'antd';
import { useEffect, useState } from 'react';

import type { ChatConversation, ChatFailureReason } from './chat.type.ts';

import { useChatDraftStore } from './chat-drafts.ts';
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
    const { transport, me, connection, retryConnection, loginPrompt, appearance, capabilities } = useChat();
    const themeStyle = chatThemeStyle(appearance);
    const { text } = useChatText();
    // Every account has its own drafts, so they tell whose chat was opened.
    const account = useChatDraftStore();
    const [opened, setOpened] = useState<{ account: object; openKey: string; conversation: ChatConversation } | null>(null);
    const [failed, setFailed] = useState<{ account: object; reason: ChatFailureReason | 'unknown' } | null>(null);
    const conversation = opened?.account === account ? opened.conversation : null;
    /** Why opening failed; `null` while it hasn't. */
    const openFailure = failed?.account === account ? failed.reason : null;
    const [openAttempt, setOpenAttempt] = useState(0);
    /** What is asked for. `opened` keeps the one it answers. */
    const openKey = `${orderId ?? ''}|${customerId ?? ''}`;
    const meId = me?.id;
    /** A lost session must not take the open chat and its unsent draft away: the same agent may sign in again. */
    const keepsOpen = !!capabilities.staffAlerts && !!conversation && opened?.openKey === openKey;
    const isFilled = className?.includes('h-full');
    const frameClass = isFilled ? 'h-full min-h-0' : 'h-[500px] min-h-[60vh] max-h-[80vh]';

    useEffect(() => {
        if (!meId || connection !== 'connected') {
            return;
        }

        let cancelled = false;

        // eslint-disable-next-line react-hooks/set-state-in-effect
        setFailed(null);
        transport.openConversation({
            ...(orderId ? { orderId } : {}),
            ...(orderCode ? { orderCode } : {}),
            ...(customerName?.trim() ? { customerName: customerName.trim() } : {}),
            ...(customerId ? { customerId } : {}),
            ...(skipUpdateOrder ? { skipUpdateOrder } : {}),
        })
            .then((next) => {
                if (!cancelled) {
                    setOpened({ account, openKey, conversation: next });
                }
            })
            .catch((error: unknown) => {
                if (!cancelled) {
                    setFailed({ account, reason: getFailureReason(error) ?? 'unknown' });
                }
            });

        return () => {
            cancelled = true;
        };
    }, [transport, account, meId, connection, orderId, orderCode, customerName, customerId, openKey, skipUpdateOrder, openAttempt]);

    // Keep the header current: a chat that starts on the first message gets the server's name and code.
    useEffect(() => transport.subscribe((event) => {
        if (event.type === 'conversation') {
            setOpened(current => (current?.conversation.id === event.conversation.id ? { ...current, conversation: event.conversation } : current));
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
