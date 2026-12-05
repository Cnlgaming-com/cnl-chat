'use client';

import type { GetRef } from 'antd';

import { AudioOutlined, CloseOutlined, DeleteOutlined, EnvironmentOutlined, PaperClipOutlined, SendOutlined, SmileOutlined } from '@ant-design/icons';
import { Button, Dropdown, Input, Tooltip } from 'antd';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';

import type { ChatText } from './chat-text.ts';
import type { ChatMessage } from './chat.type.ts';
import type { VoiceRecorderError, VoiceRecording } from './use-voice-recorder.ts';

import { ChatEmojiPicker } from './chat-emoji-picker.tsx';
import { useChat } from './chat-provider.tsx';
import { getMessagePreview, useChatText } from './chat-text.ts';
import { CHAT_MAX_TEXT_LENGTH, formatDuration } from './chat.util.ts';
import { useVoiceRecorder } from './use-voice-recorder.ts';

type TextAreaRef = GetRef<typeof Input.TextArea>;

const TYPING_IDLE_MS = 3000;
const ICON_BUTTON = 'text-(--cnl-chat-muted)! hover:text-(--cnl-chat-text)! shrink-0';

export interface ChatComposerHandle {
    focus: () => void;
}

interface ChatComposerProps {
    ref?: React.Ref<ChatComposerHandle>;
    replyTo: ChatMessage | null;
    editing: ChatMessage | null;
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
}

function ContextBanner({ title, body, closeLabel, onClose }: { title: string; body: string; closeLabel: string; onClose: () => void }) {
    return (
        <div className="flex items-center gap-2 border-0 border-t border-solid border-(--cnl-chat-border) bg-(--cnl-chat-quote-bg) px-3 py-1.5">
            <div className="min-w-0 flex-1 border-0 border-l-2 border-solid border-(--cnl-chat-accent) pl-2 text-xs">
                <div className="font-semibold text-(--cnl-chat-accent)">{title}</div>
                <div className="truncate text-(--cnl-chat-muted)">{body}</div>
            </div>
            <Button type="text" size="small" aria-label={closeLabel} icon={<CloseOutlined />} onClick={onClose} className={ICON_BUTTON} />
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
    replyTo,
    editing,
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
}: ChatComposerProps) {
    const chatText = useChatText();
    const { text } = chatText;
    const { capabilities, appearance } = useChat();
    const isClassic = appearance === 'classic';
    const canAttach = capabilities.files || capabilities.images;
    const attachItems = [
        ...(canAttach ? [{ key: 'file', icon: <PaperClipOutlined />, label: text(capabilities.files ? 'attachFile' : 'attachPhoto') }] : []),
        ...(capabilities.location ? [{ key: 'location', icon: <EnvironmentOutlined />, label: text('locationSend') }] : []),
    ];
    const [onlyAttachItem] = attachItems.length === 1 ? attachItems : [];
    const fileAccept = capabilities.files ? undefined : (capabilities.imageMimeTypes?.join(',') ?? 'image/*');
    const [value, setValue] = useState('');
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
    const canSubmit = value.trim().length > 0 && !isDisabled;

    useEffect(() => {
        onTypingRef.current = onTyping;
    }, [onTyping]);

    useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus() }), []);

    // Starting an edit loads that message's text. Leaving edit mode empties the box again.
    const editingId = editing?.id;
    const editingText = editing?.text;

    useEffect(() => {
        if (editingId) {
            setValue(editingText ?? ''); // eslint-disable-line react-hooks/set-state-in-effect
            inputRef.current?.focus();
        }

        return () => {
            if (editingId) {
                setValue('');
            }
        };
    }, [editingId, editingText]);

    useEffect(() => {
        if (replyTo) {
            inputRef.current?.focus();
        }
    }, [replyTo]);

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
        setValue(next);

        if (editing) {
            return;
        }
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

    const submit = () => {
        const trimmed = value.trim();

        if (!trimmed || isDisabled) {
            return;
        }

        stopTyping();
        if (editing) {
            onSaveEdit(trimmed);
        }
        else {
            onSendText(trimmed);
            setValue('');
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
            <Button type="text" aria-label={text('emojiPicker')} icon={<SmileOutlined />} className={ICON_BUTTON} />
        </ChatEmojiPicker>
    );
    const attachButtons = (
        <>
            {!editing && attachItems.length > 1 && (
                <Dropdown trigger={['click']} placement="topLeft" menu={{ items: attachItems, onClick: ({ key }) => handleAttach(key) }}>
                    <Button type="text" aria-label={text('attachMenu')} icon={<PaperClipOutlined />} className={ICON_BUTTON} />
                </Dropdown>
            )}
            {!editing && onlyAttachItem && (
                <Tooltip title={onlyAttachItem.label}>
                    <Button type="text" aria-label={onlyAttachItem.label} icon={onlyAttachItem.icon} onClick={() => handleAttach(onlyAttachItem.key)} className={ICON_BUTTON} />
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
            autoSize={{ minRows: 1, maxRows: 5 }}
            autoFocus={autoFocus}
            onChange={event => handleChange(event.target.value)}
            onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    submit();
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
    const sendOrRecord = value.trim() || editing || !capabilities.voice
        ? (
                <Tooltip title={text(editing ? 'save' : 'send')}>
                    <Button
                        type={isClassic ? 'text' : 'primary'}
                        shape="circle"
                        aria-label={text(editing ? 'save' : 'send')}
                        icon={<SendOutlined />}
                        disabled={!canSubmit}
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

    if (isClassic) {
        return (
            <div className="shrink-0">
                {banner && <ContextBanner {...banner} closeLabel={text('cancel')} onClose={onCancelContext} />}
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
        <div className="shrink-0">
            {banner && <ContextBanner {...banner} closeLabel={text('cancel')} onClose={onCancelContext} />}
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
