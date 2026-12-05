'use client';

import { CloseOutlined, DownOutlined, UpOutlined } from '@ant-design/icons';
import { Button, Input } from 'antd';
import { useEffect, useRef, useState } from 'react';

import type { ChatMessage } from './chat.type.ts';

import { useChat } from './chat-provider.tsx';
import { useChatText } from './chat-text.ts';

const DEBOUNCE_MS = 300;
const ICON_BUTTON = 'text-(--cnl-chat-muted)! hover:text-(--cnl-chat-text)! shrink-0';

interface ChatSearchProps {
    conversationId: string;
    onQueryChange: (query: string) => void;
    onJump: (messageId: string) => void;
    onClose: () => void;
}

export function ChatSearch({ conversationId, onQueryChange, onJump, onClose }: ChatSearchProps) {
    const { transport } = useChat();
    const { text } = useChatText();
    const [query, setQuery] = useState('');
    const [results, setResults] = useState<ChatMessage[]>([]);
    const [position, setPosition] = useState(0);
    const [hasSearched, setHasSearched] = useState(false);
    const requestId = useRef(0);

    useEffect(() => {
        const trimmed = query.trim();
        const current = requestId.current + 1;

        requestId.current = current;

        if (!trimmed) {
            /* eslint-disable react-hooks/set-state-in-effect */
            setResults([]);
            setHasSearched(false);
            setPosition(0);
            /* eslint-enable react-hooks/set-state-in-effect */
            onQueryChange('');

            return;
        }

        const timer = setTimeout(() => {
            transport.searchMessages(conversationId, trimmed)
                .then((found) => {
                    // A slow early response must not overwrite a newer search.
                    if (current !== requestId.current) {
                        return;
                    }

                    setResults(found);
                    setPosition(0);
                    setHasSearched(true);
                    onQueryChange(trimmed);
                    if (found[0]) {
                        onJump(found[0].id);
                    }
                })
                .catch(() => {
                    if (current === requestId.current) {
                        setResults([]);
                        setHasSearched(true);
                    }
                });
        }, DEBOUNCE_MS);

        return () => clearTimeout(timer);
    }, [query, conversationId, transport, onQueryChange, onJump]);

    const move = (step: number) => {
        if (results.length === 0) {
            return;
        }

        const next = (position + step + results.length) % results.length;
        const target = results[next];

        setPosition(next);
        if (target) {
            onJump(target.id);
        }
    };

    return (
        <div className="flex shrink-0 items-center gap-1 border-0 border-b border-solid border-(--cnl-chat-border) bg-(--cnl-chat-quote-bg) px-2 py-1.5">
            <Input
                autoFocus
                size="small"
                aria-label={text('searchPlaceholder')}
                placeholder={text('searchPlaceholder')}
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        // Results run newest first, so Enter walks back through history.
                        move(event.shiftKey ? -1 : 1);
                    }
                    else if (event.key === 'Escape') {
                        event.stopPropagation();
                        onClose();
                    }
                }}
                className="min-w-0 flex-1"
            />
            {hasSearched && (
                <span className="shrink-0 px-1 text-xs text-(--cnl-chat-muted) tabular-nums" role="status">
                    {results.length > 0
                        ? text('searchCount', { current: position + 1, total: results.length })
                        : text('searchEmpty')}
                </span>
            )}
            <Button type="text" size="small" aria-label={text('searchPrevious')} icon={<UpOutlined />} disabled={results.length === 0} onClick={() => move(1)} className={ICON_BUTTON} />
            <Button type="text" size="small" aria-label={text('searchNext')} icon={<DownOutlined />} disabled={results.length === 0} onClick={() => move(-1)} className={ICON_BUTTON} />
            <Button type="text" size="small" aria-label={text('searchClose')} icon={<CloseOutlined />} onClick={onClose} className={ICON_BUTTON} />
        </div>
    );
}
