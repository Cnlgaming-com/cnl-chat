'use client';

import { Popover } from 'antd';
import { useState } from 'react';

export const CHAT_QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'] as const;

const EMOJIS = [
    '😀',
    '😁',
    '😂',
    '🤣',
    '😊',
    '😍',
    '😘',
    '😎',
    '🤩',
    '🥳',
    '🤔',
    '😅',
    '😉',
    '😴',
    '😢',
    '😭',
    '😡',
    '😱',
    '🤯',
    '🥺',
    '👍',
    '👎',
    '👏',
    '🙌',
    '🙏',
    '🤝',
    '👌',
    '✌️',
    '💪',
    '👋',
    '❤️',
    '🔥',
    '⭐',
    '✨',
    '🎉',
    '🎁',
    '💯',
    '✅',
    '❌',
    '⚠️',
    '🎮',
    '🕹️',
    '🏆',
    '🎯',
    '⚔️',
    '🛡️',
    '💎',
    '🪙',
    '💰',
    '🚀',
];

interface ChatEmojiPickerProps {
    label: string;
    onSelect: (emoji: string) => void;
    children: React.ReactElement;
    emojis?: readonly string[];
    columns?: number;
    placement?: 'top' | 'topLeft' | 'topRight' | 'bottom';
}

export function ChatEmojiPicker({ label, onSelect, children, emojis = EMOJIS, columns = 8, placement = 'topLeft' }: ChatEmojiPickerProps) {
    const [isOpen, setIsOpen] = useState(false);

    return (
        <Popover
            trigger="click"
            placement={placement}
            open={isOpen}
            onOpenChange={setIsOpen}
            content={(
                <div
                    role="group"
                    aria-label={label}
                    className="grid max-h-56 gap-0.5 overflow-y-auto"
                    style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
                >
                    {emojis.map(emoji => (
                        <button
                            key={emoji}
                            type="button"
                            className="flex size-8 cursor-pointer items-center justify-center rounded border-none bg-transparent text-lg hover:bg-(--cnl-chat-row-hover) focus-visible:outline-2 focus-visible:outline-(--cnl-chat-accent)"
                            onClick={() => {
                                onSelect(emoji);
                                setIsOpen(false);
                            }}
                        >
                            {emoji}
                        </button>
                    ))}
                </div>
            )}
        >
            {children}
        </Popover>
    );
}
