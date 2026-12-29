'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import type { ChatConversationKind } from './chat.type.ts';

import { useChat } from './chat-provider.tsx';

const SEARCH_DELAY_MS = 300;
/** The backend searches from this many characters. */
const SEARCH_MIN = 3;

interface PageState {
    /** What `ids` answer; a different request makes them stale. */
    key: string;
    ids: string[];
    nextCursor?: string | undefined;
    status: 'loading' | 'ready' | 'error';
}

/**
 * Search and paging over every conversation, when the backend has it. The rows themselves come from
 * `ChatProvider`, which the transport fills with each page, so they stay live.
 */
export function useConversationPages(query: string, kind: ChatConversationKind | 'all') {
    const { transport, capabilities, connection } = useChat();
    const canSearch = !!capabilities.conversationSearch && !!transport.listConversationPage;
    const trimmed = query.trim();
    const search = canSearch && trimmed.length >= SEARCH_MIN ? trimmed : '';
    const key = `${kind}|${search}`;
    const [state, setState] = useState<PageState>({ key: '', ids: [], status: 'ready' });
    /** The request whose answer counts. Typing on makes earlier ones late. */
    const currentRef = useRef<{ key: string; isLoading: boolean; nextCursor?: string | undefined }>({ key: '', isLoading: false });
    // Keeps its answer through "reconnecting", so a lost connection doesn't clear the results.
    const isReady = connection === 'connected' || connection === 'reconnecting';

    const load = useCallback(async (cursor?: string, keepsIds = !!cursor) => {
        const request = { key, isLoading: true, nextCursor: cursor };

        currentRef.current = request;
        setState(current => ({ key, ids: keepsIds && current.key === key ? current.ids : [], nextCursor: cursor, status: 'loading' }));
        try {
            const page = await transport.listConversationPage!({
                ...(search ? { search } : {}),
                ...(kind === 'all' ? {} : { kind }),
                ...(cursor ? { cursor } : {}),
            });

            if (currentRef.current !== request) {
                return;
            }
            currentRef.current = { key, isLoading: false, nextCursor: page.nextCursor };
            setState(current => ({
                key,
                ids: [...new Set([...(cursor ? current.ids : []), ...page.conversations.map(conversation => conversation.id)])],
                nextCursor: page.nextCursor,
                status: 'ready',
            }));
        }
        catch {
            if (currentRef.current === request) {
                currentRef.current = { ...request, isLoading: false };
                setState(current => ({ ...current, status: 'error' }));
            }
        }
    }, [transport, search, kind, key]);

    useEffect(() => {
        if (!canSearch || !isReady) {
            return;
        }

        const timer = setTimeout(() => void load(), search ? SEARCH_DELAY_MS : 0);

        return () => clearTimeout(timer);
    }, [canSearch, isReady, load, search]);

    // The rows on screen stay until the first page is there again.
    useEffect(() => {
        if (!canSearch || !isReady) {
            return;
        }

        return transport.subscribe((event) => {
            if (event.type === 'conversations:restart') {
                void load(undefined, true);
            }
        });
    }, [transport, canSearch, isReady, load]);

    const loadMore = useCallback(() => {
        const { key: loadedKey, isLoading, nextCursor } = currentRef.current;

        if (loadedKey === key && !isLoading && nextCursor) {
            void load(nextCursor);
        }
    }, [key, load]);

    const retry = useCallback(() => void load(currentRef.current.key === key ? currentRef.current.nextCursor : undefined), [key, load]);
    const isCurrent = state.key === key;

    return {
        canSearch,
        /** The matches in order, or `null` when nothing is being searched for. */
        foundIds: search ? (isCurrent ? state.ids : []) : null,
        hasMore: isCurrent && !!state.nextCursor,
        status: canSearch && !isCurrent ? 'loading' as const : state.status,
        loadMore,
        retry,
    };
}
