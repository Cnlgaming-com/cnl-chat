'use client';

import { CaretRightOutlined, EnvironmentOutlined, FileOutlined, PauseOutlined, PictureOutlined } from '@ant-design/icons';
import { Image, Progress } from 'antd';
import { useEffect, useRef, useState } from 'react';

import type { ChatAttachment, ChatMessage } from './chat.type.ts';

import { useChat } from './chat-provider.tsx';
import { useChatText } from './chat-text.ts';
import { formatDuration, formatFileSize, isSafeAttachmentUrl, splitByQuery, tokenizeText } from './chat.util.ts';

const ICON_BUTTON = 'flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full border-none bg-black/25 text-white hover:bg-black/40';

function Highlighted({ text, query }: { text: string; query?: string | undefined }) {
    if (!query) {
        return <>{text}</>;
    }

    return (
        <>
            {splitByQuery(text, query).map((part, index) => (
                index % 2 === 1
                    // eslint-disable-next-line react/no-array-index-key
                    ? <mark key={index} className="rounded-sm bg-yellow px-0.5 text-black">{part}</mark>
                    // eslint-disable-next-line react/no-array-index-key
                    : <span key={index}>{part}</span>
            ))}
        </>
    );
}

export function ChatMessageText({ text, query }: { text: string; query?: string | undefined }) {
    return (
        <span className="leading-relaxed whitespace-pre-wrap wrap-anywhere">
            {tokenizeText(text).map((token, index) => (
                token.type === 'link'
                    ? (
                            <a
                                // eslint-disable-next-line react/no-array-index-key
                                key={index}
                                href={token.href}
                                target="_blank"
                                rel="noopener noreferrer nofollow"
                                className="text-inherit! underline"
                            >
                                <Highlighted text={token.value} query={query} />
                            </a>
                        )
                    // eslint-disable-next-line react/no-array-index-key
                    : <Highlighted key={index} text={token.value} query={query} />
            ))}
        </span>
    );
}

function UploadProgress({ percent }: { percent: number }) {
    return <Progress percent={percent} size="small" showInfo={false} strokeColor="#7cf3e0" className="m-0! mt-1! block" />;
}

/**
 * A protected attachment needs the login cookie, which a cross-origin `<img src>` doesn't send.
 * It is fetched through the transport and shown from a local object URL instead.
 */
function useAttachmentSrc(attachment: ChatAttachment): { src?: string; isFailed: boolean } {
    const { transport } = useChat();
    const needsFetch = !!attachment.isProtected && !!attachment.url && !!transport.loadAttachment;
    const [loaded, setLoaded] = useState<{ url: string; src?: string; isFailed: boolean } | null>(null);

    useEffect(() => {
        if (!needsFetch) {
            return;
        }

        let cancelled = false;
        let objectUrl: string | undefined;

        transport.loadAttachment!(attachment.url)
            .then((blob) => {
                if (!cancelled) {
                    objectUrl = URL.createObjectURL(blob);
                    setLoaded({ url: attachment.url, src: objectUrl, isFailed: false });
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setLoaded({ url: attachment.url, isFailed: true });
                }
            });

        return () => {
            cancelled = true;
            if (objectUrl) {
                URL.revokeObjectURL(objectUrl);
            }
        };
    }, [needsFetch, transport, attachment.url]);

    if (!needsFetch) {
        return { src: attachment.url, isFailed: false };
    }

    return loaded?.url === attachment.url ? { ...(loaded.src ? { src: loaded.src } : {}), isFailed: loaded.isFailed } : { isFailed: false };
}

function ChatImage({ attachment }: { attachment: ChatAttachment }) {
    const { text } = useChatText();
    const { src, isFailed } = useAttachmentSrc(attachment);
    const isAllowed = isSafeAttachmentUrl(attachment.url) || attachment.url.startsWith('data:image/');
    const aspectRatio = attachment.width && attachment.height ? `${attachment.width} / ${attachment.height}` : '4 / 3';

    if (!isAllowed || isFailed) {
        return (
            <span className="flex items-center gap-2 rounded-lg bg-black/25 px-3 py-2 text-xs opacity-80">
                <PictureOutlined />
                {text('imageUnavailable')}
            </span>
        );
    }

    if (!src) {
        return <span aria-busy className="block w-56 max-w-full animate-pulse rounded-lg bg-black/25" style={{ aspectRatio }} />;
    }

    return (
        <Image
            src={src}
            alt={attachment.name}
            className="block max-h-64 max-w-full rounded-lg object-contain"
            classNames={{ root: 'block! max-w-full' }}
        />
    );
}

function ChatImages({ images }: { images: ChatAttachment[] }) {
    if (images.length === 1) {
        return <ChatImage attachment={images[0]!} />;
    }

    return (
        <Image.PreviewGroup>
            <div className="grid grid-cols-2 gap-1">
                {images.map(image => <ChatImage key={image.id ?? image.url} attachment={image} />)}
            </div>
        </Image.PreviewGroup>
    );
}

function ChatFile({ attachment }: { attachment: ChatAttachment }) {
    const { text } = useChatText();
    const isUnavailable = attachment.available === false || !isSafeAttachmentUrl(attachment.url);
    const sizeLabel = attachment.size > 0 ? formatFileSize(attachment.size) : '';
    const subtitle = attachment.available === false
        ? (sizeLabel ? `${sizeLabel} · ${text('fileUnavailable')}` : text('fileUnavailable'))
        : formatFileSize(attachment.size);
    const content = (
        <>
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-black/25 text-lg"><FileOutlined /></span>
            <span className="min-w-0">
                <span className="block truncate font-medium">{attachment.name}</span>
                <span className="block text-xs opacity-75">{subtitle}</span>
            </span>
        </>
    );

    if (isUnavailable) {
        return <span className={`flex items-center gap-2 ${attachment.available === false ? 'opacity-80' : ''}`}>{content}</span>;
    }

    return (
        <a
            href={attachment.url}
            download={attachment.name}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={text('downloadFile', { name: attachment.name })}
            className="flex items-center gap-2 text-inherit! hover:opacity-85"
        >
            {content}
        </a>
    );
}

function ChatVoice({ attachment }: { attachment: ChatAttachment }) {
    const { text } = useChatText();
    const audioRef = useRef<HTMLAudioElement>(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const duration = attachment.durationSec ?? 0;

    if (!isSafeAttachmentUrl(attachment.url)) {
        return null;
    }

    return (
        <div className="flex min-w-44 items-center gap-2">
            <button
                type="button"
                aria-label={text(isPlaying ? 'voicePause' : 'voicePlay')}
                className={ICON_BUTTON}
                onClick={() => {
                    if (isPlaying) {
                        audioRef.current?.pause();
                    }
                    else {
                        void audioRef.current?.play();
                    }
                }}
            >
                {isPlaying ? <PauseOutlined /> : <CaretRightOutlined />}
            </button>
            <div className="min-w-0 flex-1">
                <div className="h-1 overflow-hidden rounded-full bg-black/30">
                    <div
                        className="h-full bg-(--cnl-chat-accent)"
                        style={{ width: duration > 0 ? `${Math.min(100, (position / duration) * 100)}%` : 0 }}
                    />
                </div>
                <div className="mt-1 text-xs tabular-nums opacity-75">{formatDuration(isPlaying ? position : duration)}</div>
            </div>
            <audio
                ref={audioRef}
                src={attachment.url}
                preload="none"
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onEnded={() => {
                    setIsPlaying(false);
                    setPosition(0);
                }}
                onTimeUpdate={event => setPosition(event.currentTarget.currentTime)}
            />
        </div>
    );
}

function ChatLocationCard({ latitude, longitude }: { latitude: number; longitude: number }) {
    const { text } = useChatText();
    const href = `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`;

    return (
        <div className="flex items-center gap-2">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-black/25 text-lg"><EnvironmentOutlined /></span>
            <span className="min-w-0">
                <span className="block font-medium">{text('locationTitle')}</span>
                <a href={href} target="_blank" rel="noopener noreferrer" className="text-xs text-inherit! underline">
                    {text('locationOpen')}
                </a>
            </span>
        </div>
    );
}

interface ChatMessageContentProps {
    message: ChatMessage;
    query?: string | undefined;
}

export function ChatMessageContent({ message, query }: ChatMessageContentProps) {
    const { attachment, location, uploadProgress, delivery } = message;
    const isUploading = delivery === 'sending' && uploadProgress !== undefined && uploadProgress < 100;
    const allAttachments = message.attachments?.length ? message.attachments : attachment ? [attachment] : [];
    const images = message.kind === 'image' ? allAttachments.filter(item => item.kind !== 'file') : [];
    const files = (message.kind === 'file' || message.kind === 'image')
        ? allAttachments.filter(item => item.kind === 'file' || (message.kind === 'file' && !item.kind))
        : [];

    return (
        <>
            {images.length > 0 && <ChatImages images={images} />}
            {files.length > 0 && (
                <div className="flex flex-col gap-1.5">
                    {files.map(file => <ChatFile key={file.id ?? `${file.name}-${file.url}`} attachment={file} />)}
                </div>
            )}
            {message.kind === 'voice' && attachment && <ChatVoice attachment={attachment} />}
            {message.kind === 'location' && location && <ChatLocationCard {...location} />}
            {isUploading && <UploadProgress percent={uploadProgress} />}
            {message.text && (images.length > 0 || files.length > 0
                ? <div className="mt-3"><ChatMessageText text={message.text} query={query} /></div>
                : <ChatMessageText text={message.text} query={query} />)}
        </>
    );
}
