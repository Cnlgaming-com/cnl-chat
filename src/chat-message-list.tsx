'use client';

import { DownOutlined } from '@ant-design/icons';
import { Spin } from 'antd';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { ChatMessageHandlers } from './chat-message-bubble.tsx';
import type { ChatConversationKind, ChatMessage, ChatStaffReader } from './chat.type.ts';
import type { ChatThread } from './use-chat-thread.ts';

import { ChatMessageBubble } from './chat-message-bubble.tsx';
import { useChat } from './chat-provider.tsx';
import { useChatText } from './chat-text.ts';
import { buildTimeline, staffWhoSaw } from './chat.util.ts';

const BOTTOM_THRESHOLD_PX = 48;
const LOAD_OLDER_THRESHOLD_PX = 80;
const HIGHLIGHT_MS = 1600;

function isNearBottom(element: HTMLElement): boolean {
    return element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD_PX;
}

function sizeOf(element: HTMLElement): string {
    return `${element.scrollHeight}/${element.clientHeight}`;
}

/** Classic look: "Friday, November 27", with the year only when it isn't this year. */
function formatDayLong(date: string, locale: string): string {
    const value = new Date(date);
    const sameYear = value.getFullYear() === new Date().getFullYear();

    return new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }).format(value);
}

function formatDay(date: string, locale: string, labels: { today: string; yesterday: string }): string {
    const value = new Date(date);
    const yesterday = new Date();

    yesterday.setDate(yesterday.getDate() - 1);

    if (value.toDateString() === new Date().toDateString()) {
        return labels.today;
    }
    if (value.toDateString() === yesterday.toDateString()) {
        return labels.yesterday;
    }

    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(value);
}

export interface ChatJumpTarget {
    messageId: string;
    nonce: number;
}

interface ChatMessageListProps extends ChatMessageHandlers {
    thread: ChatThread;
    conversationKind: ChatConversationKind;
    meId: string;
    staffReaders?: ChatStaffReader[] | undefined;
    welcomeLines: string[];
    query?: string | undefined;
    jumpTarget?: ChatJumpTarget | null;
    onBottomChange: (isAtBottom: boolean) => void;
}

export function ChatMessageList({ thread, conversationKind, meId, staffReaders, welcomeLines, query, jumpTarget, onBottomChange, ...handlers }: ChatMessageListProps) {
    const { text, locale } = useChatText();
    const isClassic = useChat().appearance === 'classic';
    const { messages, hasMore, isLoadingOlder, unreadAnchorId, typingUsers, peerLastReadAt, peerLastReadSequence, loadOlder } = thread;
    const scrollRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const isStuckRef = useRef(true);
    const hasInitialScroll = useRef(false);
    /** The heights the last scroll position was judged against. */
    const settledSize = useRef('');
    const previousHeight = useRef(0);
    const previousFirstId = useRef<string | undefined>(undefined);
    const previousLastId = useRef<string | undefined>(undefined);
    const [pendingNew, setPendingNew] = useState(0);
    const [isAtBottom, setIsAtBottom] = useState(true);
    const [highlightedId, setHighlightedId] = useState<string | null>(null);
    const timeline = useMemo(() => buildTimeline(messages, unreadAnchorId), [messages, unreadAnchorId]);
    const firstId = messages[0]?.id;
    const last: ChatMessage | undefined = messages.at(-1);

    const scrollToBottom = () => {
        const element = scrollRef.current;

        if (element) {
            element.scrollTop = element.scrollHeight;
            settledSize.current = sizeOf(element);
        }
    };

    const updateBottom = (next: boolean) => {
        isStuckRef.current = next;
        setIsAtBottom(next);
        onBottomChange(next);
        if (next) {
            setPendingNew(0);
        }
    };

    // Always open at the latest message: reaching the bottom is what marks the chat read.
    useLayoutEffect(() => {
        const element = scrollRef.current;

        if (!element || hasInitialScroll.current || messages.length === 0) {
            return;
        }

        hasInitialScroll.current = true;
        scrollToBottom();
        updateBottom(isNearBottom(element));
    }, [messages.length]); // eslint-disable-line react-hooks/exhaustive-deps

    // Prepending history must not move what the reader is looking at.
    useLayoutEffect(() => {
        const element = scrollRef.current;

        if (!element) {
            return;
        }

        if (previousFirstId.current && firstId !== previousFirstId.current) {
            element.scrollTop += element.scrollHeight - previousHeight.current;
        }
        previousFirstId.current = firstId;
        previousHeight.current = element.scrollHeight;
    });

    // A new message follows the reader to the bottom, or waits behind the "new" pill if they scrolled up.
    useEffect(() => {
        const lastId = last?.id;
        const isNewMessage = !!previousLastId.current && !!last && previousLastId.current !== lastId
            && last.clientId !== previousLastId.current;

        previousLastId.current = lastId;

        if (!isNewMessage || !last) {
            return;
        }

        if (last.senderId === meId || isStuckRef.current) {
            isStuckRef.current = true;
            scrollToBottom();
        }
        else {
            setPendingNew(count => count + 1); // eslint-disable-line react-hooks/set-state-in-effect
        }
    }, [last, meId]);

    // Images, the composer and the on-screen keyboard all change heights after render.
    useEffect(() => {
        const scroller = scrollRef.current;
        const content = contentRef.current;

        if (!scroller || !content || typeof ResizeObserver === 'undefined') {
            return;
        }

        const observer = new ResizeObserver(() => {
            if (isStuckRef.current) {
                scrollToBottom();
            }
        });

        observer.observe(scroller);
        observer.observe(content);

        return () => observer.disconnect();
    }, []);

    // A short first page can't scroll, so scrolling could never trigger the next load.
    useEffect(() => {
        const element = scrollRef.current;

        if (element && hasMore && !isLoadingOlder && element.scrollHeight <= element.clientHeight) {
            void loadOlder();
        }
    }, [hasMore, isLoadingOlder, loadOlder, messages.length]);

    useEffect(() => {
        const element = scrollRef.current;

        if (!jumpTarget || !element) {
            return;
        }

        const target = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(jumpTarget.messageId)}"]`);

        if (!target) {
            return;
        }

        element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientHeight / 2;
        updateBottom(isNearBottom(element));
        setHighlightedId(jumpTarget.messageId); // eslint-disable-line react-hooks/set-state-in-effect

        const timer = setTimeout(setHighlightedId, HIGHLIGHT_MS, null);

        return () => clearTimeout(timer);
    }, [jumpTarget]);

    const handleScroll = () => {
        const element = scrollRef.current;

        if (!element) {
            return;
        }

        const next = isNearBottom(element);

        // A photo that finishes loading moves the bottom away, and the browser reports the scroll before the
        // resize. That isn't the reader scrolling up, so keep following the latest message.
        if (!next && isStuckRef.current && settledSize.current !== sizeOf(element)) {
            scrollToBottom();
            return;
        }

        settledSize.current = sizeOf(element);
        if (next !== isStuckRef.current) {
            updateBottom(next);
        }
        if (element.scrollTop < LOAD_OLDER_THRESHOLD_PX) {
            void loadOlder();
        }
    };

    const showPill = !isAtBottom;
    const typingLabel = typingUsers.length === 1
        ? text('typingOne', { name: typingUsers[0]!.name })
        : text('typingMany');

    return (
        <div className="relative min-h-0 flex-1">
            <div
                ref={scrollRef}
                role="log"
                aria-live="polite"
                // Keyboard users need a focus stop to scroll the history.
                tabIndex={0}
                onScroll={handleScroll}
                // The effect above keeps the reader's place when history is prepended. The browser's own
                // scroll anchoring would move it a second time, so it is off.
                className="h-full overflow-y-auto [overflow-anchor:none] overscroll-contain py-3 outline-none"
            >
                <div ref={contentRef}>
                    {isLoadingOlder && (
                        <div className="flex items-center justify-center gap-2 py-2 text-xs text-(--cnl-chat-muted)">
                            <Spin size="small" />
                            {text('loadingOlder')}
                        </div>
                    )}

                    {!hasMore && welcomeLines.map(line => (isClassic
                        ? <p key={line} className="mx-4 mt-0 mb-3 rounded-lg border border-solid border-(--cnl-chat-border) bg-(--cnl-chat-surface) px-3.5 py-2.5 text-sm text-(--cnl-chat-text)">{line}</p>
                        : <p key={line} className="mx-auto mb-1 max-w-[85%] px-3 text-center text-xs text-(--cnl-chat-muted)">{line}</p>))}

                    {timeline.map((item) => {
                        if (item.type === 'day' && isClassic) {
                            return (
                                <div key={item.key} className="mt-5 mb-1 flex items-center gap-4 px-6 text-sm text-(--cnl-chat-muted)">
                                    <span className="h-px flex-1 bg-(--cnl-chat-border)" />
                                    {formatDayLong(item.date, locale)}
                                    <span className="h-px flex-1 bg-(--cnl-chat-border)" />
                                </div>
                            );
                        }
                        if (item.type === 'day') {
                            return (
                                <div key={item.key} className="mt-4 flex justify-center">
                                    <span className="rounded-full bg-(--cnl-chat-day-bg) px-3 py-0.5 text-xs text-(--cnl-chat-muted)">
                                        {formatDay(item.date, locale, { today: text('dayToday'), yesterday: text('dayYesterday') })}
                                    </span>
                                </div>
                            );
                        }
                        if (item.type === 'unread') {
                            return (
                                <div key={item.key} data-unread-divider className="mt-4 flex items-center gap-2 px-3 text-xs font-semibold text-(--cnl-chat-accent)">
                                    <span className="h-px flex-1 bg-(--cnl-chat-accent)/40" />
                                    {text('unreadDivider')}
                                    <span className="h-px flex-1 bg-(--cnl-chat-accent)/40" />
                                </div>
                            );
                        }

                        return (
                            <ChatMessageBubble
                                key={item.key}
                                message={item.message}
                                conversationKind={conversationKind}
                                isMine={item.message.senderId === meId}
                                isGroupStart={item.isGroupStart}
                                isGroupEnd={item.isGroupEnd}
                                isHighlighted={highlightedId === item.message.id}
                                peerLastReadAt={peerLastReadAt}
                                peerLastReadSequence={peerLastReadSequence}
                                seenBy={staffWhoSaw(item.message, staffReaders, meId)}
                                meId={meId}
                                query={query}
                                {...handlers}
                            />
                        );
                    })}

                    {typingUsers.length > 0 && (
                        <p className="mt-2 mb-0 px-3 text-xs text-(--cnl-chat-muted) italic">{typingLabel}</p>
                    )}
                </div>
            </div>

            {showPill && (
                <button
                    type="button"
                    aria-label={text('scrollToBottom')}
                    onClick={scrollToBottom}
                    className="absolute right-3 bottom-3 flex h-8 cursor-pointer items-center gap-1 rounded-full border border-solid border-(--cnl-chat-border) bg-(--cnl-chat-header-bg) px-2.5 text-xs text-(--cnl-chat-header-text) shadow-lg"
                >
                    {pendingNew > 0 && <span className="font-semibold text-(--cnl-chat-accent)">{text('newMessages', { count: pendingNew })}</span>}
                    <DownOutlined />
                </button>
            )}
        </div>
    );
}
