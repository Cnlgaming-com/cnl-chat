'use client';

import { createContext, use, useCallback, useSyncExternalStore } from 'react';

import type { ChatAttachment, ChatCapabilities, ChatFailureReason, ChatMessage, ChatMessageDraft, ChatTransport } from './chat.type.ts';
import type { ChatAttachmentError } from './chat.util.ts';
import type { ChatImageDraft } from './use-image-drafts.ts';

import { isAllowedImageType, readImageType, shrinkImage } from './chat-image.ts';
import { getFailureReason, isChatCancelled, mayBeSavedAfter } from './chat-transport.error.ts';
import { attachmentsOf, createClientId, validateAttachment, withLocalPreviews } from './chat.util.ts';

/** What waits in one chat's composer. A new object on every change. */
export interface ChatDraftState {
    /** As typed. It is trimmed when sent. */
    text: string;
    replyTo: ChatMessage | null;
    images: ChatImageDraft[];
    /** A message with photos is on its way: nothing in the draft may change until its answer. */
    isSending: boolean;
    /** Why the last message with photos wasn't sent, when sending it again may help. */
    sendFailure?: ChatFailureReason;
}

export type ChatImageLimits = Pick<ChatCapabilities, 'files' | 'images' | 'imageMimeTypes' | 'maxAttachmentBytes' | 'maxImageEdge' | 'maxImagePixels' | 'maxAttachmentsPerMessage'>;

/** Shows a message in an open chat. `previews` are the local URLs it uses, now the listener's to revoke. */
type SentListener = (message: ChatMessage, previews: string[]) => void;

interface DraftEntry {
    original: File;
    /** The shrunk file once prepared; a retry uploads it again without shrinking again. */
    prepared?: File;
    /** The original was sent as it was and the server refused it: it has been re-encoded once. */
    reencoded?: boolean;
    controller?: AbortController;
}

/** Replaced once its message is saved or the drafts are cleared, so late results find it gone. */
interface Draft {
    state: ChatDraftState;
    /** The files behind `state.images`, by key. */
    entries: Map<string, DraftEntry>;
    /**
     * Messages with photos of an earlier or this try, by id, that `settleSent` was given while a send was
     * on its way. Settled once that send fails. Kept here, so they are gone with the draft.
     */
    seenWhileSending?: Map<string, ChatMessage>;
}

/**
 * A message with photos that was sent, until it is known to be saved or none of its photos are in the
 * tray any more. Kept apart from the draft, which may have changed since: an answer can get lost although
 * the message was saved. So one that may be saved is kept without its photos too, to be reported once
 * it shows up.
 */
interface Attempt {
    /** The same content goes out under the same client id. */
    content: string;
    clientId: string;
    /** The tray's key of each photo, by the attachment id it was sent with. */
    photos: Map<string, string>;
    /** The tray's keys of all its photos, also those the server gave no id. */
    keys: string[];
    /** A try ended and nothing says that the server refused it. A later refusal doesn't take that back. */
    mayBeSaved: boolean;
    onSaved: (message: ChatMessage) => void;
}

const EMPTY: ChatDraftState = { text: '', replyTo: null, images: [], isSending: false };

let nextKey = 0;

/** Whether `saved` has a photo of this try. */
function isAnsweredBy(attempt: Attempt, saved: ChatMessage): boolean {
    return attachmentsOf(saved).some(({ id }) => !!id && attempt.photos.has(id));
}

function listen<T>(listeners: Map<string, Set<T>>, id: string, listener: T): () => void {
    const current = listeners.get(id) ?? new Set<T>();

    listeners.set(id, current.add(listener));

    return () => {
        current.delete(listener);
        if (current.size === 0 && listeners.get(id) === current) {
            listeners.delete(id);
        }
    };
}

/**
 * What one user has in the composer of each chat. It outlives the chat window, so leaving a chat keeps
 * its text, quote and photos, and uploads and sends go on. `ChatProvider` clears it with the account.
 */
export class ChatDraftStore {
    private readonly transport: ChatTransport;
    private readonly drafts = new Map<string, Draft>();
    private readonly attempts = new Map<string, Attempt[]>();
    private account = new AbortController();
    private readonly listeners = new Map<string, Set<() => void>>();
    private readonly sentListeners = new Map<string, Set<SentListener>>();

    constructor(transport: ChatTransport) {
        this.transport = transport;
    }

    /** Aborted by `clear()`: whatever the user started before must not go on for the next one. */
    get signal(): AbortSignal {
        return this.account.signal;
    }

    get(conversationId: string): ChatDraftState {
        return this.drafts.get(conversationId)?.state ?? EMPTY;
    }

    subscribe(conversationId: string, listener: () => void): () => void {
        return listen(this.listeners, conversationId, listener);
    }

    /** An open chat shows the photo messages saved while it is on screen. */
    onSent(conversationId: string, listener: SentListener): () => void {
        return listen(this.sentListeners, conversationId, listener);
    }

    setText(conversationId: string, text: string): void {
        if (this.get(conversationId).text !== text) {
            this.edit(conversationId, { text });
        }
    }

    setReplyTo(conversationId: string, replyTo: ChatMessage | null): void {
        if (this.get(conversationId).replyTo !== replyTo) {
            this.edit(conversationId, { replyTo });
        }
    }

    /** Stages photos and starts their uploads. Returns the files refused at once, with why. */
    addImages(conversationId: string, files: File[], limits: ChatImageLimits): Array<{ file: File; error: ChatAttachmentError }> {
        // A transport that doesn't say how many photos a message may carry gets one: it may read only `attachment`.
        const { maxAttachmentsPerMessage = 1 } = limits;
        const { images, isSending } = this.get(conversationId);
        const refused: Array<{ file: File; error: ChatAttachmentError }> = [];
        const added: Array<{ image: ChatImageDraft; file: File }> = [];

        if (isSending) {
            return refused;
        }
        for (const file of files) {
            // The type is checked now, as before: whether the browser can turn a type the server doesn't
            // take (HEIC, AVIF) into JPEG is only known after decoding, too late to refuse it at pick
            // time. The size is checked once the photo is shrunk, which usually makes it fit.
            const error = validateAttachment(file, { ...limits, maxAttachmentBytes: Infinity });

            if (error) {
                refused.push({ file, error });
            }
            else if (images.length + added.length >= maxAttachmentsPerMessage) {
                refused.push({ file, error: 'attachmentLimit' });
            }
            else {
                const key = `image-${(nextKey += 1)}`;

                added.push({ file, image: { key, name: file.name, previewUrl: URL.createObjectURL(file), status: 'preparing', progress: 0 } });
            }
        }
        if (added.length > 0) {
            const draft = this.edit(conversationId, { images: [...images, ...added.map(({ image }) => image)] });

            added.forEach(({ image, file }) => draft.entries.set(image.key, { original: file }));
            added.forEach(({ image }) => void this.upload(conversationId, draft, image.key, limits));
        }

        return refused;
    }

    /** Removes a photo at any point. An upload in progress is aborted; a finished one is discarded. */
    cancelImage(conversationId: string, key: string): void {
        const { images, isSending } = this.get(conversationId);
        const image = images.find(item => item.key === key);

        if (!image || isSending) {
            return;
        }

        const { entries } = this.edit(conversationId, { images: images.filter(item => item !== image) });
        const entry = entries.get(key);

        entries.delete(key);
        this.forgetAttempts(conversationId);
        URL.revokeObjectURL(image.previewUrl);
        entry?.controller?.abort();
        if (image.status === 'uploaded') {
            this.discard(conversationId, image.attachment);
        }
    }

    /** Uploads a failed photo again. A refused one (`error`) isn't retried. */
    retryImage(conversationId: string, key: string, limits: ChatImageLimits): void {
        const draft = this.drafts.get(conversationId);
        const image = draft?.state.images.find(item => item.key === key);

        if (draft && !draft.state.isSending && image?.status === 'failed' && !image.error) {
            void this.upload(conversationId, draft, key, limits);
        }
    }

    /**
     * Sends the text and every photo as one message. They stay in the draft until the server confirms.
     * `onSaved` is then called once, also when the chat was left meanwhile. Returns `false`, sending
     * nothing, without photos, while one isn't uploaded or while a message is on its way.
     */
    sendWithImages(conversationId: string, text: string, replyTo: ChatMessage | null, onSaved: (message: ChatMessage) => void): boolean {
        const draft = this.drafts.get(conversationId);

        if (!draft || draft.state.isSending || draft.state.images.length === 0 || draft.state.images.some(image => image.status !== 'uploaded')) {
            return false;
        }

        const attachments = draft.state.images.map(image => image.attachment!);
        const trimmed = text.trim();
        // With the tray's keys: a photo picked again is another photo, also from a server that gives no ids.
        const content = JSON.stringify([trimmed, draft.state.images.map(({ key, attachment }) => [key, attachment!.id ?? attachment!.url]), replyTo?.id ?? null]);

        const attempts = this.attempts.get(conversationId) ?? [];
        // The answer to an earlier try may be what got lost: the same key makes the backend replay it. It
        // refuses that key with other content.
        const attempt = attempts.find(item => item.content === content)
            ?? { content, clientId: createClientId(), photos: new Map(draft.state.images.flatMap(({ key, attachment }) => (attachment?.id ? [[attachment.id, key]] : []))), keys: draft.state.images.map(({ key }) => key), mayBeSaved: false, onSaved };

        attempt.onSaved = onSaved;
        this.attempts.set(conversationId, [...attempts.filter(item => item !== attempt), attempt]);
        void this.send(conversationId, draft, {
            clientId: attempt.clientId,
            conversationId,
            ...(replyTo ? { replyToId: replyTo.id } : {}),
            kind: 'image',
            text: trimmed,
            attachments,
            // One photo is also `attachment`, as before 0.5.0, for transports that read only that.
            ...(attachments.length === 1 ? { attachment: attachments[0]! } : {}),
        }, attempt);

        return true;
    }

    /**
     * Finds messages with photos that were saved although their answer got lost, among the chat's
     * messages, and takes them out of the draft: their photos always, the text and quote only when one of
     * those photos was still there and both are the saved ones. What was changed since stays. While a
     * send is on its way they wait: its own answer comes first, and they are settled if it fails.
     */
    settleSent(conversationId: string, messages: ChatMessage[]): void {
        const attempted = this.attempts.get(conversationId);
        const draft = this.drafts.get(conversationId);

        if (!attempted) {
            return;
        }
        if (draft?.state.isSending) {
            for (const message of messages) {
                if (message.delivery === 'sent' && attempted.some(attempt => isAnsweredBy(attempt, message))) {
                    (draft.seenWhileSending ??= new Map()).set(message.id, message);
                }
            }

            return;
        }
        for (const message of messages) {
            const attempts = message.delivery === 'sent' ? this.takeAttempts(conversationId, message) : [];

            if (attempts.length > 0) {
                this.settle(conversationId, attempts, message);
            }
        }
    }

    /** Forgets every draft and what was sent: the account is gone. The store can be used again. */
    clear(): void {
        const cleared = [...this.drafts];

        this.account.abort();
        this.account = new AbortController();
        this.drafts.clear();
        this.attempts.clear();
        for (const [conversationId, { state, entries }] of cleared) {
            for (const image of state.images) {
                entries.get(image.key)?.controller?.abort();
                // Not those of a message on its way: that could stop what the user did send.
                if (image.status === 'uploaded' && !state.isSending) {
                    this.discard(conversationId, image.attachment);
                }
                URL.revokeObjectURL(image.previewUrl);
            }
            entries.clear();
            this.notify(conversationId);
        }
    }

    private notify(conversationId: string): void {
        [...this.listeners.get(conversationId) ?? []].forEach(listener => listener());
    }

    /** Whether this is still the chat's draft: its message wasn't saved, nor the drafts cleared. */
    private isCurrent(conversationId: string, draft: Draft): boolean {
        return this.drafts.get(conversationId) === draft;
    }

    /** A change by the user. It takes away why the last send failed, and does nothing while one is on its way. */
    private edit(conversationId: string, change: Partial<Pick<ChatDraftState, 'text' | 'replyTo' | 'images'>>): Draft {
        const draft = this.drafts.get(conversationId) ?? { state: EMPTY, entries: new Map() };

        if (!draft.state.isSending) {
            const { sendFailure: _sendFailure, ...state } = draft.state;

            draft.state = { ...state, ...change };
            this.drafts.set(conversationId, draft);
            this.notify(conversationId);
        }

        return draft;
    }

    private patchImage(conversationId: string, draft: Draft, key: string, change: Partial<ChatImageDraft>, clear: Array<keyof ChatImageDraft> = []): void {
        // Removed, or the drafts were cleared.
        if (!draft.entries.has(key)) {
            return;
        }
        draft.state = {
            ...draft.state,
            images: draft.state.images.map((image) => {
                if (image.key !== key) {
                    return image;
                }

                const next = { ...image, ...change };

                clear.forEach(field => delete next[field]);

                return next;
            }),
        };
        this.notify(conversationId);
    }

    private discard(conversationId: string, attachment: ChatAttachment | undefined): void {
        if (attachment?.id) {
            this.transport.discardAttachment?.(conversationId, attachment.id).catch(() => undefined);
        }
    }

    private async send(conversationId: string, draft: Draft, message: ChatMessageDraft, attempt: Attempt): Promise<void> {
        const { sendFailure: _sendFailure, ...state } = draft.state;
        const { images } = state;
        let saved: ChatMessage;

        draft.state = { ...state, isSending: true };
        this.notify(conversationId);
        try {
            saved = await this.transport.sendMessage(message);
        }
        catch (error) {
            const reason = getFailureReason(error) ?? 'temporary';

            attempt.mayBeSaved ||= mayBeSavedAfter(error);
            if (this.isCurrent(conversationId, draft)) {
                const seen = [...draft.seenWhileSending?.values() ?? []];

                delete draft.seenWhileSending;
                this.failSend(conversationId, draft, reason);
                // The chat may have been left since, so nothing else would look at them again.
                this.settleSent(conversationId, seen);
            }

            return;
        }
        if (!this.isCurrent(conversationId, draft)) {
            return;
        }

        this.takeAttempts(conversationId, saved, attempt);
        this.drafts.delete(conversationId);
        this.forgetAttempts(conversationId);
        this.show(conversationId, { ...saved, clientId: message.clientId }, images, images.map(image => image.previewUrl));
        this.reportSaved(attempt, saved);
    }

    /**
     * Forgets the tries that `saved` answers, and returns them. A photo belongs to one message only, so
     * its id tells, and every other try with it can no longer be saved.
     */
    private takeAttempts(conversationId: string, saved: ChatMessage, answered?: Attempt): Attempt[] {
        const attempts = this.attempts.get(conversationId) ?? [];
        const isTaken = (attempt: Attempt) => attempt === answered || isAnsweredBy(attempt, saved);

        this.keepAttempts(conversationId, attempt => !isTaken(attempt));

        return attempts.filter(isTaken);
    }

    /**
     * Forgets the tries with no photo left in the tray: they can't be sent again. Not one that may be
     * saved: `settleSent` finds it by its photos' ids and reports it, so without ids it goes too.
     */
    private forgetAttempts(conversationId: string): void {
        const { images } = this.get(conversationId);

        this.keepAttempts(conversationId, ({ keys, photos, mayBeSaved }) => (mayBeSaved && photos.size > 0) || images.some(image => keys.includes(image.key)));
    }

    private keepAttempts(conversationId: string, isKept: (attempt: Attempt) => boolean): void {
        const left = (this.attempts.get(conversationId) ?? []).filter(isKept);

        if (left.length > 0) {
            this.attempts.set(conversationId, left);
        }
        else {
            this.attempts.delete(conversationId);
        }
    }

    private settle(conversationId: string, attempts: Attempt[], saved: ChatMessage): void {
        const { images, text, replyTo } = this.get(conversationId);
        const entries = this.drafts.get(conversationId)?.entries;
        // By its key, since a sent photo may be there as expired or uploaded again.
        const sent = attachmentsOf(saved).map(({ id }) => {
            const key = attempts.flatMap(({ photos }) => (id && photos.get(id)) || [])[0];

            return { id, image: images.find(image => image.key === key) };
        });
        const isSent = (image: ChatImageDraft) => sent.some(item => item.image === image);
        // Without any of its photos in the tray, this is another message, which may just read the same.
        const isUnchanged = images.some(isSent) && text.trim() === saved.text.trim() && replyTo?.id === saved.replyTo?.messageId;

        for (const { id, image } of sent) {
            if (image) {
                entries?.get(image.key)?.controller?.abort();
                entries?.delete(image.key);
                if (image.attachment?.id !== id) {
                    this.discard(conversationId, image.attachment);
                }
            }
        }
        if (images.some(isSent)) {
            this.edit(conversationId, { images: images.filter(image => !isSent(image)), ...(isUnchanged ? { text: '', replyTo: null } : {}) });
            this.forgetAttempts(conversationId);
        }
        this.show(conversationId, saved, images.filter(isSent), sent.map(({ image }) => image?.previewUrl));
        this.reportSaved(attempts.at(-1)!, saved);
    }

    /**
     * Shows a saved message in the open chats, with `previews` (in the order sent) for photos without a
     * server URL. The other previews of `images`, which have left the tray, are given up.
     */
    private show(conversationId: string, saved: ChatMessage, images: ChatImageDraft[], previews: Array<string | undefined>): void {
        const message = withLocalPreviews(saved, previews);
        const used = new Set(attachmentsOf(message).map(attachment => attachment.url));
        const threads = [...this.sentListeners.get(conversationId) ?? []];
        const isKept = ({ previewUrl }: ChatImageDraft) => threads.length > 0 && used.has(previewUrl);

        // The first one owns the previews. With the chat closed, its next opening loads the message.
        threads.forEach((listener, index) => listener(message, index === 0 ? images.filter(isKept).map(image => image.previewUrl) : []));
        this.notify(conversationId);
        images.filter(image => !isKept(image)).forEach(image => URL.revokeObjectURL(image.previewUrl));
    }

    private reportSaved({ onSaved }: Attempt, saved: ChatMessage): void {
        try {
            onSaved(saved);
        }
        catch {
            // The host app's own error: the message is saved, so nothing may show as failed.
        }
    }

    private failSend(conversationId: string, draft: Draft, reason: ChatFailureReason): void {
        const { images } = draft.state;

        if (reason === 'attachmentExpired') {
            // The server doesn't say which photo expired, so all upload again. Those still there free their slots.
            images.forEach(image => this.discard(conversationId, image.attachment));
            draft.state = {
                ...draft.state,
                isSending: false,
                images: images.map(({ attachment: _attachment, ...image }) => ({ ...image, status: 'failed', failureReason: reason })),
            };
        }
        else {
            draft.state = { ...draft.state, isSending: false, sendFailure: reason };
        }
        this.notify(conversationId);
    }

    private async upload(conversationId: string, draft: Draft, key: string, limits: ChatImageLimits): Promise<void> {
        const entry = draft.entries.get(key);

        if (!entry) {
            return;
        }

        const patch = (change: Partial<ChatImageDraft>, clear?: Array<keyof ChatImageDraft>) => this.patchImage(conversationId, draft, key, change, clear);
        const controller = new AbortController();
        const { signal } = controller;
        const { maxAttachmentBytes, imageMimeTypes, maxImageEdge, maxImagePixels } = limits;

        entry.controller = controller;
        patch({ status: entry.prepared ? 'uploading' : 'preparing', progress: 0 }, ['failureReason', 'error']);
        try {
            if (!entry.prepared) {
                // The declared type comes from the file name, so look at the real bytes first: a PDF
                // renamed to .jpg would otherwise go up and come back refused with no reason. A file
                // that can't be read is let through: the server still checks it.
                const realType = await readImageType(entry.original).catch(() => null);

                if (signal.aborted) {
                    return;
                }
                if (realType !== null && (!realType || !isAllowedImageType(realType, imageMimeTypes))) {
                    patch({ status: 'failed', error: 'imageUnsupported' });

                    return;
                }

                const prepared = await shrinkImage(entry.original, {
                    maxBytes: maxAttachmentBytes,
                    allowedTypes: imageMimeTypes,
                    serverMaxEdge: maxImageEdge,
                    serverMaxPixels: maxImagePixels,
                });

                if (signal.aborted) {
                    return;
                }

                // Checked on the shrunk file: a large photo usually fits once shrunk.
                const error = validateAttachment(prepared, limits);

                if (error) {
                    patch({ status: 'failed', error });

                    return;
                }
                entry.prepared = prepared;
                patch({ status: 'uploading' });
            }

            const attachment = await this.transport.uploadAttachment(conversationId, entry.prepared, (percent) => {
                if (!signal.aborted) {
                    patch({ progress: percent });
                }
            }, signal);

            if (signal.aborted) {
                // A transport that ignored the signal finished anyway: give the image back.
                this.discard(conversationId, attachment);

                return;
            }
            patch({ status: 'uploaded', progress: 100, attachment });
        }
        catch (error) {
            if (signal.aborted || isChatCancelled(error)) {
                return;
            }

            const failureReason = getFailureReason(error) ?? 'temporary';

            // The photo went up untouched and the server refused its bytes (a container defect a
            // header can't show): re-encode it once and upload that copy instead.
            if (failureReason === 'invalidInput' && entry.prepared === entry.original && !entry.reencoded) {
                const reencoded = await shrinkImage(entry.original, {
                    maxBytes: maxAttachmentBytes,
                    allowedTypes: imageMimeTypes,
                    serverMaxEdge: maxImageEdge,
                    serverMaxPixels: maxImagePixels,
                    reencode: true,
                });

                entry.reencoded = true;
                if (signal.aborted) {
                    return;
                }
                if (reencoded !== entry.original && !validateAttachment(reencoded, limits)) {
                    entry.prepared = reencoded;
                    // A fresh attempt: its own controller, so cancel still reaches it.
                    await this.upload(conversationId, draft, key, limits);

                    return;
                }
            }
            patch({ status: 'failed', failureReason });
        }
    }
}

/** The signed-in user's drafts, from `ChatProvider`. A new store for every account. */
export const ChatDraftsContext = createContext<ChatDraftStore | null>(null);

/** The signed-in user's own connection has been tried, so what is read now isn't read as the user before. */
export const ChatAccountReadyContext = createContext(false);

export function useChatDraftStore(): ChatDraftStore {
    const drafts = use(ChatDraftsContext);

    if (!drafts) {
        throw new Error('useChatDraftStore must be used within a ChatProvider');
    }

    return drafts;
}

export function useChatDraft(drafts: ChatDraftStore, conversationId: string): ChatDraftState {
    const subscribe = useCallback((listener: () => void) => drafts.subscribe(conversationId, listener), [drafts, conversationId]);
    const getState = () => drafts.get(conversationId);

    return useSyncExternalStore(subscribe, getState, getState);
}
