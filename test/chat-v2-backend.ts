/** Test helpers: a fake Chat v2 backend and live-update socket for `ChatV2Transport`. */
import type { ClientOptions, Sink } from 'graphql-ws';

export const REMOTE_ID = '11111111-1111-4111-8111-111111111111';
export const API = 'http://api.test';

export interface Call {
    operationName: string;
    query?: string;
    variables: { input?: Record<string, unknown> };
    headers: Record<string, string>;
    credentials?: RequestCredentials;
}

export type Handler = (call: Call) => unknown;

export function ok(field: string, result: unknown) {
    return { data: { [field]: { success: true, message: 'OK', result } } };
}

export function graphqlError(code: string, message: string) {
    return { errors: [{ message, extensions: { code } }] };
}

export function remoteMessage(id: string, sequence: string, extra: Record<string, unknown> = {}) {
    return {
        id,
        authorId: 'agent-7',
        authorName: 'An',
        kind: 'AGENT',
        sequence,
        sentAt: '2026-11-27T03:00:00.000Z',
        contentFormat: 'PLAIN',
        body: `body ${id}`,
        attachments: [],
        ...extra,
    };
}

export function conversation(extra: Record<string, unknown> = {}) {
    return {
        id: REMOTE_ID,
        channel: 'GENERAL',
        orderId: null,
        latestMessageSequence: '01M6J7ZHW00000000000000002',
        lastMessageAt: '2026-11-27T03:00:00.000Z',
        lastReadSequence: '01M6J7ZHW00000000000000001',
        unreadCount: 1,
        unreadCountCapped: false,
        done: false,
        doneRevision: 0,
        markDoneAvailable: true,
        ...extra,
    };
}

export class FakeBackend {
    calls: Call[] = [];
    assetReads: Array<{ url: string; init?: RequestInit | undefined }> = [];
    handlers = new Map<string, Handler>();

    constructor() {
        this.on('GetChatV2Conversation', () => ok('chatV2Conversation', null));
        // Before welcomeLinesFallback, welcomeLines, customerId, inboxOrderSearch, followerNames and release 1D, unless a test turns them on.
        this.on('GetChatV2CapabilitiesDoneAt', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "doneAt" on type "T_ChatV2Capabilities".'));
        this.on('GetChatV2CapabilitiesWelcomeFallback', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "welcomeLinesFallback" on type "T_ChatV2Capabilities".'));
        this.on('GetChatV2CapabilitiesWelcomeLines', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "welcomeLines" on type "T_ChatV2Capabilities".'));
        this.on('GetChatV2CapabilitiesCustomerId', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "customerId" on type "T_ChatV2Capabilities".'));
        this.on('GetChatV2CapabilitiesOrderSearch', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "inboxOrderSearch" on type "T_ChatV2Capabilities".'));
        this.on('GetChatV2CapabilitiesFollowers', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "followerNames" on type "T_ChatV2Capabilities".'));
        this.on('GetChatV2CapabilitiesFull', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "staffStart" on type "T_ChatV2Capabilities".'));
        this.on('GetChatV2MediaCapabilities', () => ok('chatV2MediaCapabilities', {
            uploadAvailable: true,
            formats: ['JPEG', 'PNG'],
            maxAttachments: 3,
            maxBytes: 4 * 1024 * 1024,
            maxEdge: 3000,
            maxPixels: 9_000_000,
        }));
    }

    on(operationName: string, handler: Handler) {
        this.handlers.set(operationName, handler);
    }

    count(operationName: string) {
        return this.calls.filter(call => call.operationName === operationName).length;
    }

    last(operationName: string) {
        return this.calls.filter(call => call.operationName === operationName).at(-1)!;
    }

    fetch: typeof fetch = async (input, init) => {
        const url = String(input);

        if (!url.endsWith('/graphql')) {
            this.assetReads.push({ url, init });

            return new Response('image-bytes', { status: 200 });
        }

        const body = JSON.parse(String(init?.body)) as { operationName: string; query?: string; variables: Call['variables'] };
        const call: Call = {
            operationName: body.operationName,
            ...(body.query ? { query: body.query } : {}),
            variables: body.variables,
            headers: init?.headers as Record<string, string>,
            ...(init?.credentials ? { credentials: init.credentials } : {}),
        };

        this.calls.push(call);

        const handler = this.handlers.get(body.operationName);

        if (!handler) {
            throw new Error(`No handler for ${body.operationName}`);
        }

        return new Response(JSON.stringify(await handler(call)), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
}

export class FakeWs {
    options?: ClientOptions;
    subscriptions: Array<{ payload: { query: string; variables?: Record<string, unknown> | null }; sink: Sink; disposed: boolean }> = [];
    disposed = false;

    create = (options: ClientOptions) => {
        this.options = options;

        return {
            subscribe: (payload: { query: string; variables?: Record<string, unknown> | null }, sink: Sink) => {
                const entry = { payload, sink, disposed: false };

                this.subscriptions.push(entry);

                return () => {
                    entry.disposed = true;
                };
            },
            dispose: async () => {
                this.disposed = true;
            },
        };
    };

    get active() {
        return this.subscriptions.filter(entry => !entry.disposed);
    }

    signal(kind: string, sequence: string | null = null) {
        this.active.at(-1)!.sink.next({ data: { chatV2Updates: { kind, conversationId: REMOTE_ID, sequence } } });
    }
}

export async function flush() {
    for (let index = 0; index < 10; index += 1) {
        await Promise.resolve();
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

export interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

/** A promise the test settles by hand. */
export function deferred<T = void>(): Deferred<T> {
    let resolve: Deferred<T>['resolve'] = () => undefined;
    let reject: Deferred<T>['reject'] = () => undefined;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });

    return { promise, resolve, reject };
}

/**
 * Holds the answer to the next `operationName` call until `release`; later calls are answered at
 * once. The backend works the answer out when the call arrives, or with `late` when it is released.
 */
export function holdNext(backend: FakeBackend, operationName: string, { late = false }: { late?: boolean } = {}) {
    const answer = backend.handlers.get(operationName)!;
    const arrived = deferred();
    const gate = deferred();
    let isHeld = false;

    backend.on(operationName, async (call) => {
        if (isHeld) {
            return answer(call);
        }
        isHeld = true;
        arrived.resolve();

        const early = late ? undefined : await answer(call);

        await gate.promise;

        return late ? answer(call) : early;
    });

    return { arrived: arrived.promise, release: () => gate.resolve() };
}
