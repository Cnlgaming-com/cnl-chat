'use client';

import type { BadgeProps } from 'antd';
import type { CSSProperties } from 'react';

import { Badge } from 'antd';
import { useEffect, useRef } from 'react';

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

/** "6 unread" / "1 unread", through the text table. */
export function unreadLabel({ text }: Pick<ChatText, 'text'>, count: number): string {
    return count === 1 ? text('unreadCountOne') : text('unreadCount', { count });
}

/**
 * The antd `Badge`, with its number hidden from screen readers. The number is only a picture of the
 * count: the control it sits on says "6 unread" in its own name (or `UnreadAnnouncement`), so the
 * badge would read it a second time.
 */
export function ChatUnreadBadge({ count, children, ...props }: BadgeProps & { count: number }) {
    const ref = useRef<HTMLSpanElement>(null);

    // antd renders the number in a `sup` and takes no props for it, and the `sup` comes and goes
    // (with a motion) as the count changes, so watch for it.
    useEffect(() => {
        const root = ref.current;

        if (!root) {
            return undefined;
        }

        const hide = () => root.querySelectorAll('sup').forEach(node => node.setAttribute('aria-hidden', 'true'));
        const observer = new MutationObserver(hide);

        hide();
        observer.observe(root, { childList: true, subtree: true });

        return () => observer.disconnect();
    }, []);

    return <Badge ref={ref} count={count} {...props}>{children}</Badge>;
}

/** The count in words for screen readers, inside a row whose name is its content. Nothing while it is 0. */
export function UnreadAnnouncement({ count, chatText }: { count: number; chatText: Pick<ChatText, 'text'> }) {
    return count > 0 ? <span style={VISUALLY_HIDDEN}>{`${unreadLabel(chatText, count)}.`}</span> : null;
}
