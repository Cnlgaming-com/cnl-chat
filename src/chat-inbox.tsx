'use client';

import { Avatar, Button, Empty, Input, Segmented, Spin, Switch } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { ListRowBox } from './chat-list-scroll.ts';
import type { ChatConversation, ChatConversationKind, ChatFailureReason } from './chat.type.ts';

import { keepListPlace } from './chat-list-scroll.ts';
import { useChat } from './chat-provider.tsx';
import { getMessagePreview, useChatText } from './chat-text.ts';
import { chatThemeStyle, initials, personColor } from './chat-theme.ts';
import { getFailureReason } from './chat-transport.error.ts';
import { ChatUnreadBadge, UnreadAnnouncement } from './chat-unread-badge.tsx';
import { ChatWindow } from './chat-window.tsx';
import { filterConversations } from './chat.util.ts';
import { useConversationPages } from './use-conversation-pages.ts';

type InboxFilter = ChatConversationKind | 'all';

/** The classic inbox's "Browser notifications" switch: asks the browser first, then remembers the choice. */
function DesktopAlertSwitch() {
    const { alertPreferences, setAlertPreferences, notify } = useChat();
    const { text } = useChatText();

    const handleChange = async (enabled: boolean) => {
        if (enabled && typeof Notification !== 'undefined' && Notification.permission !== 'granted') {
            const permission = await Notification.requestPermission();

            if (permission !== 'granted') {
                notify.error(text('alertDesktopBlocked'));

                return;
            }
        }
        setAlertPreferences({ ...alertPreferences, desktop: enabled });
    };

    return (
        <label className="flex cursor-pointer items-center gap-3 text-sm text-(--cnl-chat-text)">
            <Switch checked={alertPreferences.desktop} onChange={handleChange} />
            {text('alertDesktop')}
        </label>
    );
}

function ConversationRow({ conversation, isSelected, onSelect }: { conversation: ChatConversation; isSelected: boolean; onSelect: () => void }) {
    const rowData = { 'data-row-id': conversation.id, 'data-row-key': conversation.updatedAt };
    const chatText = useChatText();
    const { locale } = chatText;
    const { me, appearance, isStaff, supportTeamName } = useChat();
    const { lastMessage, unreadCount } = conversation;
    const isCustomerGeneral = !isStaff && conversation.kind === 'general';
    const displayTitle = isCustomerGeneral ? supportTeamName : conversation.title;
    const updatedAt = new Date(conversation.updatedAt);
    const isToday = updatedAt.toDateString() === new Date().toDateString();
    // A chat nobody has written in yet has no time: the transport gives it the epoch only to sort it last.
    const time = updatedAt.getTime() > 0
        ? new Intl.DateTimeFormat(locale, isToday ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' }).format(updatedAt)
        : '';

    if (appearance === 'classic') {
        const peerName = isCustomerGeneral
            ? supportTeamName
            : (conversation.participants.find(participant => participant.id !== me?.id)?.name ?? displayTitle);
        const muted = isSelected ? 'text-(--cnl-chat-row-selected-text)/85' : 'text-(--cnl-chat-muted)';

        return (
            <button
                type="button"
                {...rowData}
                aria-current={isSelected ? 'true' : undefined}
                onClick={onSelect}
                className={`flex w-full cursor-pointer items-center gap-3 border-0 border-b border-solid border-(--cnl-chat-border) px-4 py-3.5 text-left ${isSelected ? 'bg-(--cnl-chat-row-selected-bg) text-(--cnl-chat-row-selected-text)' : 'bg-(--cnl-chat-surface) text-(--cnl-chat-text) hover:bg-(--cnl-chat-row-hover)'}`}
            >
                <Avatar size={40} style={{ backgroundColor: personColor(peerName) }} className={`shrink-0 text-sm! ${isSelected ? 'border-2! border-solid! border-white!' : ''}`}>
                    {initials(peerName)}
                </Avatar>
                <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                        <span className={`truncate text-[13px] ${unreadCount > 0 ? 'font-bold' : 'font-semibold'}`}>{displayTitle}</span>
                        <span className={`shrink-0 text-[11px] ${muted}`}>{time}</span>
                    </span>
                    <span className="flex items-center justify-between gap-2">
                        <span className={`truncate text-xs ${muted}`}>{lastMessage ? getMessagePreview(lastMessage, chatText) : ''}</span>
                        <UnreadAnnouncement count={unreadCount} chatText={chatText} />
                        <ChatUnreadBadge count={unreadCount} size="small" color="#e0245e" />
                    </span>
                </span>
            </button>
        );
    }

    return (
        <button
            type="button"
            {...rowData}
            aria-current={isSelected ? 'true' : undefined}
            onClick={onSelect}
            className={`flex w-full cursor-pointer items-center gap-2.5 border-0 border-b border-solid border-(--cnl-chat-border) px-3 py-2.5 text-left text-(--cnl-chat-text) hover:bg-(--cnl-chat-row-hover) ${isSelected ? 'bg-(--cnl-chat-row-selected-bg)' : 'bg-transparent'}`}
        >
            <Avatar
                size={36}
                {...(isCustomerGeneral ? { style: { backgroundColor: personColor(supportTeamName) } } : {})}
                className={`shrink-0 ${isCustomerGeneral ? 'text-xs!' : 'bg-(--cnl-chat-avatar-bg)!'}`}
            >
                {isCustomerGeneral ? initials(supportTeamName) : displayTitle.charAt(0).toUpperCase()}
            </Avatar>
            <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2">
                    <span className={`truncate text-sm ${unreadCount > 0 ? 'font-semibold' : 'font-medium'}`}>{displayTitle}</span>
                    <span className="shrink-0 text-[11px] text-(--cnl-chat-muted)">{time}</span>
                </span>
                <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-(--cnl-chat-muted)">{lastMessage ? getMessagePreview(lastMessage, chatText) : ''}</span>
                    <UnreadAnnouncement count={unreadCount} chatText={chatText} />
                    <ChatUnreadBadge count={unreadCount} size="small" color="#047a67" />
                </span>
            </span>
        </button>
    );
}

/**
 * Keeps the agent's place in the list while rows move, on a backend that changes them in place.
 * `listKey` names what is listed: another list starts where the browser puts it.
 */
function useListPlace(isOn: boolean, listKey: string, rows: ChatConversation[]) {
    const listRef = useRef<HTMLDivElement>(null);
    const shownRef = useRef<{ listKey: string; boxes: ListRowBox[] }>({ listKey: '', boxes: [] });

    useLayoutEffect(() => {
        const list = listRef.current;

        if (!isOn || !list) {
            return;
        }

        const boxes = [...list.querySelectorAll<HTMLElement>('[data-row-id]')].map(row => ({
            id: row.dataset['rowId'] ?? '',
            key: row.dataset['rowKey'] ?? '',
            top: row.offsetTop,
            height: row.offsetHeight,
        }));

        if (shownRef.current.listKey === listKey) {
            const place = keepListPlace(list.scrollTop, shownRef.current.boxes, boxes);

            if (place !== list.scrollTop) {
                list.scrollTop = place;
            }
        }
        shownRef.current = { listKey, boxes };
    }, [isOn, listKey, rows]);

    return listRef;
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
    /**
     * Every change of the open conversation, including automatic ones, and again when its latest
     * activity (`updatedAt`) or `customerId` changes. `null` when none is open.
     */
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
    const { transport, me, connection, conversations, retryConnection, appearance, capabilities, isStaff } = useChat();
    const isClassic = appearance === 'classic';
    const themeStyle = chatThemeStyle(appearance);
    const { text } = useChatText();
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [picked, setPicked] = useState<ChatConversation | null>(null);
    const [filter, setFilter] = useState<InboxFilter>('all');
    const [query, setQuery] = useState('');
    const [searchResults, setSearchResults] = useState<ChatConversation[] | null>(null);
    const [searchFailure, setSearchFailure] = useState<ChatFailureReason | 'unknown' | null>(null);
    const searchSeqRef = useRef(0);
    const meId = me?.id;
    const [shownFor, setShownFor] = useState(meId);

    // Nothing the former agent opened, typed or searched for stays.
    if (isStaff && shownFor !== meId) {
        setShownFor(meId);
        setSelectedId(null);
        setPicked(null);
        setQuery('');
        setSearchResults(null);
        setSearchFailure(null);
    }

    const activeKind = kind ?? filter;
    // Release 1D: search and page every conversation. Otherwise staff search by Order code or email.
    const pages = useConversationPages(query, activeKind);
    // The server searches General chats by the customer's email only; Order and All also match Order codes.
    const serverSearchLabel = activeKind === 'general' ? 'conversationSearchEmail' : 'conversationSearchAll';
    const baseList = searchResults ?? conversations;
    const visible = useMemo(() => (pages.foundIds
        ? pages.foundIds.flatMap(id => conversations.find(conversation => conversation.id === id) ?? [])
        // A chat nobody has written in yet shows only while it is open.
        : filterConversations(baseList, activeKind, searchResults || pages.canSearch ? '' : query).filter(conversation => !conversation.notStarted || conversation.id === selectedId)
    ), [conversations, baseList, activeKind, query, searchResults, pages.foundIds, pages.canSearch, selectedId]);
    const selected = conversations.find(conversation => conversation.id === selectedId)
        ?? searchResults?.find(conversation => conversation.id === selectedId)
        ?? (picked?.id === selectedId ? picked : undefined);
    const keepsPlace = !!capabilities.staffAlerts;
    const listRef = useListPlace(keepsPlace, `${activeKind}|${pages.foundIds ? query.trim() : ''}`, visible);
    /** A lost session must not take the open chat and its unsent draft away: the same agent may sign in again. */
    const keepsOpen = !!capabilities.staffAlerts && !!selected;
    const firstVisibleId = visible[0]?.id;
    const shownRef = useRef<{ key: string | null; callback: ChatInboxProps['onConversationSelected'] }>({ key: null, callback: onConversationSelected });

    const runServerSearch = useCallback((raw: string) => {
        const trimmed = raw.trim();
        const seq = ++searchSeqRef.current;

        if (!trimmed) {
            setSearchResults(null);
            setSearchFailure(null);

            return;
        }

        setSearchFailure(null);
        transport.listConversations({ search: trimmed })
            .then((results) => {
                if (searchSeqRef.current === seq) {
                    setSearchResults(results);
                    setSearchFailure(null);
                }
            })
            .catch((error: unknown) => {
                if (searchSeqRef.current === seq) {
                    setSearchResults([]);
                    setSearchFailure(getFailureReason(error) ?? 'unknown');
                }
            });
    }, [transport]);

    useEffect(() => {
        if (openGeneral || pages.canSearch) {
            return;
        }
        const trimmed = query.trim();

        if (!trimmed) {
            searchSeqRef.current += 1;
            // eslint-disable-next-line react-hooks/set-state-in-effect
            setSearchResults(null);
            setSearchFailure(null);

            return;
        }

        const timer = setTimeout(() => runServerSearch(trimmed), 300);

        return () => clearTimeout(timer);
    }, [openGeneral, pages.canSearch, query, runServerSearch]);

    useEffect(() => {
        shownRef.current.callback = onConversationSelected;
    }, [onConversationSelected]);

    // Reports the open conversation once it is known, and again whenever it or its activity changes.
    useEffect(() => {
        const key = selected ? `${selected.id}|${selected.updatedAt}|${selected.customerId ?? ''}` : null;

        if (shownRef.current.key === key) {
            return;
        }
        shownRef.current.key = key;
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

    if ((connection === 'failed' && !keepsOpen) || connection === 'unavailable' || connection === 'migrating') {
        const messageKey = connection === 'unavailable' ? 'chatUnavailable' : connection === 'migrating' ? 'chatMigrating' : 'loadFailed';

        return (
            <div style={themeStyle} className={`flex h-full flex-col items-center justify-center gap-3 bg-(--cnl-chat-surface) text-(--cnl-chat-text) ${className}`}>
                <div className="font-medium">{text(messageKey)}</div>
                <button type="button" onClick={retryConnection} className="cursor-pointer rounded-lg border-none bg-(--cnl-chat-accent) px-6 py-2 font-medium text-white">
                    {text('retry')}
                </button>
            </div>
        );
    }

    if (connection === 'connecting' && !keepsOpen) {
        return <div style={themeStyle} className={`flex h-full items-center justify-center bg-(--cnl-chat-surface) ${className}`}><Spin /></div>;
    }

    return (
        <div style={themeStyle} className={`flex h-full min-h-0 w-full overflow-hidden ${isClassic ? 'gap-4' : 'bg-(--cnl-chat-surface)'} ${className}`}>
            <nav
                aria-label={text('conversationsTitle')}
                className={isClassic
                    ? `min-h-0 w-full shrink-0 flex-col self-start overflow-hidden rounded-lg border border-solid border-(--cnl-chat-border) bg-(--cnl-chat-surface) md:flex md:max-h-full md:w-80 ${selected ? 'hidden' : 'flex'}`
                    : `min-h-0 w-full shrink-0 flex-col border-0 border-r border-solid border-(--cnl-chat-border) md:flex md:w-72 ${selected ? 'hidden' : 'flex'}`}
            >
                {isClassic && (
                    <div className="flex shrink-0 flex-col gap-2 border-0 border-b border-solid border-(--cnl-chat-border) bg-(--cnl-chat-composer-bg) px-4 py-3.5">
                        <DesktopAlertSwitch />
                        {(pages.canSearch || !openGeneral) && (
                            <Input
                                size="small"
                                allowClear
                                aria-label={text(pages.canSearch ? serverSearchLabel : 'conversationSearchStaff')}
                                placeholder={text(pages.canSearch ? serverSearchLabel : 'conversationSearchStaff')}
                                value={query}
                                onChange={event => setQuery(event.target.value)}
                                onPressEnter={() => {
                                    if (!pages.canSearch) {
                                        runServerSearch(query);
                                    }
                                }}
                            />
                        )}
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
                )}
                {!isClassic && (
                    <div className="flex shrink-0 flex-col gap-2 p-3">
                        <div className="text-base font-semibold text-(--cnl-chat-text)">{text('conversationsTitle')}</div>
                        <Input
                            size="small"
                            allowClear
                            aria-label={text(pages.canSearch ? serverSearchLabel : openGeneral ? 'conversationSearch' : 'conversationSearchStaff')}
                            placeholder={text(pages.canSearch ? serverSearchLabel : openGeneral ? 'conversationSearch' : 'conversationSearchStaff')}
                            value={query}
                            onChange={event => setQuery(event.target.value)}
                            onPressEnter={() => {
                                if (!openGeneral && !pages.canSearch) {
                                    runServerSearch(query);
                                }
                            }}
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
                )}
                <div
                    ref={listRef}
                    // The browser's own anchoring would follow a row that jumps to the top.
                    {...(keepsPlace ? { style: { position: 'relative', overflowAnchor: 'none' } as const } : {})}
                    className="min-h-0 flex-1 overflow-y-auto"
                    onScroll={({ currentTarget }) => {
                        if (currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 120) {
                            pages.loadMore();
                        }
                    }}
                >
                    {searchFailure === 'migrating' && !pages.canSearch
                        ? (
                                <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center text-(--cnl-chat-text)">
                                    <div className="font-medium">{text('chatMigrating')}</div>
                                    <button type="button" onClick={() => runServerSearch(query)} className="cursor-pointer rounded-lg border-none bg-(--cnl-chat-accent) px-6 py-2 font-medium text-white">
                                        {text('retry')}
                                    </button>
                                </div>
                            )
                        : (
                                <>
                                    {visible.length === 0 && pages.status === 'loading' && <div className="flex justify-center p-6"><Spin /></div>}
                                    {visible.length === 0 && pages.status !== 'loading'
                                        ? pages.status === 'ready' && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={text('conversationEmpty')} />
                                        : visible.map(conversation => (
                                                <ConversationRow
                                                    key={conversation.id}
                                                    conversation={conversation}
                                                    isSelected={conversation.id === selectedId}
                                                    onSelect={() => {
                                                        setSelectedId(conversation.id);
                                                        setPicked(conversation);
                                                        onSelectConversation?.(conversation);
                                                    }}
                                                />
                                            ))}
                                    {pages.status === 'error' && (
                                        <div className="flex flex-col items-center gap-1 p-3 text-center text-xs text-(--cnl-chat-muted)">
                                            {text('genericError')}
                                            <Button type="link" size="small" onClick={pages.retry}>{text('retry')}</Button>
                                        </div>
                                    )}
                                    {pages.hasMore && visible.length > 0 && pages.status !== 'error' && (
                                        <div className="flex justify-center p-2">
                                            <Button type="link" size="small" loading={pages.status === 'loading'} onClick={pages.loadMore}>{text('conversationLoadMore')}</Button>
                                        </div>
                                    )}
                                </>
                            )}
                </div>
            </nav>

            <div className={`min-h-0 min-w-0 flex-1 ${isClassic ? 'overflow-hidden rounded-lg border border-solid border-(--cnl-chat-border)' : ''} ${selected ? 'block' : 'hidden md:block'}`}>
                {selected && (
                    <ChatWindow
                        key={selected.id}
                        conversation={selected}
                        onBack={() => {
                            setSelectedId(null);
                            setPicked(null);
                        }}
                    />
                )}
            </div>
        </div>
    );
}
