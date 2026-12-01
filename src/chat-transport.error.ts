import type { ChatFailureReason } from './chat.type.ts';

/** A transport failure the UI can explain. Anything else is shown as a generic failure. */
export class ChatTransportError extends Error {
    readonly reason: ChatFailureReason;

    constructor(reason: ChatFailureReason, message?: string) {
        super(message ?? reason);
        this.name = 'ChatTransportError';
        this.reason = reason;
    }
}

export function getFailureReason(error: unknown): ChatFailureReason | undefined {
    return error instanceof ChatTransportError ? error.reason : undefined;
}
