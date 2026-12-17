'use client';

import { useCallback, useEffect, useReducer, useRef } from 'react';

import type { ChatAttachment, ChatConversation, ChatLocation, ChatMessage, ChatMessageDraft, ChatReplyPreview } from './chat.type.ts';
import type { ChatAttachmentError } from './chat.util.ts';

import { useChat } from './chat-provider.tsx';
import { getFailureReason } from './chat-transport.error.ts';
import { createThreadState, threadReducer } from './chat.reducer.ts';
import { findFirstUnreadId, isInlineImage, isMyReaction, validateAttachment, withMyReaction } from './chat.util.ts';
import { useImageDrafts } from './use-image-drafts.ts';

const PAGE_SIZE = 30;
const MAX_JUMP_PAGES = 20;
const TYPING_EXPIRY_MS = 6000;

function createClientId(): string {
    return `local-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Paging back starts from a message the server knows, never from a local copy still being sent. */
function oldestServerMessage(messages: ChatMessage[]): ChatMessage | undefined {
    return messages.find(message => message.delivery === 'sent');
}

/** A message's images (or its one file or voice clip), in order. */
function attachmentsOf(message: Pick<ChatMessage, 'attachment' | 'attachments'>): ChatAttachment[] {
    return message.attachments?.length ? message.attachments : message.attachment ? [message.attachment] : [];
}

function toReplyPreview(message: ChatMessage): ChatReplyPreview {
    return { messageId: message.id, senderName: message.senderName, kind: message.kind, text: message.text };
}

export function useChatThread(conversation: ChatConversation) {
    const { transport, me, capabilities, onMessageSent, isStaff } = useChat();
    const conversationId = conversation.id;
    // Read when a send finishes, so a slow send reports to the latest callback and conversation.
    const sentRef = useRef({ onMessageSent, conversation });

    useEffect(() => {
        sentRef.current = { onMessageSent, conversation };
    }, [onMessageSent, conversation]);
    const meId = me?.id ?? '';
    const [state, dispatch] = useReducer(threadReducer, conversation, createThreadState);
    const stateRef = useRef(state);
    const myLastReadRef = useRef({ at: conversation.myLastReadAt, sequence: conversation.myLastReadSequence });
    /** Re-runnable sends, keyed by client id, so a failed message can be retried. */
    const jobs = useRef(new Map<string, () => Promise<void>>());
    const blobUrls = useRef(new Set<string>());
    const typingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const lastMarkedRead = useRef<string | undefined>(undefined);
    const [loadAttempt, retryLoad] = useReducer((attempt: number) => attempt + 1, 0);
    const imageDrafts = useImageDrafts(transport, conversationId, capabilities);
    const { takeImages } = imageDrafts;

    useEffect(() => {
        stateRef.current = state;
    }, [state]);

    useEffect(() => {
        let cancelled = false;

        dispatch({ type: 'load-start' });
        transport.listMessages(conversationId, { limit: PAGE_SIZE })
            .then(({ messages, hasMore }) => {
                if (cancelled) {
                    return;
                }

                const unreadAnchorId = findFirstUnreadId(messages, meId, myLastReadRef.current.at, myLastReadRef.current.sequence);

                dispatch({ type: 'load-success', messages, hasMore, ...(unreadAnchorId ? { unreadAnchorId } : {}) });
            })
            .catch((error: unknown) => {
                if (!cancelled) {
                    const reason = getFailureReason(error);

                    dispatch({ type: 'load-error', ...(reason ? { reason } : {}) });
                }
            });

        return () => {
            cancelled = true;
        };
    }, [transport, conversationId, meId, loadAttempt]);

    useEffect(() => {
        const timers = typingTimers.current;
        const unsubscribe = transport.subscribe((event) => {
            switch (event.type) {
                case 'message:new':
                case 'message:updated':
                    if (event.message.conversationId === conversationId) {
                        dispatch({ type: 'upsert', message: event.message });
                    }
                    break;
                case 'typing':
                    if (event.conversationId === conversationId && event.user.id !== meId) {
                        const timer = timers.get(event.user.id);

                        if (timer) {
                            clearTimeout(timer);
                        }
                        dispatch({ type: 'typing', user: event.user, isTyping: event.isTyping });
                        // A lost "stopped typing" event must not leave the indicator on forever.
                        if (event.isTyping) {
                            timers.set(event.user.id, setTimeout(() => {
                                dispatch({ type: 'typing', user: event.user, isTyping: false });
                            }, TYPING_EXPIRY_MS));
                        }
                    }
                    break;
                case 'read':
                    if (event.conversationId === conversationId && event.userId !== meId) {
                        dispatch({
                            type: 'read',
                            ...(event.readAt ? { readAt: event.readAt } : {}),
                            ...(event.sequence ? { sequence: event.sequence } : {}),
                        });
                    }
                    break;
                default:
                    break;
            }
        });

        return () => {
            unsubscribe();
            timers.forEach(clearTimeout);
            timers.clear();
        };
    }, [transport, conversationId, meId]);

    useEffect(() => {
        const urls = blobUrls.current;

        return () => {
            urls.forEach(url => URL.revokeObjectURL(url));
            urls.clear();
        };
    }, []);

    const enqueue = useCallback((optimistic: ChatMessage, run: () => Promise<ChatMessage>) => {
        const clientId = optimistic.clientId!;
        const job = async () => {
            dispatch({ type: 'resend', clientId });
            try {
                const saved = await run();
                const local = attachmentsOf(optimistic);
                // Without a server URL the local preview is the only way to show what was sent.
                const withPreview = (attachment: ChatAttachment, index: number): ChatAttachment => (attachment.url || !local[index]
                    ? attachment
                    : { ...attachment, url: local[index].url, isProtected: false });
                const message: ChatMessage = {
                    ...saved,
                    clientId,
                    ...(saved.attachment ? { attachment: withPreview(saved.attachment, 0) } : {}),
                    ...(saved.attachments ? { attachments: saved.attachments.map(withPreview) } : {}),
                };
                const kept = new Set(attachmentsOf(message).map(attachment => attachment.url));

                dispatch({ type: 'upsert', message });
                jobs.current.delete(clientId);
                local.forEach(({ url }) => {
                    if (!kept.has(url) && blobUrls.current.delete(url)) {
                        URL.revokeObjectURL(url);
                    }
                });
                sentRef.current.onMessageSent?.(sentRef.current.conversation, saved);
            }
            catch (error) {
                const failureReason = getFailureReason(error);

                dispatch({ type: 'patch', clientId, patch: { delivery: 'failed', ...(failureReason ? { failureReason } : {}) } });
            }
        };

        dispatch({ type: 'upsert', message: optimistic });
        jobs.current.set(clientId, job);
        void job();
    }, []);

    const buildOptimistic = useCallback((draft: Pick<ChatMessage, 'kind' | 'text'> & Partial<ChatMessage>, clientId: string): ChatMessage => ({
        id: clientId,
        clientId,
        conversationId,
        senderId: meId,
        senderName: me?.name ?? '',
        senderRole: isStaff ? 'staff' : 'customer',
        ...(me?.avatarUrl ? { senderAvatarUrl: me.avatarUrl } : {}),
        reactions: [],
        createdAt: new Date().toISOString(),
        delivery: 'sending',
        ...draft,
    }), [conversationId, meId, me, isStaff]);

    const baseDraft = useCallback((clientId: string, replyTo?: ChatMessage): Pick<ChatMessageDraft, 'clientId' | 'conversationId' | 'replyToId'> => ({
        clientId,
        conversationId,
        ...(replyTo ? { replyToId: replyTo.id } : {}),
    }), [conversationId]);

    const sendText = useCallback((text: string, replyTo?: ChatMessage) => {
        const clientId = createClientId();

        enqueue(
            buildOptimistic({ kind: 'text', text, ...(replyTo ? { replyTo: toReplyPreview(replyTo) } : {}) }, clientId),
            () => transport.sendMessage({ ...baseDraft(clientId, replyTo), kind: 'text', text }),
        );
    }, [baseDraft, buildOptimistic, enqueue, transport]);

    const sendLocation = useCallback((location: ChatLocation, replyTo?: ChatMessage) => {
        const clientId = createClientId();

        enqueue(
            buildOptimistic({ kind: 'location', text: '', location, ...(replyTo ? { replyTo: toReplyPreview(replyTo) } : {}) }, clientId),
            () => transport.sendMessage({ ...baseDraft(clientId, replyTo), kind: 'location', text: '', location }),
        );
    }, [baseDraft, buildOptimistic, enqueue, transport]);

    const sendAttachment = useCallback((file: File, kind: 'image' | 'file' | 'voice', replyTo?: ChatMessage, durationSec?: number) => {
        const clientId = createClientId();
        const localUrl = URL.createObjectURL(file);
        let uploaded: ChatMessageDraft['attachment'];

        blobUrls.current.add(localUrl);
        enqueue(
            buildOptimistic({
                kind,
                text: '',
                uploadProgress: 0,
                attachment: {
                    url: localUrl,
                    name: file.name,
                    size: file.size,
                    mimeType: file.type,
                    ...(durationSec === undefined ? {} : { durationSec }),
                },
                ...(replyTo ? { replyTo: toReplyPreview(replyTo) } : {}),
            }, clientId),
            async () => {
                // On retry, a finished upload isn't repeated. Only the failed send is.
                if (!uploaded) {
                    const result = await transport.uploadAttachment(conversationId, file, (percent) => {
                        dispatch({ type: 'patch', clientId, patch: { uploadProgress: percent } });
                    });

                    uploaded = durationSec === undefined ? result : { ...result, durationSec };
                }

                try {
                    return await transport.sendMessage({ ...baseDraft(clientId, replyTo), kind, text: '', attachment: uploaded });
                }
                catch (error) {
                    // An expired upload can't be sent. Retry uploads the same file again.
                    if (getFailureReason(error) === 'attachmentExpired') {
                        uploaded = undefined;
                    }
                    throw error;
                }
            },
        );
    }, [baseDraft, buildOptimistic, conversationId, enqueue, transport]);

    /**
     * Sends the composer's message: its text and every photo in the tray, as one message. Returns
     * `false`, sending nothing, while a photo isn't uploaded yet or there is nothing to send.
     */
    const sendMessage = useCallback((text: string, replyTo?: ChatMessage): boolean => {
        const images = takeImages();

        if (!images || (images.length === 0 && !text.trim())) {
            return false;
        }
        if (images.length === 0) {
            sendText(text, replyTo);

            return true;
        }

        const clientId = createClientId();
        let uploaded: ChatAttachment[] | undefined = images.map(image => image.attachment);

        images.forEach(image => blobUrls.current.add(image.previewUrl));
        enqueue(
            buildOptimistic({
                kind: 'image',
                text,
                attachments: images.map(image => ({ ...image.attachment, url: image.previewUrl, isProtected: false })),
                ...(replyTo ? { replyTo: toReplyPreview(replyTo) } : {}),
            }, clientId),
            async () => {
                // An expired upload can't be sent: the retry uploads the same photos again.
                uploaded ??= await Promise.all(images.map(image => transport.uploadAttachment(conversationId, image.file, () => undefined)));

                try {
                    return await transport.sendMessage({
                        ...baseDraft(clientId, replyTo),
                        kind: 'image',
                        text,
                        attachments: uploaded,
                        // One photo is also `attachment`, as before 0.5.0, for transports that read only that.
                        ...(uploaded.length === 1 ? { attachment: uploaded[0]! } : {}),
                    });
                }
                catch (error) {
                    if (getFailureReason(error) === 'attachmentExpired') {
                        uploaded = undefined;
                    }
                    throw error;
                }
            },
        );

        return true;
    }, [baseDraft, buildOptimistic, conversationId, enqueue, sendText, takeImages, transport]);

    /** Returns why the file was refused, or `undefined` once it's on its way. */
    const sendFile = useCallback((file: File, replyTo?: ChatMessage): ChatAttachmentError | undefined => {
        const error = validateAttachment(file, capabilities);

        if (!error) {
            sendAttachment(file, isInlineImage(file.type) ? 'image' : 'file', replyTo);
        }

        return error;
    }, [capabilities, sendAttachment]);

    const sendVoice = useCallback((blob: Blob, durationSec: number, replyTo?: ChatMessage) => {
        const file = new File([blob], `voice-${Date.now()}.webm`, { type: blob.type || 'audio/webm' });

        sendAttachment(file, 'voice', replyTo, durationSec);
    }, [sendAttachment]);

    const retrySend = useCallback((clientId: string) => {
        void jobs.current.get(clientId)?.();
    }, []);

    const discardFailed = useCallback((clientId: string) => {
        const message = stateRef.current.messages.find(item => item.clientId === clientId);

        jobs.current.delete(clientId);
        dispatch({ type: 'remove', clientId });
        for (const attachment of message ? attachmentsOf(message) : []) {
            if (blobUrls.current.delete(attachment.url)) {
                URL.revokeObjectURL(attachment.url);
            }
            // Uploaded photos that won't be sent free their upload slot. A sent one is refused, harmlessly.
            if (attachment.id) {
                transport.discardAttachment?.(conversationId, attachment.id).catch(() => undefined);
            }
        }
    }, [transport, conversationId]);

    const loadOlder = useCallback(async () => {
        const { messages, hasMore, isLoadingOlder } = stateRef.current;
        const oldest = oldestServerMessage(messages);

        if (!hasMore || isLoadingOlder || !oldest) {
            return;
        }

        // The ref only catches up after a render, and scrolling can call this again before that.
        stateRef.current = { ...stateRef.current, isLoadingOlder: true };
        dispatch({ type: 'older-start' });
        try {
            const page = await transport.listMessages(conversationId, { beforeId: oldest.id, limit: PAGE_SIZE });

            dispatch({ type: 'older-success', messages: page.messages, hasMore: page.hasMore });
        }
        catch {
            dispatch({ type: 'older-error' });
        }
    }, [transport, conversationId]);

    /** Pages back until the message is loaded, so a search hit or quote can scroll to it. */
    const ensureLoaded = useCallback(async (messageId: string): Promise<boolean> => {
        let { messages, hasMore } = stateRef.current;

        for (let page = 0; page < MAX_JUMP_PAGES; page += 1) {
            if (messages.some(message => message.id === messageId)) {
                return true;
            }

            const oldest = oldestServerMessage(messages);

            if (!hasMore || !oldest) {
                return false;
            }

            const result = await transport.listMessages(conversationId, { beforeId: oldest.id, limit: PAGE_SIZE });

            dispatch({ type: 'older-success', messages: result.messages, hasMore: result.hasMore });
            messages = result.messages;
            hasMore = result.hasMore;
        }

        return false;
    }, [transport, conversationId]);

    const editMessage = useCallback(async (messageId: string, text: string) => {
        dispatch({ type: 'upsert', message: await transport.editMessage(conversationId, messageId, text) });
    }, [transport, conversationId]);

    const deleteMessage = useCallback(async (messageId: string) => {
        dispatch({ type: 'upsert', message: await transport.deleteMessage(conversationId, messageId) });
    }, [transport, conversationId]);

    /** Shown at once and rolled back if the server refuses; the server's answer then wins. */
    const toggleReaction = useCallback(async (messageId: string, emoji: string) => {
        const before = stateRef.current.messages.find(message => message.id === messageId);

        if (before && me) {
            const reacted = before.reactions.some(reaction => reaction.emoji === emoji && isMyReaction(reaction, me.id));

            dispatch({ type: 'upsert', message: withMyReaction(before, emoji, me.id, me.name, !reacted) });
        }
        try {
            dispatch({ type: 'upsert', message: await transport.toggleReaction(conversationId, messageId, emoji) });
        }
        catch (error) {
            if (before) {
                dispatch({ type: 'upsert', message: before });
            }
            throw error;
        }
    }, [transport, conversationId, me]);

    const markRead = useCallback(() => {
        const last = stateRef.current.messages.at(-1);

        if (!last || last.delivery !== 'sent' || lastMarkedRead.current === last.id) {
            return;
        }

        lastMarkedRead.current = last.id;
        transport.markRead(conversationId, last).catch(() => {
            // Unmark, so the next visible moment tries again.
            lastMarkedRead.current = undefined;
        });
    }, [transport, conversationId]);

    const setTyping = useCallback((isTyping: boolean) => {
        transport.setTyping(conversationId, isTyping);
    }, [transport, conversationId]);

    return {
        ...state,
        retryLoad,
        sendText,
        sendMessage,
        sendFile,
        images: imageDrafts.images,
        addImages: imageDrafts.addImages,
        cancelImage: imageDrafts.cancelImage,
        retryImage: imageDrafts.retryImage,
        sendVoice,
        sendLocation,
        retrySend,
        discardFailed,
        loadOlder,
        ensureLoaded,
        editMessage,
        deleteMessage,
        toggleReaction,
        markRead,
        setTyping,
    };
}

export type ChatThread = ReturnType<typeof useChatThread>;
