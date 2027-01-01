'use client';

import { BellOutlined, LeftOutlined, SearchOutlined } from '@ant-design/icons';
import { Avatar, Button, Modal, Popover, Spin, Switch, Tooltip } from 'antd';
import { use, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ChatComposerHandle } from './chat-composer.tsx';
import type { ChatJumpTarget } from './chat-message-list.tsx';
import type { ChatConversation, ChatMessage, ChatUser } from './chat.type.ts';
import type { ChatImageDraft } from './use-image-drafts.ts';

import { ChatComposer, describeImageFailure } from './chat-composer.tsx';
import { ChatAccountReadyContext } from './chat-drafts.ts';
import { ChatGroupHeading } from './chat-group-heading.tsx';
import { ChatMessageList } from './chat-message-list.tsx';
import { useChat } from './chat-provider.tsx';
import { ChatSearch } from './chat-search.tsx';
import { useChatText } from './chat-text.ts';
import { chatThemeStyle, initials, personColor } from './chat-theme.ts';
import { attachmentErrorValues, caseStaff, isInlineImage } from './chat.util.ts';
import { useChatThread } from './use-chat-thread.ts';

/** Failed photos already announced, by the state they failed in: a photo that fails again has a new one. */
const announcedFailures = new WeakSet<ChatImageDraft>();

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

/**
 * A window belongs to one account and one conversation: another of either gets its own, with nothing
 * of the one before. For a new account it opens once that account's connection has been tried, so its
 * messages aren't read as the user before. The same user reconnecting keeps the window.
 */
export function ChatWindow(props: ChatWindowProps) {
    const { me, appearance } = useChat();
    const isAccountReady = use(ChatAccountReadyContext);

    if (!isAccountReady) {
        return (
            <div style={chatThemeStyle(appearance)} className={`flex h-full min-h-0 w-full items-center justify-center bg-(--cnl-chat-surface) ${props.className ?? ''}`}>
                <Spin />
            </div>
        );
    }

    return <OpenChatWindow key={`${me?.id ?? ''}|${props.conversation.id}`} {...props} />;
}

function OpenChatWindow({ conversation, autoFocus, onBack, headerActions, className = '' }: ChatWindowProps) {
    const { me, connection, retryConnection, isUserOnline, watchConversation, capabilities, notify, alertsEnabled, appearance, isStaff, supportTeamName } = useChat();
    const chatText = useChatText();
    const { text, locale } = chatText;
    const thread = useChatThread(conversation);
    const { replyTo, setReplyTo, isSending, isAccountGone, markRead, sendMessage, sendFile, addImages, cancelImage, retryImage, sendVoice, sendLocation, editMessage, deleteMessage, toggleReaction, ensureLoaded, retrySend, discardFailed, setTyping } = thread;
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
    // Admin General header: the customer first, then the agents who joined, never the viewer.
    const staffPeople = useMemo((): ChatUser[] => (isGeneralStaff
        ? [{ id: peer?.id ?? 'customer', name: customerDisplayName, ...(peer?.avatarUrl ? { avatarUrl: peer.avatarUrl } : {}) }, ...staffCase.agents]
        : []), [isGeneralStaff, peer?.id, peer?.avatarUrl, customerDisplayName, staffCase.agents]);
    const customerPresenceDot = capabilities.presence
        ? <span data-testid="chat-presence-dot" role="img" aria-label={text(isPeerOnline ? 'online' : 'offline')} title={text(isPeerOnline ? 'online' : 'offline')} className={`ml-1 inline-block size-2 rounded-full align-middle ${isPeerOnline ? 'bg-green-400' : 'bg-gray-300'}`} />
        : null;
    const headerTitle = isOrder ? orderTitle : customerDisplayName;
    const headerSubtitle = isOrder ? (isStaff ? customerName : supportTeamName) : '';
    const headerAvatarName = isOrder && !isStaff ? supportTeamName : (customerName || headerTitle);
    const headerAvatarSrc = isOrder && !isStaff ? undefined : peer?.avatarUrl;

    useEffect(() => watchConversation(conversation.id), [watchConversation, conversation.id]);

    // A photo that fails after it was staged (wrong type, too big, upload failed, refused by the
    // server) says so in a toast, once per failure. One that failed while the chat was closed doesn't:
    // the tray shows it when the chat opens.
    const openedId = useRef<string | undefined>(undefined);

    useEffect(() => {
        const isOpening = openedId.current !== conversation.id;

        openedId.current = conversation.id;
        for (const image of thread.images) {
            if (image.status === 'failed' && !announcedFailures.has(image)) {
                announcedFailures.add(image);
                if (!isOpening) {
                    notify.error(`${image.name}: ${describeImageFailure(image, chatText, capabilities)}`);
                }
            }
        }
    }, [conversation.id, thread.images, notify, chatText, capabilities]);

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

    const welcomeLines = useMemo(() => {
        // Staff see the lines as the customer saw them, in the customer's language, as TalkJS showed them.
        if (conversation.welcomeLines?.length) {
            return conversation.welcomeLines;
        }

        return conversation.kind === 'order'
            ? [`${text('welcomeOrder')} ${conversation.orderCode ?? conversation.title}.`, text('welcomeOrderHelp')]
            : [text('welcomeGeneral'), text('welcomeGeneralHelp')];
    }, [conversation.kind, conversation.orderCode, conversation.title, conversation.welcomeLines, text]);

    /** For what can fail late: the next user isn't told about it. */
    const notifyLate = useCallback((message: string) => {
        if (!isAccountGone()) {
            notify.error(message);
        }
    }, [isAccountGone, notify]);
    const showError = useCallback(() => notifyLate(text('genericError')), [notifyLate, text]);
    /** What a file, voice clip or location carries. The quote of a draft that waits behind an edit isn't on screen. */
    const quote = editing ? null : replyTo;
    const dropQuote = useCallback(() => {
        if (quote) {
            setReplyTo(null);
        }
    }, [quote, setReplyTo]);

    const handleFiles = useCallback((files: File[]) => {
        if (isSending) {
            return;
        }

        const limitValues = attachmentErrorValues(capabilities, locale);
        // Photos wait in the composer and go out with the next message (which carries the quote).
        const photos = capabilities.images ? files.filter(file => isInlineImage(file.type)) : [];
        const others = files.filter(file => !photos.includes(file));

        addImages(photos).forEach(({ file, error }) => notify.error(`${file.name}: ${text(error, limitValues)}`));
        others.forEach((file, index) => {
            // Only the first file in a batch carries the quote.
            const error = sendFile(file, index === 0 ? (quote ?? undefined) : undefined);

            if (error) {
                notify.error(`${file.name}: ${text(error, limitValues)}`);
            }
        });
        if (others.length > 0) {
            dropQuote();
        }
    }, [addImages, capabilities, dropQuote, isSending, locale, notify, quote, sendFile, text]);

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
                sendLocation({ latitude: coords.latitude, longitude: coords.longitude }, quote ?? undefined);
                dropQuote();
            },
            () => notifyLate(text('locationDenied')),
            { timeout: 10_000 },
        );
    };

    const handlers = useMemo(() => ({
        onReply: (message: ChatMessage) => {
            setEditing(null);
            setReplyTo(message);
            composerRef.current?.focus();
        },
        // The draft and its quote wait until the edit is over.
        onEdit: setEditing,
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
    }), [notify, text, showError, setReplyTo, toggleReaction, retrySend, discardFailed, handleJump]);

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
                    setIsDraggingFile(!isSending);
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
                                            <ChatGroupHeading people={activeStaff} total={1 + activeStaff.length} classic={true} />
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
                                            <ChatGroupHeading people={staffPeople} total={staffParticipantCount} classic={true} afterFirstName={customerPresenceDot} />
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
                                            <ChatGroupHeading people={activeStaff} total={1 + activeStaff.length} classic={false} />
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
                                            <ChatGroupHeading people={staffPeople} total={staffParticipantCount} classic={false} afterFirstName={customerPresenceDot} />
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

            {(connection === 'reconnecting' || (capabilities.staffAlerts && connection === 'connecting')) && (
                <div role="status" className="shrink-0 bg-yellow/15 px-3 py-1 text-center text-xs text-yellow">
                    {text('connectionReconnecting')}
                </div>
            )}

            {capabilities.staffAlerts && connection === 'failed' && (
                <div role="status" className="shrink-0 bg-yellow/15 px-3 py-1 text-center text-xs text-yellow">
                    {text('loadFailed')}
                    <Button type="link" size="small" onClick={retryConnection}>{text('retry')}</Button>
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
                    staffReaders={isStaff ? conversation.staffReaders : undefined}
                    welcomeLines={welcomeLines}
                    query={query}
                    jumpTarget={jumpTarget}
                    onBottomChange={handleBottomChange}
                    {...handlers}
                />
            )}

            <ChatComposer
                ref={composerRef}
                conversation={conversation}
                replyTo={replyTo}
                editing={editing}
                isDisabled={thread.status !== 'ready'}
                {...(autoFocus ? { autoFocus } : {})}
                draftText={thread.draftText}
                onDraftText={thread.setDraftText}
                isSending={isSending}
                sendFailure={thread.sendFailure}
                onSendText={value => sendMessage(value, replyTo ?? undefined)}
                onSaveEdit={(value) => {
                    if (editing && value !== editing.text) {
                        editMessage(editing.id, value).catch(showError);
                    }
                    setEditing(null);
                }}
                onCancelContext={() => (editing ? setEditing(null) : setReplyTo(null))}
                onFiles={handleFiles}
                onVoice={({ blob, durationSec }) => {
                    sendVoice(blob, durationSec, quote ?? undefined);
                    dropQuote();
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
