'use client';

import { useCallback } from 'react';

import type { ChatDraftStore, ChatImageLimits } from './chat-drafts.ts';
import type { ChatAttachment, ChatFailureReason } from './chat.type.ts';
import type { ChatAttachmentError } from './chat.util.ts';

import { useChatDraft } from './chat-drafts.ts';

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

/** The photos in one chat's draft. The store keeps them, and their uploads, when the chat is left. */
export function useImageDrafts(drafts: ChatDraftStore, conversationId: string, limits: ChatImageLimits) {
    const { images } = useChatDraft(drafts, conversationId);
    const addImages = useCallback((files: File[]) => drafts.addImages(conversationId, files, limits), [drafts, conversationId, limits]);
    const cancelImage = useCallback((key: string) => drafts.cancelImage(conversationId, key), [drafts, conversationId]);
    const retryImage = useCallback((key: string) => drafts.retryImage(conversationId, key, limits), [drafts, conversationId, limits]);

    return { images, addImages, cancelImage, retryImage };
}
