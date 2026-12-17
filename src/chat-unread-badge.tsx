'use client';

import type { BadgeProps } from 'antd';
import type { CSSProperties } from 'react';

import { Badge } from 'antd';

import type { ChatText } from './chat-text.ts';

const VISUALLY_HIDDEN: CSSProperties = {
    position: 'absolute',
    width: 1,
    height: 1,
    margin: -1,
    padding: 0,
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    border: 0,
};

const ANCHOR: CSSProperties = { position: 'relative', display: 'inline-block', width: 0, height: 0, overflow: 'hidden' };

/** "6 unread" / "1 unread", through the text table. */
export function unreadLabel({ text }: Pick<ChatText, 'text'>, count: number): string {
    return count === 1 ? text('unreadCountOne') : text('unreadCount', { count });
}

/**
 * A standalone antd `Badge` with its number hidden from screen readers. The number is only a
 * picture of the count: the control it sits next to says "6 unread" in its own name (or through
 * `UnreadAnnouncement`), so the badge would read it a second time. It takes no children: a Badge
 * wrapping a control would hide the control too.
 */
export function ChatUnreadBadge({ count, ...props }: Omit<BadgeProps, 'children' | 'count'> & { count: number }) {
    return <Badge aria-hidden="true" count={count} {...props} />;
}

/** The count in words for screen readers, inside a row whose name is its content. Nothing while it is 0. */
export function UnreadAnnouncement({ count, chatText }: { count: number; chatText: Pick<ChatText, 'text'> }) {
    // Self-anchored: the hidden span is absolute, and no ancestor of a caller is guaranteed to be
    // positioned, so it would otherwise anchor to the page and could add scroll.
    return count > 0
        ? <span style={ANCHOR}><span style={VISUALLY_HIDDEN}>{`${unreadLabel(chatText, count)}.`}</span></span>
        : null;
}
