'use client';

import { UserOutlined } from '@ant-design/icons';
import { Spin } from 'antd';
import { useEffect, useRef } from 'react';

import type { ChatTemplate } from './chat-template.ts';

import { pickTemplateText } from './chat-template.ts';
import { useChatText } from './chat-text.ts';

interface ChatTemplateListProps {
    id: string;
    items: ChatTemplate[];
    activeIndex: number;
    /** To choose from, when there is more than one. */
    languages: string[];
    language: string | undefined;
    /** Marked among the languages. */
    customerLanguage: string | undefined;
    isLanguageKnown: boolean;
    /** Waits for the customer's language. */
    pickedId: string | null;
    onPick: (template: ChatTemplate) => void;
    onActive: (template: ChatTemplate) => void;
    onLanguage: (language: string) => void;
}

// eslint-disable-next-line react-refresh/only-export-components
export function templateOptionId(listId: string, index: number): string {
    return `${listId}-${index}`;
}

/** Opens above the message box while an agent types `/` and a shortcut. */
export function ChatTemplateList({ id, items, activeIndex, languages, language, customerLanguage, isLanguageKnown, pickedId, onPick, onActive, onLanguage }: ChatTemplateListProps) {
    const { text } = useChatText();
    const activeRef = useRef<HTMLLIElement>(null);
    const activeItemId = items[activeIndex]?.id;

    useEffect(() => {
        activeRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, [activeItemId]);

    return (
        <div className="absolute inset-x-2 bottom-full z-10 mb-1 flex max-h-72 flex-col overflow-hidden rounded-lg border border-solid border-(--cnl-chat-border) bg-(--cnl-chat-surface) text-(--cnl-chat-text) shadow-lg">
            <ul id={id} role="listbox" aria-label={text('templates')} aria-busy={!isLanguageKnown} className="m-0 min-h-0 list-none overflow-y-auto p-1">
                {items.map((template, index) => {
                    const shown = pickTemplateText(template, language);
                    const isActive = index === activeIndex;

                    return (
                        <li
                            key={template.id}
                            id={templateOptionId(id, index)}
                            ref={isActive ? activeRef : undefined}
                            role="option"
                            aria-selected={isActive}
                            // Keeps the focus, and the caret, in the message box.
                            onMouseDown={event => event.preventDefault()}
                            onMouseMove={() => !isActive && onActive(template)}
                            onClick={() => onPick(template)}
                            className={`flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm ${isActive ? 'bg-(--cnl-chat-row-selected-bg) text-(--cnl-chat-row-selected-text)' : ''}`}
                        >
                            <span className="max-w-2/5 shrink-0 truncate font-semibold">{`/${template.shortcut}`}</span>
                            {/* Until the language is known, its text would be a guess. */}
                            <span className="min-w-0 flex-1 truncate opacity-75">{isLanguageKnown ? shown?.text : ''}</span>
                            {template.id === pickedId && <Spin size="small" />}
                            {isLanguageKnown && shown && <span className="shrink-0 text-xs uppercase opacity-75">{shown.language}</span>}
                        </li>
                    );
                })}
            </ul>
            <div className="shrink-0 border-0 border-t border-solid border-(--cnl-chat-border) px-3 py-1 text-xs text-(--cnl-chat-muted)">
                {languages.length > 1 && (
                    <div role="group" aria-label={text('templateLanguage')} className="-mx-1 mb-1 flex flex-wrap gap-1">
                        {languages.map((one) => {
                            const isCustomers = one === customerLanguage;

                            return (
                                <button
                                    key={one}
                                    type="button"
                                    // The arrow keys do it from the message box, which keeps the focus.
                                    tabIndex={-1}
                                    aria-pressed={one === language}
                                    {...(isCustomers ? { title: text('templateCustomerLanguage') } : {})}
                                    onMouseDown={event => event.preventDefault()}
                                    onClick={() => onLanguage(one)}
                                    className={`flex cursor-pointer items-center gap-1 rounded border border-solid border-(--cnl-chat-border) px-1.5 py-0.5 text-xs uppercase ${one === language ? 'bg-(--cnl-chat-row-selected-bg) font-semibold text-(--cnl-chat-row-selected-text)' : 'bg-transparent text-(--cnl-chat-text)'}`}
                                >
                                    {isCustomers && <UserOutlined aria-label={text('templateCustomerLanguage')} />}
                                    {one}
                                </button>
                            );
                        })}
                    </div>
                )}
                {text(languages.length > 1 ? 'templatesHintLanguages' : 'templatesHint')}
            </div>
        </div>
    );
}
