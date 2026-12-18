import type { ReactNode } from 'react';

import type { ChatUser } from './chat.type.ts';

import { Avatar, Tooltip } from 'antd';

import { initials, personColor } from './chat-theme.ts';

export interface ChatGroupHeadingProps {
    /** Everyone in the chat but the viewer, in display order. The first two get avatars. */
    people: readonly ChatUser[];
    /** Everyone in the chat, the viewer included when they joined. Shown as a badge from 2. */
    total: number;
    /** The classic header (larger, on a solid header colour) instead of the compact one. */
    classic: boolean;
    /** Drawn right after the first name, e.g. the customer's online dot. */
    afterFirstName?: ReactNode;
}

/**
 * A group chat heading in the TalkJS style: a cluster of up to two overlapping avatars with a
 * count badge in its corner, then one row of names cut off with "…" (the full list on hover).
 */
export function ChatGroupHeading({ people, total, classic, afterFirstName }: ChatGroupHeadingProps) {
    const shown = people.slice(0, 2);
    const names = people.map(person => person.name);
    const fullNames = names.join(', ');
    const size = classic ? 30 : 26;
    const ring = classic ? 'border-white!' : 'border-(--cnl-chat-header-bg)!';
    const showBadge = total >= 2;

    return (
        <>
            <div data-testid="chat-group-avatars" className={`relative shrink-0 ${shown.length > 1 ? (classic ? 'h-11 w-12' : 'h-10 w-11') : (classic ? 'h-9 w-10' : 'h-8 w-9')}`}>
                {shown.map((person, index) => (
                    <Avatar
                        key={person.id}
                        size={size}
                        src={person.avatarUrl}
                        style={{ backgroundColor: personColor(person.name) }}
                        className={`absolute! border-2! border-solid! ${ring} text-[11px]! ${index === 0 ? (shown.length > 1 ? 'top-0 left-1' : 'top-0 right-0') : 'right-0 bottom-0'}`}
                    >
                        {initials(person.name)}
                    </Avatar>
                ))}
                {showBadge && (
                    <span
                        data-testid="chat-participant-count"
                        className={`absolute bottom-0 left-0 flex h-[18px] min-w-[18px] items-center justify-center rounded-full border-2 border-solid px-0.5 text-[10px] leading-none font-semibold ${classic ? 'border-white' : 'border-(--cnl-chat-header-bg)'} bg-gray-100 text-gray-900`}
                    >
                        {total}
                    </span>
                )}
            </div>
            <Tooltip title={fullNames}>
                <div aria-label={fullNames} className={`min-w-0 flex-1 truncate font-semibold ${classic ? 'text-[15px]' : 'text-sm'}`}>
                    {names.map((name, index) => (
                        <span key={`${people[index]!.id}-${index}`}>
                            {index > 0 && ', '}
                            {name}
                            {index === 0 && afterFirstName}
                        </span>
                    ))}
                </div>
            </Tooltip>
        </>
    );
}
