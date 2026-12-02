'use client';

import { Avatar, Badge, Empty, Input, Segmented, Spin } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { ChatConversation, ChatConversationKind } from './chat.type.ts';

import { useChat } from './chat-provider.tsx';
import { getMessagePreview, useChatText } from './chat-text.ts';
import { ChatWindow } from './chat-window.tsx';
import { filterConversations } from './chat.util.ts';

type InboxFilter = ChatConversationKind | 'all';

function ConversationRow({ conversation, isSelected, onSelect }: { conversation: ChatConversation; isSelected: boolean; onSelect: () => void }) {
    const chatText = useChatText();
    const { locale } = chatText;
    const { lastMessage, unreadCount } = conversation;
    const updatedAt = new Date(conversation.updatedAt);
    const isToday = updatedAt.toDateString() === new Date().toDateString();
    const time = new Intl.DateTimeFormat(locale, isToday ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' }).format(updatedAt);

    return (
        <button
            type="button"
            aria-current={isSelected ? 'true' : undefined}
            onClick={onSelect}
            className={`flex w-full cursor-pointer items-center gap-2.5 border-0 border-b border-solid border-white/5 px-3 py-2.5 text-left text-white hover:bg-white/5 ${isSelected ? 'bg-primary-dark/40' : 'bg-transparent'}`}
        >
            <Avatar size={36} className="shrink-0 bg-primary-dark!">{conversation.title.charAt(0).toUpperCase()}</Avatar>
            <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2">
                    <span className={`truncate text-sm ${unreadCount > 0 ? 'font-semibold' : 'font-medium'}`}>{conversation.title}</span>
                    <span className="shrink-0 text-[11px] text-secondary-light">{time}</span>
                </span>
                <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-secondary-light">{lastMessage ? getMessagePreview(lastMessage, chatText) : ''}</span>
                    <Badge count={unreadCount} size="small" color="#047a67" />
                </span>
            </span>
        </button>
    );
}

export interface ChatInboxProps {
    className?: string;
    /** Open the customer's general chat first, as the storefront Messages page does. Staff turn this off. */
    openGeneral?: boolean;
    /** Show only Order or only general chats, without the filter control. */
    kind?: ChatConversationKind;
    /** Backend id of a conversation to open, e.g. from a link. Opens again whenever it changes. */
    focusConversationId?: string;
    /** Open the newest conversation when nothing is open yet. */
    selectFirst?: boolean;
    /** Every change of the open conversation, including automatic ones. `null` when none is open. */
    onConversationSelected?: (conversation: ChatConversation | null) => void;
    /** Only when the user picks a conversation from the list. */
    onSelectConversation?: (conversation: ChatConversation) => void;
}

export function ChatInbox({
    className = '',
    openGeneral = true,
    kind,
    focusConversationId,
    selectFirst = false,
    onConversationSelected,
    onSelectConversation,
}: ChatInboxProps) {
    const { transport, me, connection, conversations, retryConnection } = useChat();
    const { text } = useChatText();
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [filter, setFilter] = useState<InboxFilter>('all');
    const [query, setQuery] = useState('');
    const visible = useMemo(() => filterConversations(conversations, kind ?? filter, query), [conversations, kind, filter, query]);
    const selected = conversations.find(conversation => conversation.id === selectedId);
    const meId = me?.id;
    const firstVisibleId = visible[0]?.id;
    const shownRef = useRef<{ id: string | null; callback: ChatInboxProps['onConversationSelected'] }>({ id: null, callback: onConversationSelected });

    useEffect(() => {
        shownRef.current.callback = onConversationSelected;
    }, [onConversationSelected]);

    // Reports the open conversation once it is known, and again whenever it changes.
    useEffect(() => {
        const id = selected?.id ?? null;

        if (shownRef.current.id === id) {
            return;
        }
        shownRef.current.id = id;
        shownRef.current.callback?.(selected ?? null);
    }, [selected]);

    useEffect(() => {
        if (selectFirst && !selectedId && !focusConversationId && firstVisibleId) {
            // eslint-disable-next-line react-hooks/set-state-in-effect
            setSelectedId(firstVisibleId);
        }
    }, [selectFirst, selectedId, focusConversationId, firstVisibleId]);

    useEffect(() => {
        if (!focusConversationId || !meId || connection !== 'connected') {
            return;
        }

        let cancelled = false;

        transport.openConversation({ conversationId: focusConversationId })
            .then((opened) => {
                if (!cancelled && (!kind || opened.kind === kind)) {
                    setSelectedId(opened.id);
                }
            })
            .catch(() => undefined);

        return () => {
            cancelled = true;
        };
    }, [transport, meId, connection, focusConversationId, kind]);

    // Opens on the general chat, which is what the Messages page shows customers today.
    useEffect(() => {
        if (!openGeneral || !meId || connection !== 'connected') {
            return;
        }

        let cancelled = false;

        transport.openConversation({})
            .then((general) => {
                if (!cancelled) {
                    setSelectedId(current => current ?? general.id);
                }
            })
            .catch(() => undefined);

        return () => {
            cancelled = true;
        };
    }, [transport, meId, connection, openGeneral]);

    if (connection === 'failed' || connection === 'unavailable') {
        return (
            <div className={`flex h-full flex-col items-center justify-center gap-3 bg-[#141414] text-white ${className}`}>
                <div className="font-medium">{text(connection === 'unavailable' ? 'chatUnavailable' : 'loadFailed')}</div>
                <button type="button" onClick={retryConnection} className="cursor-pointer rounded-lg border-none bg-primary-dark px-6 py-2 font-medium text-white">
                    {text('retry')}
                </button>
            </div>
        );
    }

    if (connection === 'connecting') {
        return <div className={`flex h-full items-center justify-center bg-[#141414] ${className}`}><Spin /></div>;
    }

    return (
        <div className={`flex h-full min-h-0 w-full overflow-hidden bg-[#141414] ${className}`}>
            <nav
                aria-label={text('conversationsTitle')}
                className={`min-h-0 w-full shrink-0 flex-col border-0 border-r border-solid border-white/10 md:flex md:w-72 ${selected ? 'hidden' : 'flex'}`}
            >
                <div className="flex shrink-0 flex-col gap-2 p-3">
                    <div className="text-base font-semibold text-white">{text('conversationsTitle')}</div>
                    <Input
                        size="small"
                        allowClear
                        aria-label={text('conversationSearch')}
                        placeholder={text('conversationSearch')}
                        value={query}
                        onChange={event => setQuery(event.target.value)}
                    />
                    {!kind && (
                        <Segmented<InboxFilter>
                            block
                            size="small"
                            value={filter}
                            onChange={setFilter}
                            options={[
                                { value: 'all', label: text('conversationsAll') },
                                { value: 'order', label: text('conversationsOrders') },
                                { value: 'general', label: text('conversationsGeneral') },
                            ]}
                        />
                    )}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                    {visible.length === 0
                        ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={text('conversationEmpty')} />
                        : visible.map(conversation => (
                                <ConversationRow
                                    key={conversation.id}
                                    conversation={conversation}
                                    isSelected={conversation.id === selectedId}
                                    onSelect={() => {
                                        setSelectedId(conversation.id);
                                        onSelectConversation?.(conversation);
                                    }}
                                />
                            ))}
                </div>
            </nav>

            <div className={`min-h-0 min-w-0 flex-1 ${selected ? 'block' : 'hidden md:block'}`}>
                {selected && (
                    <ChatWindow key={selected.id} conversation={selected} onBack={() => setSelectedId(null)} />
                )}
            </div>
        </div>
    );
}
