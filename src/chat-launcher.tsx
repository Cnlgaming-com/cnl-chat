'use client';

import { CloseOutlined, MessageOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { useEffect, useState } from 'react';

import { ChatBox } from './chat-box.tsx';
import { CHAT_FLOATING_PANEL_CLASS, CHAT_PANEL_BODY_CLASS } from './chat-layout.ts';
import { useChat } from './chat-provider.tsx';
import { useChatText } from './chat-text.ts';
import { ChatUnreadBadge } from './chat-unread-badge.tsx';

/** Floating chat button and panel: the new counterpart of `ChatSupportModal`. */
export function ChatLauncher() {
    const { totalUnread } = useChat();
    const { text } = useChatText();
    const [isOpen, setIsOpen] = useState(false);
    const unread = isOpen ? 0 : totalUnread;
    // The button's name carries the count: the badge number beside it is hidden from screen readers.
    const label = isOpen
        ? text('close')
        : unread === 1 ? text('liveSupportUnreadOne') : unread > 1 ? text('liveSupportUnread', { count: unread }) : text('liveSupport');

    // Same event the "24/7 Live Support" button fires today.
    useEffect(() => {
        const open = () => setIsOpen(true);

        window.addEventListener('open-chat-support', open);

        return () => window.removeEventListener('open-chat-support', open);
    }, []);

    useEffect(() => {
        if (!isOpen) {
            return;
        }

        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setIsOpen(false);
            }
        };

        document.addEventListener('keydown', closeOnEscape);

        return () => document.removeEventListener('keydown', closeOnEscape);
    }, [isOpen]);

    return (
        <>
            <div className="fixed right-5.5 bottom-9 z-50">
                <span className="relative inline-block">
                    <Button
                        type="primary"
                        shape="circle"
                        aria-label={label}
                        aria-expanded={isOpen}
                        icon={isOpen ? <CloseOutlined className="text-lg!" /> : <MessageOutlined className="text-xl!" />}
                        onClick={() => setIsOpen(current => !current)}
                        className="size-13! rounded-full! bg-primary-dark! shadow-lg! transition-all duration-200 hover:scale-105! hover:bg-primary-dark/80!"
                    />
                    {/* A sibling, not a wrapper: the badge is hidden from screen readers, the button isn't. */}
                    <span aria-hidden="true" className="pointer-events-none absolute top-0 right-0" style={{ transform: 'translate(calc(50% - 4px), calc(-50% + 4px))' }}>
                        <ChatUnreadBadge count={unread} />
                    </span>
                </span>
            </div>

            {isOpen && (
                <>
                    <div className="fixed inset-0 z-40" aria-hidden onClick={() => setIsOpen(false)} />
                    <div role="dialog" aria-modal="true" aria-label={text('liveSupport')} className={CHAT_FLOATING_PANEL_CLASS}>
                        <div className={CHAT_PANEL_BODY_CLASS}>
                            <ChatBox
                                autoFocus
                                className="h-full"
                                headerActions={(
                                    <Button
                                        type="text"
                                        size="small"
                                        aria-label={text('close')}
                                        icon={<CloseOutlined />}
                                        onClick={() => setIsOpen(false)}
                                        className="shrink-0 text-(--cnl-chat-header-text)/80! hover:text-(--cnl-chat-header-text)!"
                                    />
                                )}
                            />
                        </div>
                    </div>
                </>
            )}
        </>
    );
}
