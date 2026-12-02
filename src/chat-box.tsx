'use client';

import { Button, Spin } from 'antd';
import { useEffect, useState } from 'react';

import type { ChatConversation, ChatFailureReason } from './chat.type.ts';

import { useChat } from './chat-provider.tsx';
import { useChatText } from './chat-text.ts';
import { getFailureReason } from './chat-transport.error.ts';
import { ChatWindow } from './chat-window.tsx';

export interface ChatBoxProps {
    className?: string;
    orderId?: string;
    skipUpdateOrder?: boolean;
    orderCode?: string;
    autoFocus?: boolean;
    headerActions?: React.ReactNode;
}

/** Used when the host app passes no `loginPrompt` to `ChatProvider`. */
function DefaultLoginPrompt() {
    const { text } = useChatText();

    return (
        <div className="flex h-full min-h-64 flex-col items-center justify-center bg-[#141414] px-4 text-center">
            <div className="mb-2 font-medium text-white">{text('loginRequired')}</div>
            <div className="text-sm text-secondary-light">{text('loginRequiredDescription')}</div>
        </div>
    );
}

/** Same props as `ChatSupport`, so moving a surface to the new chat is a one-line swap. */
export function ChatBox({ className, orderId, skipUpdateOrder, orderCode, autoFocus, headerActions }: ChatBoxProps) {
    const { transport, me, connection, retryConnection, loginPrompt } = useChat();
    const { text } = useChatText();
    const [conversation, setConversation] = useState<ChatConversation | null>(null);
    /** Why opening failed; `null` while it hasn't. */
    const [openFailure, setOpenFailure] = useState<ChatFailureReason | 'unknown' | null>(null);
    const [openAttempt, setOpenAttempt] = useState(0);
    const meId = me?.id;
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
            ...(skipUpdateOrder ? { skipUpdateOrder } : {}),
        })
            .then((opened) => {
                if (!cancelled) {
                    setConversation(opened);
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
    }, [transport, meId, connection, orderId, orderCode, skipUpdateOrder, openAttempt]);

    if (!me) {
        return <div className={`${frameClass} w-full ${className ?? ''}`}>{loginPrompt ?? <DefaultLoginPrompt />}</div>;
    }

    if (connection === 'failed' || connection === 'unavailable' || openFailure) {
        let message = text('loadFailed');

        if (connection === 'unavailable') {
            message = text('chatUnavailable');
        }
        else if (openFailure === 'notStarted') {
            message = text('failureNotStarted');
        }

        return (
            <div className={`flex ${frameClass} w-full flex-col items-center justify-center gap-3 bg-[#141414] px-4 text-center text-white ${className ?? ''}`}>
                <div className="font-medium">{message}</div>
                <Button
                    type="primary"
                    onClick={() => (openFailure ? setOpenAttempt(attempt => attempt + 1) : retryConnection())}
                    className="h-auto! rounded-lg! bg-primary-dark! px-6! py-2!"
                >
                    {text('retry')}
                </Button>
            </div>
        );
    }

    if (!conversation) {
        return (
            <div className={`flex ${frameClass} w-full items-center justify-center bg-[#141414] ${className ?? ''}`}>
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
