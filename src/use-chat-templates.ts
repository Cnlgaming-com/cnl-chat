'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';

import type { ChatTemplate } from './chat-template.ts';
import type { ChatConversation } from './chat.type.ts';

import { useChat } from './chat-provider.tsx';
import { CHAT_TEMPLATE_FALLBACK_LANGUAGE, filterTemplates, findTemplateToken, insertTemplate, listTemplateLanguages, pickTemplateText } from './chat-template.ts';
import { CHAT_MAX_TEXT_LENGTH } from './chat.util.ts';

/** An agent waits no longer than this for the customer's language, then gets English. */
const LANGUAGE_TIMEOUT_MS = 3000;

/** An Enter pressed this soon after a late insert was meant for the list, not for sending. */
const LATE_INSERT_GUARD_MS = 600;

const NO_TEMPLATES: ChatTemplate[] = [];

interface ChatTemplatesParams {
    conversation: ChatConversation;
    value: string;
    isLocked: boolean;
    /** Puts the text in the message box. */
    onInsert: (value: string, caret: number) => void;
    onTooLong: () => void;
}

/** The `/` list above the message box: what it shows, and picking from it by keyboard or click. */
export function useChatTemplates({ conversation, value, isLocked, onInsert, onTooLong }: ChatTemplatesParams) {
    const { isStaff, templates, getTemplateLanguage, templateLanguages, setTemplateLanguage } = useChat();
    const listId = useId();
    const [caret, setCaret] = useState(0);
    const [isFocused, setIsFocused] = useState(false);
    const [activeId, setActiveId] = useState<string | null>(null);
    /** Escape hides the list for the word being written, until another one starts. */
    const [dismissedAt, setDismissedAt] = useState<number | null>(null);
    /** Which chat this language is for. `null` while it is being asked. */
    const [answer, setAnswer] = useState<{ conversationId: string; language: string | undefined } | null>(null);
    /** Picked before the language was known. */
    const [pickedId, setPickedId] = useState<string | null>(null);
    const lateInsertAt = useRef(0);

    const token = isStaff && isFocused && !isLocked ? findTemplateToken(value, Math.min(caret, value.length)) : null;
    const tokenStart = token?.start ?? null;
    const items = token && token.start !== dismissedAt ? filterTemplates(templates ?? NO_TEMPLATES, token.query) : NO_TEMPLATES;
    const isOpen = items.length > 0;
    const activeIndex = Math.max(0, items.findIndex(({ id }) => id === activeId));
    const isAnswered = !getTemplateLanguage || answer?.conversationId === conversation.id;
    const languages = useMemo(() => listTemplateLanguages(templates ?? NO_TEMPLATES), [templates]);
    /** The language that is offered for an answer: the same, else English, else the first there is. */
    const offered = (found: string | undefined) => [found, CHAT_TEMPLATE_FALLBACK_LANGUAGE].find(one => one && languages.includes(one)) ?? languages[0];
    const customerLanguage = isAnswered ? offered(answer?.language) : undefined;
    // The agent's own choice for this chat needs no answer.
    const chosenLanguage = templateLanguages.get(conversation.id);
    const isLanguageKnown = isAnswered || chosenLanguage !== undefined;
    const language = chosenLanguage === undefined ? customerLanguage : offered(chosenLanguage);

    // Another word: its list shows again, from the top.
    const [lastStart, setLastStart] = useState(tokenStart);

    if (lastStart !== tokenStart) {
        setLastStart(tokenStart);
        setDismissedAt(null);
        setActiveId(null);
    }

    // Typing on, or moving the caret, takes back a pick that still waits.
    const tokenKey = token && `${token.start} ${token.query}`;
    const [lastKey, setLastKey] = useState(tokenKey);

    if (lastKey !== tokenKey) {
        setLastKey(tokenKey);
        setPickedId(null);
    }

    const latest = useRef({ conversation, getTemplateLanguage });

    useEffect(() => {
        latest.current = { conversation, getTemplateLanguage };
    });

    // Asked each time the list opens: the customer may have changed the site's language since.
    useEffect(() => {
        const { conversation: current, getTemplateLanguage: ask } = latest.current;

        if (!isOpen || !ask) {
            return;
        }

        let isStale = false;
        const settle = (found?: string) => {
            if (!isStale) {
                isStale = true;
                setAnswer({ conversationId: current.id, language: found });
            }
        };
        const timer = setTimeout(settle, LANGUAGE_TIMEOUT_MS);

        setAnswer(null); // eslint-disable-line react-hooks/set-state-in-effect
        Promise.resolve().then(() => ask(current)).then(found => settle(found ?? undefined), () => settle());

        return () => {
            isStale = true;
            clearTimeout(timer);
        };
    }, [isOpen, conversation.id]);

    const insert = (template: ChatTemplate) => {
        const text = pickTemplateText(template, language)?.text;

        if (!token || text === undefined) {
            return;
        }

        const next = insertTemplate(value, token, template.shortcut, text);

        if (next.value.length > CHAT_MAX_TEXT_LENGTH) {
            setDismissedAt(token.start);
            onTooLong();

            return;
        }

        // A text that ends in a word like "/sell" must not open the list again: the next Enter is for sending.
        const nextStart = findTemplateToken(next.value, next.caret)?.start ?? null;

        setLastStart(nextStart);
        setDismissedAt(nextStart);
        setCaret(next.caret);
        onInsert(next.value, next.caret);
    };

    const pick = (template: ChatTemplate) => {
        if (isLanguageKnown) {
            insert(template);
        }
        else {
            setPickedId(template.id);
        }
    };

    /** Choosing the customer's language follows the customer again. */
    const chooseLanguage = (next: string) => setTemplateLanguage(conversation.id, next === customerLanguage ? null : next);

    const picked = isLanguageKnown && pickedId ? items.find(({ id }) => id === pickedId) : undefined;

    useEffect(() => {
        if (picked) {
            setPickedId(null); // eslint-disable-line react-hooks/set-state-in-effect
            lateInsertAt.current = Date.now();
            insert(picked);
        }
    });

    /** Returns whether the key was the list's, so the message box leaves it alone. */
    const handleKeyDown = (event: React.KeyboardEvent): boolean => {
        if (event.key === 'Enter' && !event.shiftKey && Date.now() - lateInsertAt.current < LATE_INSERT_GUARD_MS) {
            event.preventDefault();

            return true;
        }
        if (!isOpen || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
            return false;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const step = event.key === 'ArrowDown' ? 1 : -1;

            setActiveId(items[(activeIndex + step + items.length) % items.length]!.id);
            setPickedId(null);
        }
        else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.shiftKey && languages.length > 1) {
            const step = event.key === 'ArrowRight' ? 1 : -1;
            const from = language === undefined ? 0 : languages.indexOf(language);

            chooseLanguage(languages[(from + step + languages.length) % languages.length]!);
        }
        else if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
            pick(items[activeIndex]!);
        }
        else if (event.key === 'Escape') {
            setDismissedAt(tokenStart);
            setPickedId(null);
        }
        else {
            return false;
        }
        event.preventDefault();
        event.stopPropagation();

        return true;
    };

    return {
        listId,
        isOpen,
        items,
        activeIndex,
        languages,
        language,
        customerLanguage,
        chooseLanguage,
        isLanguageKnown,
        pickedId,
        pick,
        setActive: (template: ChatTemplate) => setActiveId(template.id),
        handleKeyDown,
        /** Where the caret is, from every event of the message box that may move it. */
        handleCaret: (element: HTMLTextAreaElement) => {
            setIsFocused(true);
            setCaret(element.selectionStart);
        },
        handleBlur: () => setIsFocused(false),
    };
}
