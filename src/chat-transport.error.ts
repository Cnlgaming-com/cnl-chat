import type { ChatFailureReason } from './chat.type.ts';

/** A transport failure the UI can explain. Anything else is shown as a generic failure. */
export class ChatTransportError extends Error {
    readonly reason: ChatFailureReason;
    /** Seconds the server asked to wait (`Retry-After`). */
    retryAfter?: number;

    constructor(reason: ChatFailureReason, message?: string) {
        super(message ?? reason);
        this.name = 'ChatTransportError';
        this.reason = reason;
    }
}

export function getFailureReason(error: unknown): ChatFailureReason | undefined {
    return error instanceof ChatTransportError ? error.reason : undefined;
}

/**
 * The user cancelled an upload. Not a failure: the UI removes the image without a message. Named
 * `AbortError`, like the browser's own abort, so either one is recognised by `isChatCancelled`.
 */
export class ChatCancelledError extends Error {
    constructor(message = 'Upload cancelled.') {
        super(message);
        this.name = 'AbortError';
    }
}

/** The error is a cancel (`ChatCancelledError`, or an `AbortError` from an `AbortSignal`). */
export function isChatCancelled(error: unknown): boolean {
    return error instanceof ChatCancelledError
        || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError');
}
