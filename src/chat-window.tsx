'use client';

import { BellOutlined, LeftOutlined, SearchOutlined } from '@ant-design/icons';
import { Avatar, Button, Modal, Popover, Spin, Switch, Tooltip } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ChatComposerHandle } from './chat-composer.tsx';
import type { ChatJumpTarget } from './chat-message-list.tsx';
import type { ChatConversation, ChatMessage, ChatUser } from './chat.type.ts';

import { ChatComposer, describeImageFailure } from './chat-composer.tsx';
import { ChatMessageList } from './chat-message-list.tsx';
import { useChat } from './chat-provider.tsx';
import { ChatSearch } from './chat-search.tsx';
import { useChatText } from './chat-text.ts';
import { chatThemeStyle, initials, personColor } from './chat-theme.ts';
import { attachmentErrorValues, caseStaff, isInlineImage } from './chat.util.ts';
import { useChatThread } from './use-chat-thread.ts';

const HEADER_BUTTON = 'text-(--cnl-chat-header-text)/80! hover:text-(--cnl-chat-header-text)! shrink-0';

function staffFromFollowers(followerNames: readonly string[], messages: readonly ChatMessage[]): ChatUser[] {
    const avatarByName = new Map<string, string>();

    for (const message of messages) {
        if (message.kind !== 'system' && message.senderRole === 'staff' && message.senderAvatarUrl && !avatarByName.has(message.senderName)) {
            avatarByName.set(message.senderName, message.senderAvatarUrl);
        }
    }

    return followerNames.reduce<ChatUser[]>((list, rawName, index) => {
        const name = rawName.trim();

        if (!name) {
            return list;
        }

        const avatarUrl = avatarByName.get(rawName) ?? avatarByName.get(name);

        list.push({
            id: `follower-${index}-${name}`,
            name,
            ...(avatarUrl ? { avatarUrl } : {}),
        });

        return list;
    }, []);
}

function AlertSettings() {
    const { alertPreferences, setAlertPreferences, notify } = useChat();
    const { text } = useChatText();

    const handleDesktop = async (enabled: boolean) => {
        if (enabled && typeof Notification !== 'undefined' && Notification.permission !== 'granted') {
            const permission = await Notification.requestPermission();

            if (permission !== 'granted') {
                notify.error(text('alertDesktopBlocked'));

                return;
            }
        }
        setAlertPreferences({ ...alertPreferences, desktop: enabled });
    };

    return (
        <Popover
            trigger="click"
            placement="bottomRight"
            content={(
                <div className="flex w-56 flex-col gap-3 text-sm">
                    <label className="flex items-center justify-between gap-3">
                        {text('alertSound')}
                        <Switch
                            size="small"
                            checked={alertPreferences.sound}
                            onChange={sound => setAlertPreferences({ ...alertPreferences, sound })}
                        />
                    </label>
                    <label className="flex items-center justify-between gap-3">
                        {text('alertDesktop')}
                        <Switch size="small" checked={alertPreferences.desktop} onChange={handleDesktop} />
                    </label>
                </div>
            )}
        >
            <Tooltip title={text('alertsTitle')}>
                <Button type="text" size="small" aria-label={text('alertsTitle')} icon={<BellOutlined />} className={HEADER_BUTTON} />
            </Tooltip>
        </Popover>
    );
}

interface ChatWindowProps {
    conversation: ChatConversation;
    autoFocus?: boolean;
    onBack?: () => void;
    headerActions?: React.ReactNode;
    className?: string;
}

export function ChatWindow({ conversation, autoFocus, onBack, headerActions, className = '' }: ChatWindowProps) {
    const { me, connection, isUserOnline, watchConversation, capabilities, notify, alertsEnabled, appearance, isStaff, supportTeamName } = useChat();
    const chatText = useChatText();
    const { text, locale } = chatText;
    const thread = useChatThread(conversation);
    const { markRead, sendMessage, sendFile, addImages, cancelImage, retryImage, sendVoice, sendLocation, editMessage, deleteMessage, toggleReaction, ensureLoaded, retrySend, discardFailed, setTyping } = thread;
    const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
    const [editing, setEditing] = useState<ChatMessage | null>(null);
    const [deleting, setDeleting] = useState<ChatMessage | null>(null);
    const [isSharingLocation, setIsSharingLocation] = useState(false);
    const [isSearching, setIsSearching] = useState(false);
    const [query, setQuery] = useState('');
    const [jumpTarget, setJumpTarget] = useState<ChatJumpTarget | null>(null);
    const [isDraggingFile, setIsDraggingFile] = useState(false);
    const isAtBottomRef = useRef(true);
    const composerRef = useRef<ChatComposerHandle>(null);
    const meId = me?.id ?? '';
    const peer = conversation.participants.find(participant => participant.id !== meId);
    const isPeerOnline = conversation.participants.some(participant => participant.id !== meId && isUserOnline(participant.id));
    const lastMessageId = thread.messages.at(-1)?.id;
    const isClassic = appearance === 'classic';
    const isOrder = conversation.kind === 'order';
    const isGeneralCustomer = conversation.kind === 'general' && !isStaff;
    const isGeneralStaff = conversation.kind === 'general' && isStaff;
    const orderTitle = conversation.orderCode ?? conversation.title;
    const customerName = peer?.name ?? '';
    const activeStaff = useMemo((): ChatUser[] => {
        if (!isGeneralCustomer) {
            return [];
        }
        if (conversation.followerNames !== undefined) {
            return staffFromFollowers(conversation.followerNames, thread.messages);
        }

        return caseStaff(thread.messages, conversation.doneThroughSequence, supportTeamName);
    }, [isGeneralCustomer, conversation.followerNames, thread.messages, conversation.doneThroughSequence, supportTeamName]);
    const visibleStaff = activeStaff.slice(0, 3);
    const staffOverflow = Math.max(0, activeStaff.length - visibleStaff.length);
    const fullStaffNames = activeStaff.map(member => member.name).join(', ');
    const staffNamesSummary = visibleStaff.map(member => member.name).join(', ') + (staffOverflow > 0 ? ` +${staffOverflow}` : '');
    const staffCase = useMemo((): { agents: ChatUser[]; viewerJoined: boolean } => {
        if (!isGeneralStaff) {
            return { agents: [], viewerJoined: false };
        }
        if (conversation.followerNames !== undefined) {
            return {
                agents: staffFromFollowers(conversation.followerNames, thread.messages),
                viewerJoined: Boolean(conversation.following),
            };
        }

        const all = caseStaff(thread.messages, conversation.doneThroughSequence, supportTeamName);

        return {
            agents: all.filter(member => member.id !== meId),
            viewerJoined: Boolean(meId) && all.some(member => member.id === meId),
        };
    }, [isGeneralStaff, conversation.followerNames, conversation.following, thread.messages, conversation.doneThroughSequence, supportTeamName, meId]);
    const customerDisplayName = customerName || conversation.title;
    const staffParticipantCount = 1 + staffCase.agents.length + (staffCase.viewerJoined ? 1 : 0);
    const staffVisibleAvatars = useMemo((): ChatUser[] => {
        if (!isGeneralStaff) {
            return [];
        }
        const customerAvatar: ChatUser = {
            id: peer?.id ?? 'customer',
            name: customerDisplayName,
            ...(peer?.avatarUrl ? { avatarUrl: peer.avatarUrl } : {}),
        };

        return [
            customerAvatar,
            ...staffCase.agents,
            ...(staffCase.viewerJoined && me ? [me] : []),
        ].slice(0, 3);
    }, [isGeneralStaff, peer?.id, peer?.avatarUrl, customerDisplayName, staffCase.agents, staffCase.viewerJoined, me]);
    const staffAgentNames = staffCase.agents.map(member => member.name).join(' · ');
    const headerTitle = isOrder ? orderTitle : customerDisplayName;
    const headerSubtitle = isOrder ? (isStaff ? customerName : supportTeamName) : '';
    const headerAvatarName = isOrder && !isStaff ? supportTeamName : (customerName || headerTitle);
    const headerAvatarSrc = isOrder && !isStaff ? undefined : peer?.avatarUrl;

    useEffect(() => watchConversation(conversation.id), [watchConversation, conversation.id]);

    // A photo that fails after it was staged (wrong type, too big, upload failed, refused by the
    // server) says so in a toast, once per failure. A retry that fails again toasts again, because
    // the photo leaves "failed" while it retries.
    const toastedFailures = useRef(new Set<string>());

    useEffect(() => {
        for (const image of thread.images) {
            if (image.status !== 'failed') {
                toastedFailures.current.delete(image.key);
            }
            else if (!toastedFailures.current.has(image.key)) {
                toastedFailures.current.add(image.key);
                notify.error(`${image.name}: ${describeImageFailure(image, chatText, capabilities)}`);
            }
        }
        for (const key of toastedFailures.current) {
            if (!thread.images.some(image => image.key === key)) {
                toastedFailures.current.delete(key);
            }
        }
    }, [thread.images, notify, chatText, capabilities]);

    const markReadIfVisible = useCallback(() => {
        if (isAtBottomRef.current && document.visibilityState === 'visible') {
            markRead();
        }
    }, [markRead]);

    useEffect(() => {
        markReadIfVisible();
        document.addEventListener('visibilitychange', markReadIfVisible);

        return () => document.removeEventListener('visibilitychange', markReadIfVisible);
    }, [markReadIfVisible, lastMessageId]);

    const welcomeLines = useMemo(() => (conversation.kind === 'order'
        ? [`${text('welcomeOrder')} ${conversation.orderCode ?? conversation.title}.`, text('welcomeOrderHelp')]
        : [text('welcomeGeneral'), text('welcomeGeneralHelp')]), [conversation.kind, conversation.orderCode, conversation.title, text]);

    const showError = useCallback(() => notify.error(text('genericError')), [notify, text]);

    const handleFiles = useCallback((files: File[]) => {
        const limitValues = attachmentErrorValues(capabilities, locale);
        // Photos wait in the composer and go out with the next message (which carries the quote).
        const photos = capabilities.images ? files.filter(file => isInlineImage(file.type)) : [];
        const others = files.filter(file => !photos.includes(file));

        addImages(photos).forEach(({ file, error }) => notify.error(`${file.name}: ${text(error, limitValues)}`));
        others.forEach((file, index) => {
            // Only the first file in a batch carries the quote.
            const error = sendFile(file, index === 0 ? (replyTo ?? undefined) : undefined);

            if (error) {
                notify.error(`${file.name}: ${text(error, limitValues)}`);
            }
        });
        if (others.length > 0) {
            setReplyTo(null);
        }
    }, [addImages, capabilities, locale, notify, replyTo, sendFile, text]);

    const handleJump = useCallback(async (messageId: string) => {
        if (await ensureLoaded(messageId).catch(() => false)) {
            setJumpTarget(current => ({ messageId, nonce: (current?.nonce ?? 0) + 1 }));
        }
    }, [ensureLoaded]);

    const handleShareLocation = () => {
        setIsSharingLocation(false);

        if (!navigator.geolocation) {
            notify.error(text('locationDenied'));

            return;
        }

        navigator.geolocation.getCurrentPosition(
            ({ coords }) => {
                sendLocation({ latitude: coords.latitude, longitude: coords.longitude }, replyTo ?? undefined);
                setReplyTo(null);
            },
            () => notify.error(text('locationDenied')),
            { timeout: 10_000 },
        );
    };

    const handlers = useMemo(() => ({
        onReply: (message: ChatMessage) => {
            setEditing(null);
            setReplyTo(message);
            composerRef.current?.focus();
        },
        onEdit: (message: ChatMessage) => {
            setReplyTo(null);
            setEditing(message);
        },
        onDelete: setDeleting,
        onCopy: (message: ChatMessage) => {
            void navigator.clipboard?.writeText(message.text).then(() => notify.success(text('copied')), showError);
        },
        onToggleReaction: (message: ChatMessage, emoji: string) => {
            toggleReaction(message.id, emoji).catch(showError);
        },
        onRetry: retrySend,
        onDiscard: discardFailed,
        onJump: (messageId: string) => void handleJump(messageId),
    }), [notify, text, showError, toggleReaction, retrySend, discardFailed, handleJump]);

    const handleBottomChange = useCallback((isAtBottom: boolean) => {
        isAtBottomRef.current = isAtBottom;
        markReadIfVisible();
    }, [markReadIfVisible]);

    const closeSearch = useCallback(() => {
        setIsSearching(false);
        setQuery('');
    }, []);

    return (
        <section
            aria-label={conversation.title}
            style={chatThemeStyle(appearance)}
            className={`relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-(--cnl-chat-surface) text-(--cnl-chat-text) ${className}`}
            onDragOver={(event) => {
                if (event.dataTransfer.types.includes('Files')) {
                    event.preventDefault();
                    setIsDraggingFile(true);
                }
            }}
            onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setIsDraggingFile(false);
                }
            }}
            onDrop={(event) => {
                event.preventDefault();
                setIsDraggingFile(false);
                handleFiles(Array.from(event.dataTransfer.files));
            }}
        >
            {isClassic
                ? (
                        <header className="flex shrink-0 items-center gap-3 bg-(--cnl-chat-header-bg) px-4 py-2.5 text-(--cnl-chat-header-text)">
                            {onBack && (
                                <Button type="text" size="small" aria-label={text('back')} icon={<LeftOutlined />} onClick={onBack} className={`${HEADER_BUTTON} md:hidden!`} />
                            )}
                            {isGeneralCustomer
                                ? activeStaff.length > 0
                                    ? (
                                            <>
                                                <div className="flex shrink-0 items-center -space-x-2">
                                                    {visibleStaff.map(member => (
                                                        <Avatar
                                                            key={member.id}
                                                            size={32}
                                                            src={member.avatarUrl}
                                                            style={{ backgroundColor: personColor(member.name) }}
                                                            className="shrink-0 border-2! border-solid! border-white! text-xs!"
                                                        >
                                                            {initials(member.name)}
                                                        </Avatar>
                                                    ))}
                                                    {staffOverflow > 0 && (
                                                        <Avatar size={32} className="shrink-0 border-2! border-solid! border-white! bg-(--cnl-chat-avatar-bg)! text-xs!">
                                                            +{staffOverflow}
                                                        </Avatar>
                                                    )}
                                                </div>
                                                <Tooltip title={fullStaffNames}>
                                                    <div aria-label={fullStaffNames} className="min-w-0 flex-1 truncate text-sm font-semibold">
                                                        {staffNamesSummary}
                                                    </div>
                                                </Tooltip>
                                            </>
                                        )
                                    : (
                                            <>
                                                <Avatar size={36} style={{ backgroundColor: personColor(supportTeamName) }} className="shrink-0 border-2! border-solid! border-white! text-sm!">
                                                    {initials(supportTeamName)}
                                                </Avatar>
                                                <div className="min-w-0 flex-1 truncate text-sm font-medium">{text('supportWillReply')}</div>
                                            </>
                                        )
                                : isGeneralStaff
                                    ? (
                                            <>
                                                <div className={`flex shrink-0 items-center ${staffParticipantCount >= 2 ? '-space-x-2' : ''}`}>
                                                    {staffVisibleAvatars.map(member => (
                                                        <Avatar
                                                            key={member.id}
                                                            size={staffParticipantCount >= 2 ? 32 : 36}
                                                            src={member.avatarUrl}
                                                            style={{ backgroundColor: personColor(member.name) }}
                                                            className={`shrink-0 border-2! border-solid! border-white! ${staffParticipantCount >= 2 ? 'text-xs!' : 'text-sm!'}`}
                                                        >
                                                            {initials(member.name)}
                                                        </Avatar>
                                                    ))}
                                                    {staffParticipantCount >= 2 && (
                                                        <span
                                                            data-testid="chat-participant-count"
                                                            className="flex size-8 shrink-0 items-center justify-center rounded-full border-2 border-solid border-white bg-(--cnl-chat-avatar-bg) text-xs font-medium"
                                                        >
                                                            {staffParticipantCount}
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="min-w-0 flex-1 leading-tight">
                                                    <div className="truncate text-[15px] font-semibold">{customerDisplayName}</div>
                                                    {staffAgentNames
                                                        ? (
                                                                <Tooltip title={staffAgentNames}>
                                                                    <div className="flex items-center gap-1 truncate text-xs">
                                                                        <span className="truncate">{staffAgentNames}</span>
                                                                        {capabilities.presence && (
                                                                            <span data-testid="chat-presence-dot" role="img" aria-label={text(isPeerOnline ? 'online' : 'offline')} title={text(isPeerOnline ? 'online' : 'offline')} className={`inline-block size-2 shrink-0 rounded-full ${isPeerOnline ? 'bg-green-400' : 'bg-white'}`} />
                                                                        )}
                                                                    </div>
                                                                </Tooltip>
                                                            )
                                                        : capabilities.presence && (
                                                            <div className="flex items-center gap-1 truncate text-xs">
                                                                <span data-testid="chat-presence-dot" role="img" aria-label={text(isPeerOnline ? 'online' : 'offline')} title={text(isPeerOnline ? 'online' : 'offline')} className={`inline-block size-2 rounded-full ${isPeerOnline ? 'bg-green-400' : 'bg-white'}`} />
                                                            </div>
                                                        )}
                                                </div>
                                            </>
                                        )
                                    : (
                                        <>
                                            <Avatar size={36} src={headerAvatarSrc} style={{ backgroundColor: personColor(headerAvatarName) }} className="shrink-0 border-2! border-solid! border-white! text-sm!">
                                                {initials(headerAvatarName)}
                                            </Avatar>
                                            <div className="min-w-0 flex-1 leading-tight">
                                                <div className="truncate text-[15px] font-semibold">{headerTitle}</div>
                                                {headerSubtitle
                                                    ? (
                                                            <div className="flex items-center gap-1 truncate text-xs">
                                                                {headerSubtitle}
                                                                {capabilities.presence && (
                                                                    <span data-testid="chat-presence-dot" role="img" aria-label={text(isPeerOnline ? 'online' : 'offline')} title={text(isPeerOnline ? 'online' : 'offline')} className={`inline-block size-2 rounded-full ${isPeerOnline ? 'bg-green-400' : 'bg-white'}`} />
                                                                )}
                                                            </div>
                                                        )
                                                    : capabilities.presence && (
                                                        <div className="flex items-center gap-1 truncate text-xs">
                                                            <span data-testid="chat-presence-dot" role="img" aria-label={text(isPeerOnline ? 'online' : 'offline')} title={text(isPeerOnline ? 'online' : 'offline')} className={`inline-block size-2 rounded-full ${isPeerOnline ? 'bg-green-400' : 'bg-white'}`} />
                                                        </div>
                                                    )}
                                            </div>
                                        </>
                                    )}
                            {alertsEnabled && <AlertSettings />}
                            {headerActions}
                        </header>
                    )
                : (
                        <header className="flex shrink-0 items-center gap-2 border-0 border-b border-solid border-(--cnl-chat-border) bg-(--cnl-chat-header-bg) px-3 py-2 text-(--cnl-chat-header-text)">
                            {onBack && (
                                <Button type="text" size="small" aria-label={text('back')} icon={<LeftOutlined />} onClick={onBack} className={`${HEADER_BUTTON} md:hidden!`} />
                            )}
                            {isGeneralCustomer
                                ? activeStaff.length > 0
                                    ? (
                                            <>
                                                <div className="flex shrink-0 items-center -space-x-2">
                                                    {visibleStaff.map(member => (
                                                        <Avatar
                                                            key={member.id}
                                                            size={28}
                                                            src={member.avatarUrl}
                                                            style={{ backgroundColor: personColor(member.name) }}
                                                            className="shrink-0 border-2! border-solid! border-(--cnl-chat-header-bg)! text-[11px]!"
                                                        >
                                                            {initials(member.name)}
                                                        </Avatar>
                                                    ))}
                                                    {staffOverflow > 0 && (
                                                        <Avatar size={28} className="shrink-0 border-2! border-solid! border-(--cnl-chat-header-bg)! bg-(--cnl-chat-avatar-bg)! text-[11px]!">
                                                            +{staffOverflow}
                                                        </Avatar>
                                                    )}
                                                </div>
                                                <Tooltip title={fullStaffNames}>
                                                    <div aria-label={fullStaffNames} className="min-w-0 flex-1 truncate text-sm font-semibold">
                                                        {staffNamesSummary}
                                                    </div>
                                                </Tooltip>
                                            </>
                                        )
                                    : (
                                            <>
                                                <Avatar size={32} style={{ backgroundColor: personColor(supportTeamName) }} className="shrink-0 text-xs!">
                                                    {initials(supportTeamName)}
                                                </Avatar>
                                                <div className="min-w-0 flex-1 truncate text-sm text-(--cnl-chat-muted)">{text('supportWillReply')}</div>
                                            </>
                                        )
                                : isGeneralStaff
                                    ? (
                                            <>
                                                <div className={`relative flex shrink-0 items-center ${staffParticipantCount >= 2 ? '-space-x-2' : ''}`}>
                                                    {staffVisibleAvatars.map(member => (
                                                        <Avatar
                                                            key={member.id}
                                                            size={staffParticipantCount >= 2 ? 28 : 32}
                                                            src={member.avatarUrl}
                                                            style={{ backgroundColor: personColor(member.name) }}
                                                            className={staffParticipantCount >= 2
                                                                ? 'shrink-0 border-2! border-solid! border-(--cnl-chat-header-bg)! text-[11px]!'
                                                                : 'shrink-0 text-xs!'}
                                                        >
                                                            {initials(member.name)}
                                                        </Avatar>
                                                    ))}
                                                    {staffParticipantCount >= 2 && (
                                                        <span
                                                            data-testid="chat-participant-count"
                                                            className="flex size-7 shrink-0 items-center justify-center rounded-full border-2 border-solid border-(--cnl-chat-header-bg) bg-(--cnl-chat-avatar-bg) text-[11px] font-medium"
                                                        >
                                                            {staffParticipantCount}
                                                        </span>
                                                    )}
                                                    {capabilities.presence && staffParticipantCount < 2 && (
                                                        <span
                                                            data-testid="chat-presence-dot"
                                                            role="img" aria-label={text(isPeerOnline ? 'online' : 'offline')} title={text(isPeerOnline ? 'online' : 'offline')}
                                                            className={`absolute right-0 bottom-0 size-2.5 rounded-full border-2 border-solid border-(--cnl-chat-header-bg) ${isPeerOnline ? 'bg-green-400' : 'bg-gray-400'}`}
                                                        />
                                                    )}
                                                </div>
                                                <div className="min-w-0 flex-1 leading-tight">
                                                    <div className="truncate text-sm font-semibold">{customerDisplayName}</div>
                                                    {staffAgentNames && (
                                                        <Tooltip title={staffAgentNames}>
                                                            <div className="truncate text-xs text-(--cnl-chat-muted)">{staffAgentNames}</div>
                                                        </Tooltip>
                                                    )}
                                                </div>
                                            </>
                                        )
                                    : (
                                        <>
                                            <div className="relative shrink-0">
                                                <Avatar
                                                    size={32}
                                                    src={headerAvatarSrc}
                                                    {...(isOrder && !isStaff ? { style: { backgroundColor: personColor(supportTeamName) } } : {})}
                                                    className={isOrder && !isStaff ? 'text-xs!' : 'bg-(--cnl-chat-avatar-bg)!'}
                                                >
                                                    {isOrder && !isStaff ? initials(supportTeamName) : headerAvatarName.charAt(0).toUpperCase()}
                                                </Avatar>
                                                {capabilities.presence && (
                                                    <span
                                                        data-testid="chat-presence-dot"
                                                        role="img" aria-label={text(isPeerOnline ? 'online' : 'offline')} title={text(isPeerOnline ? 'online' : 'offline')}
                                                        className={`absolute right-0 bottom-0 size-2.5 rounded-full border-2 border-solid border-(--cnl-chat-header-bg) ${isPeerOnline ? 'bg-green-400' : 'bg-gray-400'}`}
                                                    />
                                                )}
                                            </div>
                                            <div className="min-w-0 flex-1 leading-tight">
                                                <div className="truncate text-sm font-semibold">{headerTitle}</div>
                                                {headerSubtitle && (
                                                    <div className="truncate text-xs text-(--cnl-chat-muted)">{headerSubtitle}</div>
                                                )}
                                            </div>
                                        </>
                                    )}
                            {capabilities.search && (
                                <Tooltip title={text('searchOpen')}>
                                    <Button type="text" size="small" aria-label={text('searchOpen')} aria-pressed={isSearching} icon={<SearchOutlined />} onClick={() => (isSearching ? closeSearch() : setIsSearching(true))} className={HEADER_BUTTON} />
                                </Tooltip>
                            )}
                            {alertsEnabled && <AlertSettings />}
                            {headerActions}
                        </header>
                    )}

            {isSearching && (
                <ChatSearch conversationId={conversation.id} onQueryChange={setQuery} onJump={handleJump} onClose={closeSearch} />
            )}

            {connection === 'reconnecting' && (
                <div role="status" className="shrink-0 bg-yellow/15 px-3 py-1 text-center text-xs text-yellow">
                    {text('connectionReconnecting')}
                </div>
            )}

            {thread.status === 'loading' && (
                <div className="flex min-h-0 flex-1 items-center justify-center"><Spin /></div>
            )}

            {thread.status === 'error' && (
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
                    <div className="font-medium">{text(thread.loadFailure === 'migrating' ? 'chatMigrating' : 'loadFailed')}</div>
                    <Button type="primary" onClick={thread.retryLoad} className="bg-(--cnl-chat-accent)!">{text('retry')}</Button>
                </div>
            )}

            {thread.status === 'ready' && (
                <ChatMessageList
                    thread={thread}
                    conversationKind={conversation.kind}
                    meId={meId}
                    welcomeLines={welcomeLines}
                    query={query}
                    jumpTarget={jumpTarget}
                    onBottomChange={handleBottomChange}
                    {...handlers}
                />
            )}

            <ChatComposer
                ref={composerRef}
                replyTo={replyTo}
                editing={editing}
                isDisabled={thread.status !== 'ready'}
                {...(autoFocus ? { autoFocus } : {})}
                onSendText={(value) => {
                    if (sendMessage(value, replyTo ?? undefined)) {
                        setReplyTo(null);
                    }
                }}
                onSaveEdit={(value) => {
                    if (editing && value !== editing.text) {
                        editMessage(editing.id, value).catch(showError);
                    }
                    setEditing(null);
                }}
                onCancelContext={() => {
                    setReplyTo(null);
                    setEditing(null);
                }}
                onFiles={handleFiles}
                onVoice={({ blob, durationSec }) => {
                    sendVoice(blob, durationSec, replyTo ?? undefined);
                    setReplyTo(null);
                }}
                onShareLocation={() => setIsSharingLocation(true)}
                onVoiceError={error => notify.error(text(error))}
                onTyping={setTyping}
                images={thread.images}
                onCancelImage={cancelImage}
                onRetryImage={retryImage}
            />

            {isDraggingFile && (
                <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-black/70 text-sm font-semibold text-primary-extra outline-2 -outline-offset-8 outline-primary-extra outline-dashed">
                    {text('dropFiles')}
                </div>
            )}

            <Modal
                open={!!deleting}
                title={text('deleteConfirmTitle')}
                okText={text('actionDelete')}
                cancelText={text('cancel')}
                okButtonProps={{ danger: true }}
                onCancel={() => setDeleting(null)}
                onOk={() => {
                    if (deleting) {
                        deleteMessage(deleting.id).catch(showError);
                    }
                    setDeleting(null);
                }}
            >
                {text('deleteConfirmBody')}
            </Modal>

            <Modal
                open={isSharingLocation}
                title={text('locationShareTitle')}
                okText={text('locationShareConfirm')}
                cancelText={text('cancel')}
                onCancel={() => setIsSharingLocation(false)}
                onOk={handleShareLocation}
            >
                {text('locationShareBody')}
            </Modal>
        </section>
    );
}
