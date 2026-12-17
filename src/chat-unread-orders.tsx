'use client';

import { LeftOutlined } from '@ant-design/icons';

import { useChat } from './chat-provider.tsx';
import { useChatText } from './chat-text.ts';
import { chatThemeStyle } from './chat-theme.ts';
import { ChatUnreadBadge, UnreadAnnouncement } from './chat-unread-badge.tsx';

export interface ChatUnreadOrdersProps {
    /** The Order whose chat is on screen, when one is. */
    activeOrderId?: string | undefined;
    /** `null` goes back to the general chat. */
    onSelect: (order: { orderId: string; orderCode?: string } | null) => void;
}

/**
 * The customer's Order chats with unread messages, above a general chat. Without it the floating
 * button could show a red badge for an Order chat and then open a chat with nothing new in it.
 */
export function ChatUnreadOrders({ activeOrderId, onSelect }: ChatUnreadOrdersProps) {
    const { unread, appearance } = useChat();
    const chatText = useChatText();
    const { text } = chatText;
    const orders = (unread?.conversations ?? []).flatMap(({ orderId, orderCode, unreadCount }) => (orderId && orderId !== activeOrderId && unreadCount > 0
        ? [{ orderId, unreadCount, ...(orderCode ? { orderCode } : {}) }]
        : []));

    if (orders.length === 0 && !activeOrderId) {
        return null;
    }

    const button = 'flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-solid border-(--cnl-chat-border) bg-(--cnl-chat-surface) px-2.5 py-1 text-xs text-(--cnl-chat-text)';

    return (
        <nav
            aria-label={text('unreadOrders')}
            style={chatThemeStyle(appearance)}
            className="flex shrink-0 items-center gap-2 overflow-x-auto border-0 border-b border-solid border-(--cnl-chat-border) bg-(--cnl-chat-surface) px-3 py-2"
        >
            {activeOrderId && (
                <button type="button" onClick={() => onSelect(null)} className={button}>
                    <LeftOutlined />
                    {text('unreadOrdersBack')}
                </button>
            )}
            {orders.map(({ orderId, orderCode, unreadCount }) => (
                <button key={orderId} type="button" onClick={() => onSelect({ orderId, ...(orderCode ? { orderCode } : {}) })} className={button}>
                    {orderCode ?? orderId}
                    <UnreadAnnouncement count={unreadCount} chatText={chatText} />
                    <ChatUnreadBadge count={unreadCount} size="small" color="#e0245e" />
                </button>
            ))}
        </nav>
    );
}
