'use client';

import { CheckOutlined, ClockCircleOutlined, DeleteOutlined, EditOutlined, EllipsisOutlined, ExclamationCircleFilled, EyeOutlined, RollbackOutlined, SmileOutlined } from '@ant-design/icons';
import { Avatar, Button, Dropdown, Tooltip } from 'antd';
import { memo } from 'react';

import type { ReactElement } from 'react';

import type { ChatCopyKey } from './chat-text.ts';
import type { ChatConversationKind, ChatFailureReason, ChatMessage } from './chat.type.ts';

import { CHAT_QUICK_REACTIONS, ChatEmojiPicker } from './chat-emoji-picker.tsx';
import { ChatMessageContent } from './chat-message-content.tsx';
import { useChat } from './chat-provider.tsx';
import { getMessagePreview, useChatText } from './chat-text.ts';
import { initials, personColor } from './chat-theme.ts';
import { isMyReaction, isReadByPeer, reactionCount } from './chat.util.ts';

export const FAILURE_COPY: Record<ChatFailureReason, ChatCopyKey> = {
    attachmentExpired: 'failureAttachmentExpired',
    chatUnavailable: 'failureChatUnavailable',
    invalidInput: 'failureInvalidInput',
    migrating: 'failureMigrating',
    notStarted: 'failureNotStarted',
    orderUnavailable: 'failureOrderUnavailable',
    orderUnpaid: 'failureOrderUnpaid',
    rateLimited: 'failureRateLimited',
    signedOut: 'failureSignedOut',
    staleState: 'failureStaleState',
    temporary: 'failureTemporary',
};

/** A quote inside my own bubble: the accent can be that bubble's colour (classic), so use its name colour. */
const QUOTE_IN_MINE = { borderColor: 'var(--cnl-chat-mine-name)', background: 'rgb(255 255 255 / 0.14)' } as const;

const TOOLBAR_BUTTON = 'flex size-8 cursor-pointer items-center justify-center rounded border-none bg-transparent text-base text-(--cnl-chat-text) hover:bg-(--cnl-chat-row-hover) focus-visible:outline-2 focus-visible:outline-(--cnl-chat-accent)';

/** Classic look: the time for today's messages, the date ("Oct 8") for older ones. */
function formatStamp(createdAt: string, locale: string, isClassic: boolean): string {
    const value = new Date(createdAt);
    const isToday = value.toDateString() === new Date().toDateString();

    return new Intl.DateTimeFormat(locale, isClassic && !isToday ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' }).format(value);
}

function ClassicAvatar({ name, src }: { name: string; src?: string | undefined }) {
    return (
        <Avatar size={36} src={src} style={{ backgroundColor: personColor(name) }} className="text-sm!">
            {initials(name)}
        </Avatar>
    );
}

export interface ChatMessageHandlers {
    onReply: (message: ChatMessage) => void;
    onEdit: (message: ChatMessage) => void;
    onDelete: (message: ChatMessage) => void;
    onCopy: (message: ChatMessage) => void;
    onToggleReaction: (message: ChatMessage, emoji: string) => void;
    onRetry: (clientId: string) => void;
    onDiscard: (clientId: string) => void;
    onJump: (messageId: string) => void;
}

/** Tooltip lines. They open below: the toolbar takes the space above the bubble. */
function MarkTooltip({ lines, children }: { lines: string[]; children: ReactElement }) {
    return <Tooltip placement="bottom" title={<span className="whitespace-pre-line wrap-anywhere">{lines.join('\n')}</span>}>{children}</Tooltip>;
}

/** Staff, on a customer's message: another agent has opened the chat this far. Who, on hover. */
function SeenMark({ seenBy }: { seenBy: string }) {
    const label = useChatText().text('seenBy', { names: seenBy });

    return (
        <MarkTooltip lines={[label]}>
            <span role="img" aria-label={label} data-testid="seen-by" className="inline-flex text-xs"><EyeOutlined /></span>
        </MarkTooltip>
    );
}

/** Ticks on every message from my side (mine or a teammate's), and the word too on the last of each group. */
function DeliveryStatus({ message, isRead, seenBy, showLabel, onMine }: { message: ChatMessage; isRead: boolean; seenBy: string; showLabel: boolean; onMine: boolean }) {
    const { text } = useChatText();

    if (message.delivery === 'sending') {
        return (
            <span className="inline-flex items-center gap-1">
                <ClockCircleOutlined aria-label={text('sendingTick')} className="text-[10px]" />
                {showLabel && <span aria-hidden>{text('sendingTick')}</span>}
            </span>
        );
    }
    if (message.delivery === 'failed') {
        return null;
    }

    // For staff "Read" alone could mean a colleague, so once one has seen it the tooltip says who is who.
    const lines = seenBy ? [text(isRead ? 'readByCustomer' : 'notReadByCustomer'), text('seenBy', { names: seenBy })] : [];
    const mark = (
        <span
            role="img"
            aria-label={lines.length > 0 ? lines.join('. ') : text(isRead ? 'readTick' : 'sentTick')}
            title={lines.length > 0 ? undefined : text(isRead ? 'readTick' : 'sentTickHint')}
            data-testid={isRead ? 'tick-read' : 'tick-sent'}
            // My bubble can be the accent colour itself (classic), so use a colour made for it. A
            // teammate's bubble is light, where that colour would fade: bold is enough there.
            className={`inline-flex items-center gap-1 text-[10px] ${isRead ? `font-semibold ${onMine ? 'text-(--cnl-chat-mine-name)' : ''}` : ''}`}
        >
            <span className="inline-flex">
                <CheckOutlined />
                {isRead && <CheckOutlined className="-ml-1.5" />}
            </span>
            {showLabel && <span aria-hidden>{text(isRead ? 'readTick' : 'sentTick')}</span>}
        </span>
    );

    return lines.length > 0 ? <MarkTooltip lines={lines}>{mark}</MarkTooltip> : mark;
}

interface ChatMessageBubbleProps extends ChatMessageHandlers {
    message: ChatMessage;
    conversationKind: ChatConversationKind;
    isMine: boolean;
    isGroupStart: boolean;
    isGroupEnd: boolean;
    isHighlighted: boolean;
    peerLastReadAt?: string | undefined;
    peerLastReadSequence?: string | undefined;
    /** Staff: names of the other agents who have seen it. One string, so an unchanged bubble doesn't render again. */
    seenBy?: string | undefined;
    meId: string;
    query?: string | undefined;
}

function ChatMessageBubbleComponent({
    message,
    conversationKind,
    isMine,
    isGroupStart,
    isGroupEnd,
    isHighlighted,
    peerLastReadAt,
    peerLastReadSequence,
    seenBy = '',
    meId,
    query,
    onReply,
    onEdit,
    onDelete,
    onCopy,
    onToggleReaction,
    onRetry,
    onDiscard,
    onJump,
}: ChatMessageBubbleProps) {
    const chatText = useChatText();
    const { text, locale } = chatText;
    const { capabilities, appearance, isStaff, supportTeamName } = useChat();
    const isClassic = appearance === 'classic';
    const isDeleted = !!message.deletedAt;
    const isSent = message.delivery === 'sent';
    const canAct = isSent && !isDeleted;
    const time = formatStamp(message.createdAt, locale, isClassic);
    const isOnMySide = isMine || !!message.fromMySide;
    const showName = isGroupStart && (isClassic || !isMine);
    const effectiveRole = message.senderRole
        ?? (message.kind === 'system'
            ? 'system'
            : isOnMySide
                ? (isStaff ? 'staff' : 'customer')
                : (isStaff ? 'customer' : 'staff'));
    const useTeamAvatar = conversationKind === 'order' && effectiveRole === 'staff';
    const avatarName = useTeamAvatar ? supportTeamName : message.senderName;
    const avatarSrc = useTeamAvatar ? undefined : message.senderAvatarUrl;

    const moreItems = [
        ...(message.text ? [{ key: 'copy', label: text('actionCopy'), onClick: () => onCopy(message) }] : []),
        ...(isMine && message.kind === 'text' && capabilities.edit
            ? [{ key: 'edit', icon: <EditOutlined />, label: text('actionEdit'), onClick: () => onEdit(message) }]
            : []),
        ...(isMine && capabilities.delete
            ? [{ key: 'delete', danger: true, icon: <DeleteOutlined />, label: text('actionDelete'), onClick: () => onDelete(message) }]
            : []),
    ];
    const hasToolbar = canAct && (capabilities.reactions || capabilities.reply || moreItems.length > 0);

    return (
        <div
            data-message-id={message.id}
            className={`flex gap-2 ${isClassic ? 'px-2 sm:px-4' : 'px-3'} ${isOnMySide ? 'justify-end' : 'justify-start'} ${isGroupStart ? 'mt-3' : (isClassic ? 'mt-2.5' : 'mt-0.5')}`}
        >
            {isClassic && !isOnMySide && (
                <div className="w-9 shrink-0">{isGroupStart && <ClassicAvatar name={avatarName} src={avatarSrc} />}</div>
            )}
            {!isClassic && !isOnMySide && (
                <div className="w-7 shrink-0">
                    {isGroupEnd && (
                        <Avatar
                            size={28}
                            src={avatarSrc}
                            {...(useTeamAvatar ? { style: { backgroundColor: personColor(avatarName) } } : {})}
                            className={useTeamAvatar ? 'text-xs!' : 'bg-(--cnl-chat-avatar-bg)! text-xs!'}
                        >
                            {useTeamAvatar ? initials(avatarName) : message.senderName.charAt(0).toUpperCase()}
                        </Avatar>
                    )}
                </div>
            )}

            {/* Phones: the avatar column already takes a good part of the row, so the bubble may use more of the rest. */}
            <div className={`flex max-w-[85%] sm:max-w-[78%] min-w-0 flex-col ${isOnMySide ? 'items-end' : 'items-start'}`}>
                {/* tabIndex: tapping focuses the bubble, which is how touch screens reach the toolbar. */}
                <div
                    tabIndex={canAct ? 0 : undefined}
                    className={[
                        'group relative max-w-full text-sm leading-snug outline-none transition-shadow',
                        isClassic ? 'rounded-xl border border-solid px-3.5 py-2' : 'rounded-2xl px-3 py-2',
                        isOnMySide
                            ? 'border-transparent bg-(--cnl-chat-mine-bg) text-(--cnl-chat-mine-text)'
                            : 'border-(--cnl-chat-theirs-border) bg-(--cnl-chat-theirs-bg) text-(--cnl-chat-theirs-text)',
                        !isClassic && isOnMySide && isGroupEnd ? 'rounded-br-sm' : '',
                        !isClassic && !isOnMySide && isGroupEnd ? 'rounded-bl-sm' : '',
                        // On my side the bubble can be the accent colour itself (classic): a gap keeps the ring visible.
                        isHighlighted ? `ring-2 ring-(--cnl-chat-accent) ${isOnMySide ? 'ring-offset-2 ring-offset-(--cnl-chat-surface)' : ''}` : '',
                        message.delivery === 'failed' ? 'ring-1 ring-red' : '',
                    ].join(' ')}
                >
                    {showName && (
                        <div
                            className={`mb-2 text-xs font-semibold wrap-anywhere ${isClassic || isOnMySide ? '' : 'text-(--cnl-chat-accent)'}`}
                            style={isOnMySide ? { color: 'var(--cnl-chat-mine-name)' } : isClassic ? { color: personColor(message.senderName) } : undefined}
                        >
                            {message.senderName}
                        </div>
                    )}

                    {message.replyTo && !isDeleted && (message.replyTo.available === false
                        ? (
                                <div className="mb-1.5 rounded border-0 border-l-2 border-solid border-(--cnl-chat-border) bg-(--cnl-chat-quote-bg) px-2 py-1 text-xs italic opacity-75">
                                    {text('replyUnavailable')}
                                </div>
                            )
                        : (
                                <button
                                    type="button"
                                    onClick={() => onJump(message.replyTo!.messageId)}
                                    className="mb-1.5 block w-full cursor-pointer rounded border-0 border-l-2 border-solid border-(--cnl-chat-accent) bg-(--cnl-chat-quote-bg) px-2 py-1 text-left text-xs text-inherit"
                                    style={isOnMySide ? QUOTE_IN_MINE : undefined}
                                >
                                    <span className="block truncate font-semibold text-(--cnl-chat-accent)" style={isOnMySide ? { color: 'var(--cnl-chat-mine-name)' } : undefined}>
                                        {message.replyTo.senderName}
                                    </span>
                                    <span className="line-clamp-2 opacity-85">
                                        {!message.replyTo.text && (message.replyTo.attachmentCount ?? 0) > 1
                                            ? text('previewImages', { count: message.replyTo.attachmentCount! })
                                            : getMessagePreview(message.replyTo, chatText)}
                                    </span>
                                </button>
                            ))}

                    {isDeleted
                        ? <span className="italic opacity-70">{text('messageDeleted')}</span>
                        : <ChatMessageContent message={message} query={query} />}

                    <div className="mt-1.5 flex items-center justify-end gap-2 text-[10px] leading-none opacity-75">
                        {message.editedAt && !isDeleted && <span>{text('edited')}</span>}
                        <time dateTime={message.createdAt}>{time}</time>
                        {seenBy && effectiveRole === 'customer' && !isDeleted && <SeenMark seenBy={seenBy} />}
                        {isOnMySide && !isDeleted && <DeliveryStatus message={message} isRead={isReadByPeer(message, peerLastReadAt, peerLastReadSequence)} seenBy={seenBy} showLabel={isGroupEnd} onMine={isOnMySide} />}
                    </div>

                    {hasToolbar && (
                        <div
                            className={[
                                // Rests on the bubble's top edge, inside its top padding: clear of the name, and no gap to lose hover over.
                                'absolute bottom-[calc(100%-6px)] z-10 hidden items-center rounded-md border border-solid border-(--cnl-chat-border) bg-(--cnl-chat-toolbar-bg) p-0.5 shadow-lg',
                                'group-hover:flex group-focus-within:flex has-[.ant-popover-open]:flex has-[.ant-dropdown-open]:flex',
                                isOnMySide ? 'right-1' : 'left-1',
                            ].join(' ')}
                        >
                            {capabilities.reactions && (
                                <ChatEmojiPicker
                                    label={text('actionReact')}
                                    emojis={capabilities.reactionEmojis ?? CHAT_QUICK_REACTIONS}
                                    columns={6}
                                    placement="top"
                                    onSelect={emoji => onToggleReaction(message, emoji)}
                                >
                                    <Tooltip title={text('actionReact')}>
                                        <button type="button" aria-label={text('actionReact')} className={TOOLBAR_BUTTON}><SmileOutlined /></button>
                                    </Tooltip>
                                </ChatEmojiPicker>
                            )}
                            {capabilities.reply && (
                                <Tooltip title={text('actionReply')}>
                                    <button type="button" aria-label={text('actionReply')} className={TOOLBAR_BUTTON} onClick={() => onReply(message)}>
                                        <RollbackOutlined />
                                    </button>
                                </Tooltip>
                            )}
                            {moreItems.length > 0 && (
                                <Dropdown trigger={['click']} menu={{ items: moreItems }}>
                                    <button type="button" aria-label={text('actionMore')} className={TOOLBAR_BUTTON}><EllipsisOutlined /></button>
                                </Dropdown>
                            )}
                        </div>
                    )}
                </div>

                {capabilities.reactions && message.reactions.length > 0 && !isDeleted && (
                    <div className="-mt-1 flex flex-wrap gap-1 px-1">
                        {message.reactions.map((reaction) => {
                            const isMineReaction = isMyReaction(reaction, meId);
                            const count = reactionCount(reaction);
                            const chip = (
                                <button
                                    key={reaction.emoji}
                                    type="button"
                                    aria-pressed={isMineReaction}
                                    aria-label={reaction.names?.length ? `${reaction.emoji} ${reaction.names.join(', ')}` : reaction.emoji}
                                    onClick={() => onToggleReaction(message, reaction.emoji)}
                                    className={`flex cursor-pointer items-center gap-1 rounded-full border border-solid px-1.5 text-xs leading-5 text-(--cnl-chat-text) ${isMineReaction ? 'border-(--cnl-chat-accent) bg-(--cnl-chat-accent)/30' : 'border-(--cnl-chat-border) bg-(--cnl-chat-surface)'}`}
                                >
                                    <span>{reaction.emoji}</span>
                                    {count > 1 && <span>{count}</span>}
                                </button>
                            );

                            return reaction.names?.length
                                ? <Tooltip key={reaction.emoji} title={reaction.names.join(', ')}>{chip}</Tooltip>
                                : chip;
                        })}
                    </div>
                )}

                {message.delivery === 'failed' && message.clientId && (
                    <div className="mt-1 flex items-center gap-1 text-xs text-red">
                        <ExclamationCircleFilled />
                        <span>{message.failureReason ? `${text('notSent')}: ${text(FAILURE_COPY[message.failureReason])}` : text('notSent')}</span>
                        <Button type="link" size="small" className="h-auto! p-0! text-xs! font-semibold" onClick={() => onRetry(message.clientId!)}>
                            {text('retry')}
                        </Button>
                        <span aria-hidden>·</span>
                        <Button type="link" size="small" className="h-auto! p-0! text-xs! text-(--cnl-chat-muted)!" onClick={() => onDiscard(message.clientId!)}>
                            {text('discard')}
                        </Button>
                    </div>
                )}
            </div>

            {isClassic && isOnMySide && (
                <div className="w-9 shrink-0">{isGroupStart && <ClassicAvatar name={avatarName} src={avatarSrc} />}</div>
            )}
        </div>
    );
}

export const ChatMessageBubble = memo(ChatMessageBubbleComponent);
