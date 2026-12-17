'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import type { ChatAttachment, ChatCapabilities, ChatFailureReason, ChatTransport } from './chat.type.ts';
import type { ChatAttachmentError } from './chat.util.ts';

import { isAllowedImageType, readImageType, shrinkImage } from './chat-image.ts';
import { getFailureReason, isChatCancelled } from './chat-transport.error.ts';
import { validateAttachment } from './chat.util.ts';

/**
 * A photo waiting in the composer. It uploads as soon as it's picked, and goes out with the next
 * message.
 *
 * - `preparing`: being shrunk.
 * - `uploading`: `progress` 0-100.
 * - `uploaded`: ready to send.
 * - `failed`: `failureReason` (retry may help) or `error` (refused: too large, wrong type; it won't).
 */
export interface ChatImageDraft {
    key: string;
    name: string;
    /** Local object URL of the picked file, for the thumbnail. */
    previewUrl: string;
    status: 'preparing' | 'uploading' | 'uploaded' | 'failed';
    progress: number;
    attachment?: ChatAttachment;
    failureReason?: ChatFailureReason;
    error?: ChatAttachmentError;
}

/** A sent image: the uploaded attachment, its local preview and the file it came from. */
export interface ChatSentImage {
    attachment: ChatAttachment;
    previewUrl: string;
    file: File;
}

/**
 * The send button is on when there is something to send and every image of the message is
 * uploaded: none still preparing or uploading, none failed.
 */
export function canSendMessage(text: string, images: Pick<ChatImageDraft, 'status'>[]): boolean {
    if (images.some(image => image.status !== 'uploaded')) {
        return false;
    }

    return text.trim().length > 0 || images.length > 0;
}

interface DraftEntry {
    original: File;
    /** The shrunk file once prepared; a retry uploads it again without shrinking again. */
    prepared?: File;
    /** The original was sent as it was and the server refused it: it has been re-encoded once. */
    reencoded?: boolean;
    controller?: AbortController;
}

type ImageLimits = Pick<ChatCapabilities, 'files' | 'images' | 'imageMimeTypes' | 'maxAttachmentBytes' | 'maxImageEdge' | 'maxImagePixels' | 'maxAttachmentsPerMessage'>;

let nextKey = 0;

/**
 * Photos staged in the composer for one conversation. Cancel aborts the upload (the transport
 * discards what the server already has); leaving the conversation cancels them all.
 */
export function useImageDrafts(transport: ChatTransport, conversationId: string, limits: ImageLimits) {
    const [images, setImages] = useState<ChatImageDraft[]>([]);
    /** The same list, current between renders. */
    const imagesRef = useRef<ChatImageDraft[]>([]);
    const entries = useRef(new Map<string, DraftEntry>());
    const limitsRef = useRef(limits);

    useEffect(() => {
        limitsRef.current = limits;
    }, [limits]);

    const commit = useCallback((next: ChatImageDraft[]) => {
        imagesRef.current = next;
        setImages(next);
    }, []);

    const patch = useCallback((key: string, change: Partial<ChatImageDraft>, clear: Array<keyof ChatImageDraft> = []) => {
        if (!entries.current.has(key)) {
            return;
        }
        commit(imagesRef.current.map((image) => {
            if (image.key !== key) {
                return image;
            }

            const next = { ...image, ...change };

            clear.forEach(field => delete next[field]);

            return next;
        }));
    }, [commit]);

    const discard = useCallback((attachment: ChatAttachment | undefined) => {
        if (attachment?.id) {
            transport.discardAttachment?.(conversationId, attachment.id).catch(() => undefined);
        }
    }, [transport, conversationId]);

    const upload = useCallback(async (key: string) => {
        const entry = entries.current.get(key);

        if (!entry) {
            return;
        }

        const controller = new AbortController();
        const { signal } = controller;

        entry.controller = controller;
        patch(key, { status: entry.prepared ? 'uploading' : 'preparing', progress: 0 }, ['failureReason', 'error']);
        try {
            if (!entry.prepared) {
                const { maxAttachmentBytes, imageMimeTypes, maxImageEdge, maxImagePixels } = limitsRef.current;

                // The declared type comes from the file name, so look at the real bytes first: a PDF
                // renamed to .jpg would otherwise go up and come back refused with no reason. A file
                // that can't be read is let through: the server still checks it.
                const realType = await readImageType(entry.original).catch(() => null);

                if (signal.aborted) {
                    return;
                }
                if (realType !== null && (!realType || !isAllowedImageType(realType, imageMimeTypes))) {
                    patch(key, { status: 'failed', error: 'imageUnsupported' });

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
                const error = validateAttachment(prepared, limitsRef.current);

                if (error) {
                    patch(key, { status: 'failed', error });

                    return;
                }
                entry.prepared = prepared;
                patch(key, { status: 'uploading' });
            }

            const attachment = await transport.uploadAttachment(conversationId, entry.prepared, (percent) => {
                if (!signal.aborted) {
                    patch(key, { progress: percent });
                }
            }, signal);

            if (signal.aborted) {
                // A transport that ignored the signal finished anyway: give the image back.
                discard(attachment);

                return;
            }
            patch(key, { status: 'uploaded', progress: 100, attachment });
        }
        catch (error) {
            if (signal.aborted || isChatCancelled(error)) {
                return;
            }

            const failureReason = getFailureReason(error) ?? 'temporary';

            // The photo went up untouched and the server refused its bytes (a container defect a
            // header can't show): re-encode it once and upload that copy instead.
            if (failureReason === 'invalidInput' && entry.prepared === entry.original && !entry.reencoded) {
                const { maxAttachmentBytes, imageMimeTypes, maxImageEdge, maxImagePixels } = limitsRef.current;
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
                if (reencoded !== entry.original && !validateAttachment(reencoded, limitsRef.current)) {
                    entry.prepared = reencoded;
                    // A fresh attempt: its own controller, so cancel still reaches it.
                    await upload(key);

                    return;
                }
            }
            patch(key, { status: 'failed', failureReason });
        }
    }, [conversationId, discard, patch, transport]);

    /** Stages photos and starts their uploads. Returns the files refused at once, with why. */
    const addImages = useCallback((files: File[]): Array<{ file: File; error: ChatAttachmentError }> => {
        // A transport that doesn't say how many photos a message may carry gets one: it may read only `attachment`.
        const { maxAttachmentsPerMessage = 1 } = limitsRef.current;
        const refused: Array<{ file: File; error: ChatAttachmentError }> = [];
        const added: ChatImageDraft[] = [];

        for (const file of files) {
            // The type is checked now, as before: whether the browser can turn a type the server doesn't
            // take (HEIC, AVIF) into JPEG is only known after decoding, too late to refuse it at pick
            // time. The size is checked once the photo is shrunk, which usually makes it fit.
            const error = validateAttachment(file, { ...limitsRef.current, maxAttachmentBytes: Infinity });

            if (error) {
                refused.push({ file, error });
            }
            else if (imagesRef.current.length + added.length >= maxAttachmentsPerMessage) {
                refused.push({ file, error: 'attachmentLimit' });
            }
            else {
                const key = `image-${(nextKey += 1)}`;

                entries.current.set(key, { original: file });
                added.push({ key, name: file.name, previewUrl: URL.createObjectURL(file), status: 'preparing', progress: 0 });
            }
        }
        if (added.length > 0) {
            commit([...imagesRef.current, ...added]);
            added.forEach(image => void upload(image.key));
        }

        return refused;
    }, [commit, upload]);

    const forget = useCallback((key: string, revoke: boolean) => {
        const image = imagesRef.current.find(item => item.key === key);

        entries.current.delete(key);
        commit(imagesRef.current.filter(item => item.key !== key));
        if (image && revoke) {
            URL.revokeObjectURL(image.previewUrl);
        }

        return image;
    }, [commit]);

    /** Removes a photo at any point. An upload in progress is aborted; a finished one is discarded. */
    const cancelImage = useCallback((key: string) => {
        const entry = entries.current.get(key);
        const image = forget(key, true);

        entry?.controller?.abort();
        if (image?.status === 'uploaded') {
            discard(image.attachment);
        }
    }, [discard, forget]);

    /** Uploads a failed photo again. A refused one (`error`) isn't retried. */
    const retryImage = useCallback((key: string) => {
        const image = imagesRef.current.find(item => item.key === key);

        if (image?.status === 'failed' && !image.error) {
            void upload(key);
        }
    }, [upload]);

    /**
     * Hands every uploaded photo over for sending and empties the tray. The previews now belong to
     * the caller. Returns `undefined`, taking nothing, while any photo isn't uploaded.
     */
    const takeImages = useCallback((): ChatSentImage[] | undefined => {
        const current = imagesRef.current;

        if (current.some(image => image.status !== 'uploaded')) {
            return undefined;
        }

        const taken = current.map(image => ({
            attachment: image.attachment!,
            previewUrl: image.previewUrl,
            file: entries.current.get(image.key)!.prepared!,
        }));

        entries.current.clear();
        commit([]);

        return taken;
    }, [commit]);

    // Leaving the conversation cancels what's left in the tray.
    useEffect(() => () => {
        for (const image of imagesRef.current) {
            entries.current.get(image.key)?.controller?.abort();
            if (image.status === 'uploaded') {
                discard(image.attachment);
            }
            URL.revokeObjectURL(image.previewUrl);
        }
        entries.current.clear();
        imagesRef.current = [];
        setImages([]);
    }, [discard]);

    return { images, addImages, cancelImage, retryImage, takeImages };
}
