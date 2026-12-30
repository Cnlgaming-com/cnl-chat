'use client';

import type { GetRef } from 'antd';

import { AudioOutlined, CloseOutlined, DeleteOutlined, EnvironmentOutlined, PaperClipOutlined, ReloadOutlined, SendOutlined, SmileOutlined } from '@ant-design/icons';
import { Button, Dropdown, Input, Progress, Tooltip } from 'antd';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';

import type { ChatText } from './chat-text.ts';
import type { ChatCapabilities, ChatConversation, ChatFailureReason, ChatMessage } from './chat.type.ts';
import type { ChatImageDraft } from './use-image-drafts.ts';
import type { VoiceRecorderError, VoiceRecording } from './use-voice-recorder.ts';

import { ChatEmojiPicker } from './chat-emoji-picker.tsx';
import { FAILURE_COPY } from './chat-message-bubble.tsx';
import { useChat } from './chat-provider.tsx';
import { ChatTemplateList, templateOptionId } from './chat-template-list.tsx';
import { getMessagePreview, useChatText } from './chat-text.ts';
import { attachmentErrorValues, CHAT_MAX_TEXT_LENGTH, formatDuration } from './chat.util.ts';
import { useChatTemplates } from './use-chat-templates.ts';
import { canSendMessage } from './use-image-drafts.ts';
import { useVoiceRecorder } from './use-voice-recorder.ts';

type TextAreaRef = GetRef<typeof Input.TextArea>;

const TYPING_IDLE_MS = 3000;
const ICON_BUTTON = 'text-(--cnl-chat-muted)! hover:text-(--cnl-chat-text)! shrink-0';

export interface ChatComposerHandle {
    focus: () => void;
}

interface ChatComposerProps {
    ref?: React.Ref<ChatComposerHandle>;
    conversation: ChatConversation;
    replyTo: ChatMessage | null;
    editing: ChatMessage | null;
    /** The message being written. An edit has its own text and leaves this alone. */
    draftText: string;
    onDraftText: (text: string) => void;
    /** A message with photos is on its way: it stays in the composer, locked, until the server answers. */
    isSending?: boolean;
    /** Why that message wasn't sent. */
    sendFailure?: ChatFailureReason | undefined;
    isDisabled?: boolean;
    autoFocus?: boolean;
    onSendText: (text: string) => void;
    onSaveEdit: (text: string) => void;
    onCancelContext: () => void;
    onFiles: (files: File[]) => void;
    onVoice: (recording: VoiceRecording) => void;
    onShareLocation: () => void;
    onVoiceError: (error: VoiceRecorderError) => void;
    onTyping: (isTyping: boolean) => void;
    /** Photos staged for the next message. Send stays off until every one is uploaded. */
    images?: ChatImageDraft[];
    onCancelImage?: (key: string) => void;
    onRetryImage?: (key: string) => void;
}

/** Why a photo in the tray failed, in words: the same text on its hover and in the toast. */
export function describeImageFailure(image: Pick<ChatImageDraft, 'error' | 'failureReason'>, { text, locale }: Pick<ChatText, 'locale' | 'text'>, capabilities: Pick<ChatCapabilities, 'imageMimeTypes' | 'maxAttachmentBytes' | 'maxAttachmentsPerMessage'>): string {
    if (image.error) {
        return text(image.error, attachmentErrorValues(capabilities, locale));
    }

    return image.failureReason ? text(FAILURE_COPY[image.failureReason]) : text('imageFailed');
}

function ImageTray({ images, isLocked, onCancel, onRetry }: { images: ChatImageDraft[]; isLocked: boolean; onCancel: (key: string) => void; onRetry: (key: string) => void }) {
    const chatText = useChatText();
    const { text } = chatText;
    const { capabilities } = useChat();

    return (
        <ul aria-label={text('previewImage')} className="m-0 flex list-none gap-2 overflow-x-auto border-0 border-t border-solid border-(--cnl-chat-border) px-3 pt-2 pb-0">
            {images.map((image) => {
                const isBusy = image.status === 'preparing' || image.status === 'uploading';
                const isFailed = image.status === 'failed';
                const failure = describeImageFailure(image, chatText, capabilities);
                const closeLabel = text(isBusy ? 'imageCancel' : 'imageRemove');

                return (
                    <li key={image.key} data-testid="chat-image-draft" data-status={image.status} className="relative size-16 shrink-0">
                        <img
                            src={image.previewUrl}
                            alt={image.name}
                            className={`size-16 rounded-lg object-cover ${isBusy ? 'opacity-60' : ''} ${isFailed ? 'opacity-40 outline-2 outline-red outline-solid' : ''}`}
                        />
                        {isBusy && (
                            <span role="status" aria-label={text('imageUploading', { name: image.name })} className="absolute inset-x-1 bottom-1">
                                <Progress percent={image.progress} size="small" showInfo={false} strokeColor="#7cf3e0" className="m-0! block" />
                            </span>
                        )}
                        {isFailed && (
                            <Tooltip title={failure}>
                                {image.error
                                    ? <span role="alert" aria-label={failure} className="absolute inset-0 flex items-center justify-center text-xs font-semibold text-red">!</span>
                                    : (
                                            <Button
                                                type="text"
                                                size="small"
                                                aria-label={`${text('imageRetry')}: ${failure}`}
                                                icon={<ReloadOutlined />}
                                                disabled={isLocked}
                                                onClick={() => onRetry(image.key)}
                                                className="absolute! inset-0 m-auto! text-white!"
                                            />
                                        )}
                            </Tooltip>
                        )}
                        <Button
                            type="text"
                            size="small"
                            shape="circle"
                            aria-label={closeLabel}
                            title={closeLabel}
                            icon={<CloseOutlined />}
                            disabled={isLocked}
                            onClick={() => onCancel(image.key)}
                            className="absolute! -top-1.5 -right-1.5 size-5! min-w-0! bg-black/70! text-[10px]! text-white!"
                        />
                    </li>
                );
            })}
        </ul>
    );
}

function ContextBanner({ title, body, closeLabel, isLocked, onClose }: { title: string; body: string; closeLabel: string; isLocked: boolean; onClose: () => void }) {
    return (
        <div className="flex items-center gap-2 border-0 border-t border-solid border-(--cnl-chat-border) bg-(--cnl-chat-quote-bg) px-3 py-1.5">
            <div className="min-w-0 flex-1 border-0 border-l-2 border-solid border-(--cnl-chat-accent) pl-2 text-xs">
                <div className="font-semibold text-(--cnl-chat-accent)">{title}</div>
                <div className="truncate text-(--cnl-chat-muted)">{body}</div>
            </div>
            <Button type="text" size="small" aria-label={closeLabel} icon={<CloseOutlined />} disabled={isLocked} onClick={onClose} className={ICON_BUTTON} />
        </div>
    );
}

function contextBannerCopy(replyTo: ChatMessage | null, editing: ChatMessage | null, chatText: ChatText) {
    if (editing) {
        return { title: chatText.text('editingMessage'), body: editing.text };
    }
    if (replyTo) {
        return { title: chatText.text('replyingTo', { name: replyTo.senderName }), body: getMessagePreview(replyTo, chatText) };
    }

    return null;
}

export function ChatComposer({
    ref,
    conversation,
    replyTo,
    editing,
    draftText,
    onDraftText,
    isSending = false,
    sendFailure,
    isDisabled = false,
    autoFocus = false,
    onSendText,
    onSaveEdit,
    onCancelContext,
    onFiles,
    onVoice,
    onShareLocation,
    onVoiceError,
    onTyping,
    images = [],
    onCancelImage = () => undefined,
    onRetryImage = () => undefined,
}: ChatComposerProps) {
    const chatText = useChatText();
    const { text } = chatText;
    const { capabilities, appearance, notify } = useChat();
    const isClassic = appearance === 'classic';
    const canAttach = capabilities.files || capabilities.images;
    const attachItems = [
        ...(canAttach ? [{ key: 'file', icon: <PaperClipOutlined />, label: text(capabilities.files ? 'attachFile' : 'attachPhoto') }] : []),
        ...(capabilities.location ? [{ key: 'location', icon: <EnvironmentOutlined />, label: text('locationSend') }] : []),
    ];
    const [onlyAttachItem] = attachItems.length === 1 ? attachItems : [];
    const fileAccept = capabilities.files ? undefined : (capabilities.imageMimeTypes?.join(',') ?? 'image/*');
    const [editText, setEditText] = useState('');
    const value = editing ? editText : draftText;
    /** Only the message on its way is locked: an edit is a request of its own. */
    const isLocked = isSending && !editing;
    const inputRef = useRef<TextAreaRef>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const isTypingRef = useRef(false);
    const onTypingRef = useRef(onTyping);
    const recorder = useVoiceRecorder();
    const banner = contextBannerCopy(replyTo, editing, chatText);

    const handleAttach = (key: string) => {
        if (key === 'location') {
            onShareLocation();
        }
        else {
            fileInputRef.current?.click();
        }
    };
    // An edit is text only; a new message also needs every photo uploaded.
    const canSubmit = !isDisabled && !isLocked && (editing ? value.trim().length > 0 : canSendMessage(value, images));

    useEffect(() => {
        onTypingRef.current = onTyping;
    }, [onTyping]);

    useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus() }), []);

    // Starting an edit loads that message's text. Leaving edit mode brings the draft back.
    const editingId = editing?.id;
    const editingText = editing?.text;

    useEffect(() => {
        if (editingId) {
            setEditText(editingText ?? ''); // eslint-disable-line react-hooks/set-state-in-effect
            inputRef.current?.focus();
        }

        return () => {
            if (editingId) {
                setEditText('');
            }
        };
    }, [editingId, editingText]);

    const stopTyping = () => {
        if (typingTimer.current) {
            clearTimeout(typingTimer.current);
            typingTimer.current = null;
        }
        if (isTypingRef.current) {
            isTypingRef.current = false;
            onTypingRef.current(false);
        }
    };

    useEffect(() => () => {
        if (typingTimer.current) {
            clearTimeout(typingTimer.current);
        }
        if (isTypingRef.current) {
            onTypingRef.current(false);
        }
    }, []);

    const handleChange = (next: string) => {
        if (editing) {
            setEditText(next);

            return;
        }
        if (isLocked) {
            return;
        }
        onDraftText(next);
        if (!next.trim()) {
            stopTyping();

            return;
        }
        if (!isTypingRef.current) {
            isTypingRef.current = true;
            onTypingRef.current(true);
        }
        if (typingTimer.current) {
            clearTimeout(typingTimer.current);
        }
        typingTimer.current = setTimeout(stopTyping, TYPING_IDLE_MS);
    };

    /** Where the caret goes once the box shows the inserted text. */
    const nextCaret = useRef<number | null>(null);
    const templates = useChatTemplates({
        conversation,
        value,
        isLocked,
        onInsert: (next, caret) => {
            nextCaret.current = caret;
            handleChange(next);
        },
        onTooLong: () => notify.error(text('templateTooLong', { limit: CHAT_MAX_TEXT_LENGTH })),
    });

    useLayoutEffect(() => {
        const caret = nextCaret.current;

        if (caret !== null) {
            nextCaret.current = null;
            inputRef.current?.focus();
            inputRef.current?.resizableTextArea?.textArea.setSelectionRange(caret, caret);
        }
    }, [value]);

    const submit = () => {
        const trimmed = value.trim();

        if (!canSubmit) {
            return;
        }

        stopTyping();
        if (editing) {
            onSaveEdit(trimmed);
        }
        else {
            onSendText(trimmed);
        }
        inputRef.current?.focus();
    };

    const handleStartRecording = async () => {
        const error = await recorder.start();

        if (error) {
            onVoiceError(error);
        }
    };

    const handleSendRecording = async () => {
        const recording = await recorder.stop();

        if (recording) {
            onVoice(recording);
        }
    };

    useEffect(() => {
        if (recorder.isAtLimit) {
            void recorder.stop().then(recording => recording && onVoice(recording));
        }
    }, [recorder, recorder.isAtLimit, onVoice]);

    if (recorder.isRecording) {
        return (
            <div className="flex shrink-0 items-center gap-2 border-0 border-t border-solid border-(--cnl-chat-border) bg-(--cnl-chat-composer-bg) p-2.5">
                <Tooltip title={text('voiceCancel')}>
                    <Button type="text" aria-label={text('voiceCancel')} icon={<DeleteOutlined />} onClick={recorder.cancel} className={ICON_BUTTON} />
                </Tooltip>
                <div className="flex flex-1 items-center gap-2 text-sm text-(--cnl-chat-text)" role="status">
                    <span className="size-2.5 animate-pulse rounded-full bg-red" />
                    <span className="tabular-nums">{formatDuration(recorder.elapsedSec)}</span>
                </div>
                <Tooltip title={text('voiceSend')}>
                    <Button type="primary" shape="circle" aria-label={text('voiceSend')} icon={<SendOutlined />} onClick={handleSendRecording} className="bg-(--cnl-chat-accent)! shrink-0" />
                </Tooltip>
            </div>
        );
    }

    const emojiButton = (
        <ChatEmojiPicker
            label={text('emojiPicker')}
            onSelect={(emoji) => {
                handleChange(`${value}${emoji}`);
                inputRef.current?.focus();
            }}
        >
            <Button type="text" aria-label={text('emojiPicker')} icon={<SmileOutlined />} disabled={isLocked} className={ICON_BUTTON} />
        </ChatEmojiPicker>
    );
    const attachButtons = (
        <>
            {!editing && attachItems.length > 1 && (
                <Dropdown trigger={['click']} placement="topLeft" disabled={isLocked} menu={{ items: attachItems, onClick: ({ key }) => handleAttach(key) }}>
                    <Button type="text" aria-label={text('attachMenu')} icon={<PaperClipOutlined />} disabled={isLocked} className={ICON_BUTTON} />
                </Dropdown>
            )}
            {!editing && onlyAttachItem && (
                <Tooltip title={onlyAttachItem.label}>
                    <Button type="text" aria-label={onlyAttachItem.label} icon={onlyAttachItem.icon} disabled={isLocked} onClick={() => handleAttach(onlyAttachItem.key)} className={ICON_BUTTON} />
                </Tooltip>
            )}
        </>
    );
    const fileInput = (
        <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            {...(fileAccept ? { accept: fileAccept } : {})}
            data-testid="chat-file-input"
            onChange={(event) => {
                onFiles(Array.from(event.target.files ?? []));
                event.target.value = '';
            }}
        />
    );
    const textArea = (
        <Input.TextArea
            ref={inputRef}
            aria-label={text('messageInput')}
            placeholder={text(isClassic ? 'messageInputClassic' : 'messageInput')}
            value={value}
            maxLength={CHAT_MAX_TEXT_LENGTH}
            // Not `disabled`, which would take the focus away.
            readOnly={isLocked}
            autoSize={{ minRows: 1, maxRows: 5 }}
            autoFocus={autoFocus}
            {...(templates.isOpen
                ? { 'aria-autocomplete': 'list', 'aria-controls': templates.listId, 'aria-activedescendant': templateOptionId(templates.listId, templates.activeIndex) }
                : {})}
            onChange={(event) => {
                templates.handleCaret(event.target);
                handleChange(event.target.value);
            }}
            onSelect={event => templates.handleCaret(event.currentTarget)}
            // Coming back from another window: no other event says where the caret is.
            onFocus={event => templates.handleCaret(event.currentTarget)}
            onBlur={templates.handleBlur}
            onKeyDown={(event) => {
                if (templates.handleKeyDown(event)) {
                    return;
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    // A key held down repeats: the press that picked a template must not send it too.
                    if (!event.repeat) {
                        submit();
                    }
                }
                else if (event.key === 'Escape' && banner) {
                    event.stopPropagation();
                    onCancelContext();
                }
            }}
            onPaste={(event) => {
                const files = Array.from(event.clipboardData.files);

                if (files.length > 0) {
                    event.preventDefault();
                    onFiles(files);
                }
            }}
            className={isClassic
                ? 'min-w-0 flex-1 border-none! bg-transparent! px-1! py-1.5! text-base! text-(--cnl-chat-input-text)! shadow-none! placeholder:text-(--cnl-chat-muted)! sm:text-sm!'
                : 'min-w-0 flex-1 rounded-2xl! border-transparent! bg-(--cnl-chat-input-bg)! px-3! py-1.5! text-base! text-(--cnl-chat-input-text)! placeholder:text-(--cnl-chat-muted)! sm:text-sm!'}
        />
    );
    const sendOrRecord = value.trim() || editing || images.length > 0 || !capabilities.voice
        ? (
                <Tooltip title={text(editing ? 'save' : isLocked ? 'sendingTick' : 'send')}>
                    <Button
                        type={isClassic ? 'text' : 'primary'}
                        shape="circle"
                        aria-label={text(editing ? 'save' : 'send')}
                        icon={<SendOutlined />}
                        disabled={!canSubmit}
                        loading={isLocked}
                        onClick={submit}
                        className={isClassic ? `${ICON_BUTTON} disabled:opacity-50` : 'ml-1 shrink-0 bg-(--cnl-chat-accent)! disabled:opacity-50'}
                    />
                </Tooltip>
            )
        : (
                <Tooltip title={text('voiceRecord')}>
                    <Button type="text" aria-label={text('voiceRecord')} icon={<AudioOutlined />} onClick={handleStartRecording} className={ICON_BUTTON} />
                </Tooltip>
            );

    const aboveBox = (
        <>
            {templates.isOpen && (
                <ChatTemplateList
                    id={templates.listId}
                    items={templates.items}
                    activeIndex={templates.activeIndex}
                    languages={templates.languages}
                    language={templates.language}
                    customerLanguage={templates.customerLanguage}
                    isLanguageKnown={templates.isLanguageKnown}
                    pickedId={templates.pickedId}
                    onPick={templates.pick}
                    onActive={templates.setActive}
                    onLanguage={templates.chooseLanguage}
                />
            )}
            {banner && <ContextBanner {...banner} closeLabel={text('cancel')} isLocked={isLocked} onClose={onCancelContext} />}
            {!editing && images.length > 0 && <ImageTray images={images} isLocked={isLocked} onCancel={onCancelImage} onRetry={onRetryImage} />}
            {!editing && sendFailure && (
                <div role="alert" className="px-3 pt-2 text-xs text-red">{`${text('notSent')}: ${text(FAILURE_COPY[sendFailure])}`}</div>
            )}
        </>
    );

    if (isClassic) {
        return (
            <div className="relative shrink-0">
                {aboveBox}
                <div className="flex items-end gap-2 bg-(--cnl-chat-composer-bg) px-4 py-3">
                    <div className="flex min-w-0 flex-1 items-end rounded-lg bg-(--cnl-chat-input-bg) py-1 pr-1 pl-3">
                        {textArea}
                        {attachButtons}
                        {emojiButton}
                    </div>
                    {fileInput}
                    <div className="pb-1">{sendOrRecord}</div>
                </div>
            </div>
        );
    }

    return (
        <div className="relative shrink-0">
            {aboveBox}
            <div className="flex items-end gap-1 border-0 border-t border-solid border-(--cnl-chat-border) p-2.5">
                {emojiButton}
                {attachButtons}
                {fileInput}
                {textArea}
                {sendOrRecord}
            </div>
        </div>
    );
}
