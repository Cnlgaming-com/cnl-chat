'use client';

import { useCallback, useEffect, useReducer, useRef } from 'react';

import type { ChatConversation, ChatLocation, ChatMessage, ChatMessageDraft, ChatReplyPreview } from './chat.type.ts';
import type { ChatAttachmentError } from './chat.util.ts';

import { useChatDraft, useChatDraftStore } from './chat-drafts.ts';
import { useChat } from './chat-provider.tsx';
import { ChatCancelledError, getFailureReason } from './chat-transport.error.ts';
import { createThreadState, threadReducer } from './chat.reducer.ts';
import { attachmentsOf, createClientId, findFirstUnreadId, isInlineImage, isMyReaction, validateAttachment, withLocalPreviews, withMyReaction } from './chat.util.ts';
import { useImageDrafts } from './use-image-drafts.ts';

const PAGE_SIZE = 30;
const MAX_JUMP_PAGES = 20;
const TYPING_EXPIRY_MS = 6000;

/** Paging back starts from a message the server knows, never from a local copy still being sent. */
function oldestServerMessage(messages: ChatMessage[]): ChatMessage | undefined {
    return messages.find(message => message.delivery === 'sent');
}

/** A send of this window that hasn't been confirmed. */
interface SendJob {
    /** Sends it, and again on Retry. */
    run: () => Promise<void>;
    /** Shown until it is saved. */
    local: ChatMessage;
    signal: AbortSignal | undefined;
    /** The saved message was read from the server, so the send's own answer can't make it fail or count twice. */
    isSaved: boolean;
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
    /** Unconfirmed sends, keyed by client id, so a failed message can be retried. */
    const jobs = useRef(new Map<string, SendJob>());
    const blobUrls = useRef(new Set<string>());
    const typingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const lastMarkedRead = useRef<string | undefined>(undefined);
    const [loadAttempt, retryLoad] = useReducer((attempt: number) => attempt + 1, 0);
    /** One opening of one chat, while it lasts. */
    const opening = useRef<object | null>(null);
    const drafts = useChatDraftStore();
    /** Aborted once the user signs out or switches account. What they started here then sends and shows nothing. */
    const account = useRef<AbortSignal | undefined>(undefined);
    const draft = useChatDraft(drafts, conversationId);
    const imageDrafts = useImageDrafts(drafts, conversationId, capabilities);

    useEffect(() => {
        stateRef.current = state;
    }, [state]);

    useEffect(() => {
        account.current = drafts.signal;
    }, [drafts]);

    useEffect(() => {
        opening.current = {};

        return () => {
            opening.current = null;
        };
    }, [transport, conversationId, meId]);

    /** `saved` as it is shown in place of its local copy, whose previews it keeps where it has no URL itself. */
    const withLocalCopy = useCallback((saved: ChatMessage, local: ChatMessage): ChatMessage => ({
        ...withLocalPreviews(saved, attachmentsOf(local).map(attachment => attachment.url)),
        clientId: local.clientId!,
    }), []);

    /** The send is confirmed by `shown`: it can't run again, and the previews no longer shown are given up. */
    const finishJob = useCallback((local: ChatMessage, shown: ChatMessage) => {
        const kept = new Set(attachmentsOf(shown).map(attachment => attachment.url));

        jobs.current.delete(local.clientId!);
        attachmentsOf(local).forEach(({ url }) => {
            if (!kept.has(url) && blobUrls.current.delete(url)) {
                URL.revokeObjectURL(url);
            }
        });
    }, []);

    /**
     * Shows messages read from the server. One that was sent from here takes the place of its local copy,
     * also when the answer to its send is late or lost. Then it counts as sent now, once.
     */
    const showSaved = useCallback((messages: ChatMessage[], show: (messages: ChatMessage[]) => void) => {
        const found: Array<{ local: ChatMessage; saved: ChatMessage; shown: ChatMessage }> = [];

        show(messages.map((saved) => {
            const job = saved.delivery === 'sent' && saved.clientId ? jobs.current.get(saved.clientId) : undefined;

            if (!job || job.signal?.aborted) {
                return saved;
            }

            const shown = withLocalCopy(saved, job.local);

            job.isSaved = true;
            found.push({ local: job.local, saved, shown });

            return shown;
        }));
        for (const { local, saved, shown } of found) {
            finishJob(local, shown);
            try {
                sentRef.current.onMessageSent?.(sentRef.current.conversation, saved);
            }
            catch {
                // The host app's own error: the message is saved.
            }
        }
    }, [finishJob, withLocalCopy]);

    useEffect(() => {
        let cancelled = false;

        dispatch({ type: 'load-start' });
        transport.listMessages(conversationId, { limit: PAGE_SIZE })
            .then(({ messages, hasMore }) => {
                if (cancelled) {
                    return;
                }

                const unreadAnchorId = findFirstUnreadId(messages, meId, myLastReadRef.current.at, myLastReadRef.current.sequence);

                showSaved(messages, shown => dispatch({ type: 'load-success', messages: shown, hasMore, ...(unreadAnchorId ? { unreadAnchorId } : {}) }));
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
    }, [transport, conversationId, meId, loadAttempt, showSaved]);

    useEffect(() => {
        const timers = typingTimers.current;
        const unsubscribe = transport.subscribe((event) => {
            switch (event.type) {
                case 'message:new':
                case 'message:updated':
                    if (event.message.conversationId === conversationId) {
                        showSaved([event.message], shown => shown.forEach(message => dispatch({ type: 'upsert', message })));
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
    }, [transport, conversationId, meId, showSaved]);

    useEffect(() => {
        const urls = blobUrls.current;

        return () => {
            urls.forEach(url => URL.revokeObjectURL(url));
            urls.clear();
        };
    }, []);

    // A message with photos shows once it is saved, also when it was sent before this chat was opened again.
    useEffect(() => drafts.onSent(conversationId, (message, previews) => {
        previews.forEach(url => blobUrls.current.add(url));
        dispatch({ type: 'upsert', message });
    }), [drafts, conversationId]);

    // Its answer may get lost while the message itself arrives here: then it is sent, not failed.
    useEffect(() => drafts.settleSent(conversationId, state.messages), [drafts, conversationId, draft, state.messages]);

    const enqueue = useCallback((optimistic: ChatMessage, run: (signal?: AbortSignal) => Promise<ChatMessage>) => {
        const clientId = optimistic.clientId!;
        const signal = account.current;

        // A location can be found after its user has signed out.
        if (signal?.aborted) {
            return;
        }

        const send = async () => {
            dispatch({ type: 'resend', clientId });
            try {
                const saved = await run(signal);

                if (signal?.aborted) {
                    return;
                }
                if (job.isSaved) {
                    dispatch({ type: 'complete', message: saved });

                    return;
                }

                const message = withLocalCopy(saved, optimistic);

                dispatch({ type: 'upsert', message });
                finishJob(optimistic, message);
                sentRef.current.onMessageSent?.(sentRef.current.conversation, saved);
            }
            catch (error) {
                if (signal?.aborted || job.isSaved) {
                    return;
                }

                const failureReason = getFailureReason(error);

                dispatch({ type: 'patch', clientId, patch: { delivery: 'failed', ...(failureReason ? { failureReason } : {}) } });
            }
        };

        const job: SendJob = { run: send, local: optimistic, signal, isSaved: false };

        dispatch({ type: 'upsert', message: optimistic });
        jobs.current.set(clientId, job);
        void send();
    }, [finishJob, withLocalCopy]);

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
            async (signal) => {
                // On retry, a finished upload isn't repeated. Only the failed send is.
                if (!uploaded) {
                    const result = await transport.uploadAttachment(conversationId, file, (percent) => {
                        dispatch({ type: 'patch', clientId, patch: { uploadProgress: percent } });
                    }, signal);

                    if (signal?.aborted) {
                        // A transport that ignored the signal finished anyway: give the file back.
                        if (result.id) {
                            transport.discardAttachment?.(conversationId, result.id).catch(() => undefined);
                        }
                        throw new ChatCancelledError();
                    }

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

    const setDraftText = useCallback((text: string) => drafts.setText(conversationId, text), [drafts, conversationId]);
    const setReplyTo = useCallback((message: ChatMessage | null) => drafts.setReplyTo(conversationId, message), [drafts, conversationId]);

    /**
     * Sends the composer's message: its text and every photo in the tray, as one message. Text alone
     * leaves the composer at once; with photos it all stays there until the server confirms. Returns
     * `false`, sending nothing, while a photo isn't uploaded yet or there is nothing to send.
     */
    const sendMessage = useCallback((text: string, replyTo?: ChatMessage): boolean => {
        if (drafts.get(conversationId).images.length > 0) {
            const sentIn = sentRef.current.conversation;

            return drafts.sendWithImages(conversationId, text, replyTo ?? null, (message) => {
                const { onMessageSent: onSent, conversation: latest } = sentRef.current;

                // This hook may show another chat by now.
                onSent?.(latest.id === sentIn.id ? latest : sentIn, message);
            });
        }
        if (!text.trim()) {
            return false;
        }
        sendText(text, replyTo);
        setDraftText('');
        setReplyTo(null);

        return true;
    }, [conversationId, drafts, sendText, setDraftText, setReplyTo]);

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
        void jobs.current.get(clientId)?.run();
    }, []);

    const discardFailed = useCallback((clientId: string) => {
        const message = stateRef.current.messages.find(item => item.clientId === clientId);

        // Saved after all, though not on screen yet.
        if (!jobs.current.delete(clientId)) {
            return;
        }
        dispatch({ type: 'remove', clientId });
        for (const attachment of message ? attachmentsOf(message) : []) {
            if (blobUrls.current.delete(attachment.url)) {
                URL.revokeObjectURL(attachment.url);
            }
        }
    }, []);

    const loadOlder = useCallback(async () => {
        const started = opening.current;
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

            // Another chat may be open by now: the page isn't one of its own.
            if (opening.current === started) {
                showSaved(page.messages, shown => dispatch({ type: 'older-success', messages: shown, hasMore: page.hasMore }));
            }
        }
        catch {
            if (opening.current === started) {
                dispatch({ type: 'older-error' });
            }
        }
    }, [transport, conversationId, showSaved]);

    /** Pages back until the message is loaded, so a search hit or quote can scroll to it. Stops when the chat is left. */
    const ensureLoaded = useCallback(async (messageId: string): Promise<boolean> => {
        const started = opening.current;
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

            // Another page would count as shown in the chat's next opening, which never displays it.
            if (!started || opening.current !== started) {
                return false;
            }
            showSaved(result.messages, shown => dispatch({ type: 'older-success', messages: shown, hasMore: result.hasMore }));
            messages = result.messages;
            hasMore = result.hasMore;
        }

        return false;
    }, [transport, conversationId, showSaved]);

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

    const isAccountGone = useCallback(() => !!account.current?.aborted, []);

    return {
        ...state,
        /** The user of this window has signed out or switched account since. */
        isAccountGone,
        retryLoad,
        draftText: draft.text,
        setDraftText,
        replyTo: draft.replyTo,
        setReplyTo,
        isSending: draft.isSending,
        sendFailure: draft.sendFailure,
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
