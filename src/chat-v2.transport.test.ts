import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UploadResponse } from './chat-v2.transport.ts';
import type { ChatEvent } from './chat.type.ts';

import { getFailureReason, isChatCancelled } from './chat-transport.error.ts';
import { API, conversation, FakeBackend, FakeWs, flush, graphqlError, holdNext, ok, REMOTE_ID, remoteMessage } from '../test/chat-v2-backend.ts';
import { ChatV2Transport, toChatV2Error, toSendKey, UPLOAD_ATTEMPTS, uploadRetryWait } from './chat-v2.transport.ts';

const ME = { id: 'user-1', name: 'Linh' };

describe('ChatV2Transport', () => {
    let backend: FakeBackend;
    let ws: FakeWs;
    let uploads: Array<{ url: string; file: File }>;
    let uploadResponses: UploadResponse[];
    let events: ChatEvent[];
    let transport: ChatV2Transport;

    beforeEach(() => {
        backend = new FakeBackend();
        ws = new FakeWs();
        uploads = [];
        uploadResponses = [];
        events = [];
        transport = new ChatV2Transport({
            graphqlUrl: `${API}/graphql`,
            graphqlWsUrl: 'ws://api.test/graphql',
            apiOrigin: `${API}/`,
            fetch: backend.fetch,
            createWsClient: ws.create,
            uploadBytes: async (url, file, onProgress) => {
                uploads.push({ url, file });
                onProgress(1);

                return uploadResponses.shift() ?? { status: 204 };
            },
            sleep: async () => undefined,
        });
        transport.subscribe(event => events.push(event));
    });

    afterEach(() => {
        transport.disconnect();
        vi.useRealTimers();
    });

    describe('connect', () => {
        it('reports chat as unavailable when the backend has it switched off', async () => {
            backend.on('GetChatV2Conversation', () => graphqlError('CHAT_V2_DISABLED', 'Chat is unavailable.'));

            const error = await transport.connect(ME).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('chatUnavailable');
        });

        it('reads again when the backend is briefly busy, and gives up after three tries', async () => {
            let busy = 1;
            const conversationHandler = backend.handlers.get('GetChatV2Conversation')!;
            backend.on('GetChatV2Conversation', call => (busy-- > 0
                ? graphqlError('RETRYABLE_DEPENDENCY', 'Chat could not be read within its consistency deadline.')
                : conversationHandler(call)));

            await transport.connect(ME);
            expect(backend.count('GetChatV2Conversation')).toBe(2);

            transport.disconnect();
            backend.on('GetChatV2Conversation', () => graphqlError('RETRYABLE_DEPENDENCY', 'busy'));
            const error = await transport.connect(ME).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('temporary');
            expect(backend.count('GetChatV2Conversation')).toBe(5);
        });

        it('does not repeat a send on its own when the backend is busy', async () => {
            await transport.connect(ME);
            backend.on('SendChatV2Message', () => graphqlError('RETRYABLE_DEPENDENCY', 'busy'));

            const error = await transport.sendMessage({ clientId: 'local-1', conversationId: `GENERAL-${ME.id}`, kind: 'text', text: 'hi' }).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('temporary');
            expect(backend.count('SendChatV2Message')).toBe(1);
        });

        describe('a send without an answer', () => {
            const draft = { clientId: 'local-1', conversationId: `GENERAL-${ME.id}`, kind: 'text' as const, text: 'hi' };
            const REPLAYED = ok('sendChatV2Message', { kind: 'REPLAYED', conversationId: REMOTE_ID, messageId: 'm1', sequence: 's1', sentAt: '2026-11-27T03:00:00.000Z' });
            const never = () => new Promise<never>(() => undefined);
            const sentInputs = () => backend.calls.filter(call => call.operationName === 'SendChatV2Message').map(call => call.variables.input);

            /** Loses the answer to the first send; later ones get `answer`. */
            function loseFirst(answer: () => unknown) {
                backend.on('SendChatV2Message', () => {
                    if (backend.count('SendChatV2Message') === 1) {
                        throw new TypeError('Failed to fetch');
                    }

                    return answer();
                });
            }

            it('is sent once more after 30 seconds, fails after 10 more, and Retry repeats its key', async () => {
                await transport.connect(ME);
                backend.on('SendChatV2Message', never);
                vi.useFakeTimers();

                const settled = vi.fn();
                const sending = transport.sendMessage(draft).catch((caught: unknown) => caught);

                void sending.then(settled);
                await vi.advanceTimersByTimeAsync(29_999);
                expect(sentInputs()).toHaveLength(1);
                await vi.advanceTimersByTimeAsync(1);
                expect(sentInputs()).toHaveLength(2);
                expect(sentInputs()[1]).toEqual(sentInputs()[0]);
                await vi.advanceTimersByTimeAsync(9_999);
                expect(settled).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(1);
                expect(settled).toHaveBeenCalledTimes(1);

                expect(getFailureReason(await sending)).toBe('temporary');
                await vi.advanceTimersByTimeAsync(120_000);
                expect(sentInputs()).toHaveLength(2);

                backend.on('SendChatV2Message', () => REPLAYED);
                expect((await transport.sendMessage(draft)).id).toBe('m1');
                expect(sentInputs()[2]?.['sendKey']).toBe(sentInputs()[0]?.['sendKey']);
            });

            it('succeeds with the saved message after a lost connection, although the chat got its id meanwhile', async () => {
                await transport.connect(ME);
                loseFirst(() => REPLAYED);
                // The input must stay what it was, not name the conversation known since.
                const fetchOnce = backend.handlers.get('SendChatV2Message')!;

                backend.on('SendChatV2Message', async (call) => {
                    if (backend.count('SendChatV2Message') === 1) {
                        backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', conversation()));
                        await transport.openConversation({});
                    }

                    return fetchOnce(call);
                });

                expect(await transport.sendMessage(draft)).toMatchObject({ id: 'm1', clientId: 'local-1', delivery: 'sent' });
                expect(sentInputs()).toHaveLength(2);
                expect(sentInputs()[1]).toEqual(sentInputs()[0]);
            });

            it('fails as before when the repeat is refused, since the first may be saved', async () => {
                await transport.connect(ME);
                loseFirst(() => graphqlError('QUOTA_EXCEEDED', 'Too many.'));

                expect(getFailureReason(await transport.sendMessage(draft).catch((caught: unknown) => caught))).toBe('temporary');
                expect(sentInputs()).toHaveLength(2);
            });

            it.each([
                ['another user connected', () => transport.connect({ id: 'user-2', name: 'Bao' })],
                ['the user signed out', async () => transport.disconnect()],
                ['the backend said the session is over', async () => {
                    backend.on('GetChatV2Conversation', () => graphqlError('UNAUTHENTICATED', 'no'));
                    await transport.openConversation({}).catch(() => undefined);
                }],
            ])('is not repeated once %s', async (_name, change) => {
                await transport.connect(ME);
                backend.on('SendChatV2Message', async () => {
                    await change();
                    throw new TypeError('Failed to fetch');
                });

                await expect(transport.sendMessage(draft)).rejects.toBeTruthy();
                await flush();
                expect(sentInputs()).toHaveLength(1);
            });

            it.each(['RETRYABLE_DEPENDENCY', 'QUOTA_EXCEEDED', 'STALE_STATE', 'INVALID_INPUT', 'UNAUTHENTICATED'])('is not what an error answer is: %s is not repeated', async (code) => {
                await transport.connect(ME);
                backend.on('SendChatV2Message', () => graphqlError(code, 'no'));

                await expect(transport.sendMessage(draft)).rejects.toBeTruthy();
                expect(sentInputs()).toHaveLength(1);
            });

            it('is not what a proxy\'s error page is: that is not repeated', async () => {
                await transport.connect(ME);
                const { fetch: answer } = backend;

                backend.on('SendChatV2Message', () => REPLAYED);
                transport.disconnect();
                transport = new ChatV2Transport({
                    graphqlUrl: `${API}/graphql`,
                    graphqlWsUrl: 'ws://api.test/graphql',
                    apiOrigin: API,
                    createWsClient: ws.create,
                    fetch: async (input, init) => {
                        const response = await answer(input, init);

                        return String(init?.body).includes('SendChatV2Message') ? new Response('<html>Bad gateway</html>', { status: 502 }) : response;
                    },
                });
                await transport.connect(ME);

                expect(getFailureReason(await transport.sendMessage(draft).catch((caught: unknown) => caught))).toBe('temporary');
                expect(sentInputs()).toHaveLength(1);
            });
        });

        it('tries a read again when it gets no answer within the time limit', async () => {
            const conversationHandler = backend.handlers.get('GetChatV2Conversation')!;
            let silent = 1;

            backend.on('GetChatV2Conversation', call => (silent-- > 0 ? new Promise<never>(() => undefined) : conversationHandler(call)));
            vi.useFakeTimers();

            const connecting = transport.connect(ME);

            await vi.advanceTimersByTimeAsync(29_999);
            expect(backend.count('GetChatV2Conversation')).toBe(1);
            await vi.advanceTimersByTimeAsync(1);
            await connecting;

            expect(backend.count('GetChatV2Conversation')).toBe(2);
        });

        it('takes image limits from the backend media policy', async () => {
            await transport.connect(ME);

            expect(transport.capabilities.imageMimeTypes).toEqual(['image/jpeg', 'image/png']);
            expect(transport.capabilities.maxAttachmentBytes).toBe(4 * 1024 * 1024);
            expect(transport.capabilities.maxAttachmentsPerMessage).toBe(3);
            expect(transport.capabilities.maxImageEdge).toBe(3000);
            expect(transport.capabilities.maxImagePixels).toBe(9_000_000);
            expect(transport.capabilities.reactions).toBe(false);
        });

        it('falls back to the Chat v2 image limits when the backend gives none', async () => {
            backend.on('GetChatV2MediaCapabilities', () => ok('chatV2MediaCapabilities', {
                uploadAvailable: true,
                formats: ['JPEG'],
                maxAttachments: 3,
                maxBytes: 4 * 1024 * 1024,
                maxEdge: 0,
                maxPixels: 0,
            }));

            await transport.connect(ME);

            expect(transport.capabilities.maxImageEdge).toBe(4096);
            expect(transport.capabilities.maxImagePixels).toBe(16_000_000);
        });

        it('turns images off when uploads are unavailable', async () => {
            backend.on('GetChatV2MediaCapabilities', () => ok('chatV2MediaCapabilities', {
                uploadAvailable: false,
                formats: ['JPEG'],
                maxAttachments: 3,
                maxBytes: 1,
                maxEdge: 4096,
                maxPixels: 16_000_000,
            }));

            await transport.connect(ME);

            expect(transport.capabilities.images).toBe(false);
        });

        it('sends every request with cookies and primary consistency, and marks only writes for the write route', async () => {
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', { kind: 'CREATED', conversationId: REMOTE_ID, messageId: 'm1', sequence: 's1', sentAt: '2026-11-27T03:00:00.000Z' }));
            await transport.connect(ME);
            await transport.sendMessage({ clientId: 'local-1', conversationId: `GENERAL-${ME.id}`, kind: 'text', text: 'hi' });

            const read = backend.last('GetChatV2Conversation');
            const write = backend.last('SendChatV2Message');

            expect(read.credentials).toBe('include');
            expect(read.headers['X-Chat-Consistency']).toBe('primary');
            expect(read.headers['X-Chat-Route']).toBeUndefined();
            expect(write.headers['X-Chat-Route']).toBe('write');
        });
    });

    describe('conversations', () => {
        it('opens an Order by scope and keeps the UI id stable', async () => {
            await transport.connect(ME);

            const opened = await transport.openConversation({ orderId: 'o-9', orderCode: 'CNL-9' });

            expect(opened).toMatchObject({ id: 'ORDER-o-9', kind: 'order', title: 'CNL-9', orderCode: 'CNL-9', unreadCount: 0 });
            expect(backend.last('GetChatV2Conversation').variables.input).toEqual({ audience: 'CUSTOMER', channel: 'ORDER', orderId: 'o-9' });
        });

        it('falls back from followers capabilities to 1D then 1C and omits followerNames/following on older backends', async () => {
            backend.on('GetChatV2Capabilities', () => ok('chatV2Capabilities', { reply: true, reactions: true, reactionEmojis: ['👍'] }));
            await transport.connect(ME);

            await transport.openConversation({ orderId: 'o-9', orderCode: 'CNL-9' });

            const capOps = backend.calls.map(call => call.operationName).filter(name => name.startsWith('GetChatV2Capabilities'));
            expect(capOps).toEqual(['GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesWelcomeFallback', 'GetChatV2CapabilitiesWelcomeLines', 'GetChatV2CapabilitiesCustomerId', 'GetChatV2CapabilitiesOrderSearch', 'GetChatV2CapabilitiesFollowers', 'GetChatV2CapabilitiesFull', 'GetChatV2Capabilities']);

            const conversationCalls = backend.answered.filter(call => call.query?.includes('doneThroughSequence'));
            expect(conversationCalls.length).toBeGreaterThan(0);
            expect(conversationCalls.some(call => call.query?.includes('followerNames') || call.query?.includes('following'))).toBe(false);
        });

        it('asks for followerNames and following on customer conversation queries when capabilities.followerNames is true', async () => {
            backend.on('GetChatV2CapabilitiesFollowers', () => ok('chatV2Capabilities', {
                reply: true,
                reactions: true,
                reactionEmojis: ['👍'],
                staffStart: false,
                inboxSearch: false,
                readReceipts: true,
                customerUnread: false,
                followerNames: true,
            }));
            backend.on('GetChatV2ConversationWithReceipts', () => ok('chatV2Conversation', null));

            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-9', orderCode: 'CNL-9' });

            const conversationCalls = backend.answered.filter(call => call.query?.includes('doneThroughSequence'));
            expect(conversationCalls.length).toBeGreaterThan(0);
            expect(conversationCalls.every(call => call.query?.includes('doneThroughSequence followerNames following'))).toBe(true);
        });

        it('ignores customerName for a customer transport', async () => {
            await transport.connect(ME);

            const opened = await transport.openConversation({ orderId: 'o-9', orderCode: 'CNL-9', customerName: 'LeKy' });

            expect(opened.participants[1]?.name).toBe('Support');
        });

        it('carries the backend read mark and capped unread count', async () => {
            backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', conversation({ unreadCount: 100, unreadCountCapped: true })));
            await transport.connect(ME);

            const [general] = await transport.listConversations();

            expect(general).toMatchObject({ unreadCount: 100, unreadCountCapped: true, myLastReadSequence: '01M6J7ZHW00000000000000001' });
        });

        it('maps doneThroughSequence, customer GENERAL followerNames ([] and ordered), and customer ORDER null to undefined', async () => {
            backend.on('GetChatV2Conversation', ({ variables }) => {
                if (variables.input?.['channel'] === 'ORDER') {
                    return ok('chatV2Conversation', conversation({
                        id: 'conv-order-1',
                        channel: 'ORDER',
                        orderId: 'o-9',
                        followerNames: null,
                    }));
                }

                return ok('chatV2Conversation', conversation({
                    doneThroughSequence: '01M6J7ZHW00000000000000005',
                    followerNames: [],
                }));
            });
            await transport.connect(ME);

            const [emptyGeneral] = await transport.listConversations();
            expect(emptyGeneral?.title).toBe('Cnlgaming Support');
            expect(emptyGeneral?.doneThroughSequence).toBe('01M6J7ZHW00000000000000005');
            expect(emptyGeneral?.followerNames).toEqual([]);

            backend.on('GetChatV2Conversation', ({ variables }) => {
                if (variables.input?.['channel'] === 'ORDER') {
                    return ok('chatV2Conversation', conversation({
                        id: 'conv-order-1',
                        channel: 'ORDER',
                        orderId: 'o-9',
                        followerNames: null,
                    }));
                }

                return ok('chatV2Conversation', conversation({
                    doneThroughSequence: '01M6J7ZHW00000000000000005',
                    followerNames: ['B', 'A'],
                }));
            });
            const orderedGeneral = await transport.openConversation({});
            expect(orderedGeneral.followerNames).toEqual(['B', 'A']);

            const orderConv = await transport.openConversation({ orderId: 'o-9', orderCode: 'CNL-9' });
            expect(orderConv.followerNames).toBeUndefined();
        });

        it('has no history before the first message', async () => {
            await transport.connect(ME);

            expect(await transport.listMessages(`GENERAL-${ME.id}`)).toEqual({ messages: [], hasMore: false });
            expect(backend.count('GetChatV2Messages')).toBe(0);
        });
    });

    describe('messages', () => {
        beforeEach(() => {
            backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', conversation()));
        });

        it('maps authors: customer messages are mine, agents keep their names', async () => {
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
                items: [
                    remoteMessage('m1', 's1', { kind: 'CUSTOMER', authorId: 'some-other-id', authorName: null }),
                    remoteMessage('m2', 's2'),
                ],
                nextCursor: null,
            }));
            await transport.connect(ME);

            const { messages } = await transport.listMessages(`GENERAL-${ME.id}`);

            expect(messages.map(message => [message.senderId, message.senderName, message.sequence])).toEqual([
                [ME.id, ME.name, 's1'],
                ['agent-7', 'An', 's2'],
            ]);
        });

        it('turns attachments into protected absolute image URLs', async () => {
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
                items: [remoteMessage('m1', 's1', {
                    body: '',
                    attachments: [{ id: 'att-1', byteSize: 10, format: 'PNG', width: 600, height: 300, mime: 'image/png', originalUrl: '/rest/chat-v2/images/att-1?audience=CUSTOMER' }],
                })],
                nextCursor: null,
            }));
            await transport.connect(ME);

            const [message] = (await transport.listMessages(`GENERAL-${ME.id}`)).messages;

            expect(message?.kind).toBe('image');
            expect(message?.attachments).toEqual([expect.objectContaining({
                id: 'att-1',
                url: `${API}/rest/chat-v2/images/att-1?audience=CUSTOMER`,
                isProtected: true,
                width: 600,
                height: 300,
            })]);
        });

        it('maps available LEGACY_FILE attachments as download-only file items', async () => {
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
                items: [remoteMessage('m1', 's1', {
                    body: '',
                    attachments: [{
                        id: 'file-1',
                        kind: 'LEGACY_FILE',
                        fileName: 'receipt.pdf',
                        available: true,
                        byteSize: 2048,
                        mime: 'application/pdf',
                        originalUrl: '/rest/chat-v2/files/file-1?audience=CUSTOMER',
                    }],
                })],
                nextCursor: null,
            }));
            await transport.connect(ME);

            const [message] = (await transport.listMessages(`GENERAL-${ME.id}`)).messages;

            expect(message?.kind).toBe('file');
            expect(message?.attachment).toEqual(expect.objectContaining({
                id: 'file-1',
                kind: 'file',
                url: `${API}/rest/chat-v2/files/file-1?audience=CUSTOMER`,
                name: 'receipt.pdf',
                size: 2048,
                available: true,
            }));
        });

        it('keeps unavailable LEGACY_FILE attachments and falls back when fileName or byteSize is null', async () => {
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
                items: [remoteMessage('m1', 's1', {
                    body: '',
                    attachments: [
                        { id: 'img-null', kind: 'IMAGE', originalUrl: null },
                        { id: 'file-missing', kind: 'LEGACY_FILE', fileName: null, available: false, byteSize: null, originalUrl: null },
                    ],
                })],
                nextCursor: null,
            }));
            await transport.connect(ME);

            const [message] = (await transport.listMessages(`GENERAL-${ME.id}`)).messages;

            expect(message?.kind).toBe('file');
            expect(message?.attachments).toEqual([expect.objectContaining({
                id: 'file-missing',
                kind: 'file',
                url: '',
                name: 'File',
                size: 0,
                available: false,
            })]);
        });

        it('maps messages mixing images and LEGACY_FILE attachments without dropping either', async () => {
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
                items: [remoteMessage('m1', 's1', {
                    body: 'see attached',
                    attachments: [
                        { id: 'img-1', kind: 'IMAGE', format: 'PNG', byteSize: 100, originalUrl: '/rest/chat-v2/images/img-1?audience=CUSTOMER' },
                        { id: 'file-1', kind: 'LEGACY_FILE', fileName: 'invoice.pdf', available: true, byteSize: 512, originalUrl: '/rest/chat-v2/files/file-1?audience=CUSTOMER' },
                    ],
                })],
                nextCursor: null,
            }));
            await transport.connect(ME);

            const [message] = (await transport.listMessages(`GENERAL-${ME.id}`)).messages;

            expect(message?.kind).toBe('image');
            expect(message?.attachments).toHaveLength(2);
            expect(message?.attachments?.[0]).toMatchObject({ id: 'img-1', url: `${API}/rest/chat-v2/images/img-1?audience=CUSTOMER` });
            expect(message?.attachments?.[1]).toMatchObject({ id: 'file-1', kind: 'file', name: 'invoice.pdf', available: true });
        });

        it('pages back with the server cursor for the oldest loaded message', async () => {
            backend.on('GetChatV2Messages', ({ variables }) => (variables.input?.['cursor']
                ? ok('chatV2Messages', { items: [remoteMessage('m0', 's0')], nextCursor: null })
                : ok('chatV2Messages', { items: [remoteMessage('m1', 's1'), remoteMessage('m2', 's2')], nextCursor: 'CURSOR-1' })));
            await transport.connect(ME);

            const first = await transport.listMessages(`GENERAL-${ME.id}`, { limit: 200 });
            const older = await transport.listMessages(`GENERAL-${ME.id}`, { beforeId: 'm1' });

            expect(first.hasMore).toBe(true);
            expect(backend.calls.find(call => call.operationName === 'GetChatV2Messages')?.variables.input?.['limit']).toBe(50);
            expect(backend.last('GetChatV2Messages').variables.input?.['cursor']).toBe('CURSOR-1');
            expect(older).toEqual({ messages: [expect.objectContaining({ id: 'm0' })], hasMore: false });
        });

        it('marks read with the message sequence, and skips a message without one', async () => {
            backend.on('MarkChatV2Read', () => ok('markChatV2Read', { lastReadSequence: 's2' }));
            await transport.connect(ME);

            await transport.markRead(`GENERAL-${ME.id}`, { id: 'local', createdAt: '2026-11-27T03:00:00.000Z' });
            expect(backend.count('MarkChatV2Read')).toBe(0);

            await transport.markRead(`GENERAL-${ME.id}`, { id: 'm2', createdAt: '2026-11-27T03:00:00.000Z', sequence: 's2' });
            expect(backend.last('MarkChatV2Read').variables.input).toEqual({ audience: 'CUSTOMER', conversationId: REMOTE_ID, sequence: 's2' });
        });

        it('records the locale of a chat on every view and change, only when the backend advertises welcomeLines', async () => {
            const welcomeCapabilities = () => ok('chatV2Capabilities', {
                reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true,
            });
            let failures = 0;
            backend.on('SetChatV2CustomerLocale', () => (failures-- > 0 ? graphqlError('RETRYABLE_DEPENDENCY', 'Retry.') : ok('setChatV2CustomerLocale', { changed: true })));
            backend.on('GetChatV2ConversationWithReceipts', () => ok('chatV2Conversation', conversation()));
            const withLocale = () => new ChatV2Transport({ graphqlUrl: `${API}/graphql`, graphqlWsUrl: 'ws://x', apiOrigin: API, fetch: backend.fetch, createWsClient: ws.create, sleep: async () => undefined, locale: 'ru' });
            const recorded = () => backend.answered.filter(call => call.operationName === 'SetChatV2CustomerLocale').map(call => call.variables.input);
            const general = `GENERAL-${ME.id}`;

            transport = withLocale();
            await transport.connect(ME);
            await transport.openConversation({});
            transport.watch(general);
            await flush();
            expect(recorded()).toEqual([]);

            backend.on('GetChatV2CapabilitiesWelcomeLines', welcomeCapabilities);
            transport = withLocale();
            await transport.connect(ME);
            await transport.openConversation({});
            await flush();
            expect(recorded()).toEqual([]);

            let release = transport.watch(general);
            await flush();
            expect(recorded()).toEqual([{ conversationId: REMOTE_ID, locale: 'ru' }]);
            release();
            release = transport.watch(general);
            await transport.openConversation({});
            await flush();
            // Shown again: saved again, since another tab may have saved its own language meanwhile.
            expect(recorded()).toEqual([{ conversationId: REMOTE_ID, locale: 'ru' }, { conversationId: REMOTE_ID, locale: 'ru' }]);

            transport.setLocale('sp');
            await flush();
            expect(recorded().at(-1)).toEqual({ conversationId: REMOTE_ID, locale: 'sp' });
            release();
            transport.setLocale('ja');
            await flush();
            expect(recorded()).toHaveLength(3);
            release = transport.watch(general);
            await flush();
            expect(recorded().at(-1)).toEqual({ conversationId: REMOTE_ID, locale: 'ja' });

            // A busy backend is asked again, and the next view saves once more.
            failures = 1;
            transport.setLocale('ko');
            await flush();
            release();
            transport.watch(general);
            await flush();
            expect(recorded().slice(4)).toEqual(Array.from({ length: 3 }, () => ({ conversationId: REMOTE_ID, locale: 'ko' })));
            expect(backend.calls.some(call => call.operationName === 'MarkChatV2Read' || call.operationName === 'SendChatV2Message')).toBe(false);
        });

        it('records the customer last known language without a chat, once per change, only when the backend advertises welcomeLinesFallback', async () => {
            backend.on('SetChatV2CustomerLocale', () => ok('setChatV2CustomerLocale', { changed: true }));
            backend.on('GetChatV2ConversationWithReceipts', () => ok('chatV2Conversation', null));
            const withLocale = () => new ChatV2Transport({ graphqlUrl: `${API}/graphql`, graphqlWsUrl: 'ws://x', apiOrigin: API, fetch: backend.fetch, createWsClient: ws.create, sleep: async () => undefined, locale: 'tr' });
            const customerLevel = () => backend.answered.filter(call => call.operationName === 'SetChatV2CustomerLocale' && !call.variables.input?.['conversationId']).map(call => call.variables.input);

            backend.on('GetChatV2CapabilitiesWelcomeLines', () => ok('chatV2Capabilities', {
                reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true,
            }));
            transport = withLocale();
            await transport.connect(ME);
            await flush();
            expect(customerLevel()).toEqual([]);

            backend.on('GetChatV2CapabilitiesWelcomeFallback', () => ok('chatV2Capabilities', {
                reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true, welcomeLinesFallback: true,
            }));
            transport = withLocale();
            await transport.connect(ME);
            await flush();
            expect(customerLevel()).toEqual([{ locale: 'tr' }]);

            transport.setLocale('tr');
            await flush();
            expect(customerLevel()).toHaveLength(1);

            transport.setLocale('ja');
            await flush();
            expect(customerLevel()).toEqual([{ locale: 'tr' }, { locale: 'ja' }]);
            expect(backend.calls.some(call => call.operationName === 'SetChatV2CustomerLocale' && call.variables.input?.['conversationId'])).toBe(false);
        });

        it('marks read again when the save outcome is unknown, since the same sequence is safe to repeat', async () => {
            let unknown = 1;

            backend.on('MarkChatV2Read', () => (unknown-- > 0
                ? graphqlError('INDETERMINATE_COMMIT', 'The save outcome is unknown. Retry the same key.')
                : ok('markChatV2Read', { lastReadSequence: 's2' })));
            await transport.connect(ME);

            await transport.markRead(`GENERAL-${ME.id}`, { id: 'm2', createdAt: '2026-11-27T03:00:00.000Z', sequence: 's2' });
            expect(backend.count('MarkChatV2Read')).toBe(2);
            expect(backend.last('MarkChatV2Read').variables.input).toEqual({ audience: 'CUSTOMER', conversationId: REMOTE_ID, sequence: 's2' });
        });
    });

    describe('sending', () => {
        it('starts by scope, then uses the returned conversation id, with the client id as the retry key', async () => {
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', { kind: 'CREATED', conversationId: REMOTE_ID, messageId: 'm1', sequence: 's1', sentAt: '2026-11-27T03:00:00.000Z' }));
            await transport.connect(ME);

            const sent = await transport.sendMessage({ clientId: 'local-1', conversationId: `GENERAL-${ME.id}`, kind: 'text', text: 'hello' });

            expect(backend.last('SendChatV2Message').variables.input).toEqual({
                audience: 'CUSTOMER',
                channel: 'GENERAL',
                sendKey: 'local-1',
                text: 'hello',
                attachmentIds: [],
            });
            expect(sent).toMatchObject({ id: 'm1', clientId: 'local-1', conversationId: `GENERAL-${ME.id}`, senderId: ME.id, sequence: 's1', delivery: 'sent' });

            await transport.sendMessage({ clientId: 'local-2', conversationId: `GENERAL-${ME.id}`, kind: 'text', text: 'again' });

            expect(backend.last('SendChatV2Message').variables.input).toMatchObject({ conversationId: REMOTE_ID, sendKey: 'local-2' });
            expect(backend.last('SendChatV2Message').variables.input).not.toHaveProperty('channel');
        });

        it('sends an image by its uploaded attachment id', async () => {
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', { kind: 'CREATED', conversationId: REMOTE_ID, messageId: 'm1', sequence: 's1', sentAt: '2026-11-27T03:00:00.000Z' }));
            await transport.connect(ME);
            await transport.sendMessage({
                clientId: 'local-1',
                conversationId: `GENERAL-${ME.id}`,
                kind: 'image',
                text: '',
                attachment: { id: 'att-1', url: 'x', name: 'a.png', size: 1, mimeType: 'image/png' },
            });

            expect(backend.last('SendChatV2Message').variables.input?.['attachmentIds']).toEqual(['att-1']);
        });

        it('sends text and several images as one message', async () => {
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', { kind: 'CREATED', conversationId: REMOTE_ID, messageId: 'm1', sequence: 's1', sentAt: '2026-11-27T03:00:00.000Z' }));
            await transport.connect(ME);

            const images = ['att-1', 'att-2'].map(id => ({ id, url: '', name: `${id}.jpg`, size: 1, mimeType: 'image/jpeg' }));
            const message = await transport.sendMessage({ clientId: 'local-1', conversationId: `GENERAL-${ME.id}`, kind: 'image', text: 'look', attachments: images });

            expect(backend.last('SendChatV2Message').variables.input).toMatchObject({ text: 'look', attachmentIds: ['att-1', 'att-2'] });
            expect(message.attachments).toHaveLength(2);
        });

        it('explains an unpaid Order', async () => {
            backend.on('SendChatV2Message', () => graphqlError('FORBIDDEN', 'Order chat starts after payment.'));
            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-1' });

            const error = await transport.sendMessage({ clientId: 'local-1', conversationId: 'ORDER-o-1', kind: 'text', text: 'hi' }).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('orderUnpaid');
        });

        it('treats a lost connection as temporary, so the same key can be retried', async () => {
            await transport.connect(ME);
            backend.fetch = async () => {
                throw new TypeError('Failed to fetch');
            };

            const error = await transport.sendMessage({ clientId: 'local-1', conversationId: `GENERAL-${ME.id}`, kind: 'text', text: 'hi' }).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('temporary');
        });

        it('refuses message kinds the API doesn\'t have', async () => {
            await transport.connect(ME);

            const error = await transport.sendMessage({ clientId: 'l', conversationId: `GENERAL-${ME.id}`, kind: 'location', text: '', location: { latitude: 1, longitude: 2 } })
                .catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('invalidInput');
            expect(backend.count('SendChatV2Message')).toBe(0);
        });
    });

    describe('the newest message of a conversation', () => {
        const GENERAL = `GENERAL-${ME.id}`;
        const sentAt = { a: '2026-11-27T03:01:00.000Z', b: '2026-11-27T03:02:00.000Z' };
        const text = (clientId: 'a' | 'b') => ({ clientId, conversationId: GENERAL, kind: 'text' as const, text: clientId });
        const saved = (key: 'a' | 'b', kind: string) => ok('sendChatV2Message', { kind, conversationId: REMOTE_ID, messageId: `m-${key}`, sequence: key === 'a' ? 's1' : 's2', sentAt: sentAt[key] });
        const inList = async () => (await transport.listConversations()).find(item => item.id === GENERAL);

        beforeEach(() => {
            backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', conversation({ latestMessageSequence: 's2', lastMessageAt: sentAt.b, unreadCount: 0 })));
        });

        it('stays when the answer to an older one comes only with its repeat', async () => {
            let loseAnswer = () => {};

            backend.on('SendChatV2Message', ({ variables }) => {
                if (variables.input?.['sendKey'] === 'b') {
                    return saved('b', 'CREATED');
                }

                return backend.calls.filter(call => call.variables.input?.['sendKey'] === 'a').length === 1
                    ? new Promise((_resolve, reject) => {
                            loseAnswer = () => reject(new TypeError('Failed to fetch'));
                        })
                    : saved('a', 'REPLAYED');
            });
            await transport.connect(ME);

            const older = transport.sendMessage(text('a'));

            await transport.sendMessage(text('b'));
            await flush();
            events.length = 0;
            loseAnswer();
            expect((await older).id).toBe('m-a');
            await flush();

            expect(await inList()).toMatchObject({ lastMessage: { id: 'm-b' }, unreadCount: 0, updatedAt: sentAt.b });
            const shown = events.flatMap(event => (event.type === 'conversation' ? [event.conversation] : []));

            expect(shown.length).toBeGreaterThan(0);
            expect(new Set(shown.map(({ lastMessage, updatedAt }) => `${lastMessage?.id} ${updatedAt}`))).toEqual(new Set([`m-b ${sentAt.b}`]));
        });

        it.each([
            ['first page', false],
            ['refetch', true],
        ])('stays when a %s read before it lands after it', async (_name, isRefetch) => {
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', { items: [remoteMessage('m-a', 's1')], nextCursor: null }));
            backend.on('SendChatV2Message', () => saved('b', 'CREATED'));
            await transport.connect(ME);
            if (isRefetch) {
                transport.watch(GENERAL);
                await transport.listMessages(GENERAL);
                await flush();
            }

            const read = holdNext(backend, 'GetChatV2Messages');
            const loading = isRefetch ? ws.signal('MESSAGE') : transport.listMessages(GENERAL);

            await read.arrived;
            await transport.sendMessage(text('b'));
            read.release();
            await loading;
            await flush();

            expect((await inList())?.lastMessage?.id).toBe('m-b');
        });
    });

    describe('sending while the account changes', () => {
        const OTHER = { id: 'user-2', name: 'Bao' };
        const ORDER = 'ORDER-o-9';
        const draft = { clientId: 'local-1', conversationId: ORDER, kind: 'image' as const, text: 'look', attachments: [{ id: 'att-1', url: '', name: 'a.jpg', size: 1, mimeType: 'image/jpeg' }] };
        const threadEvents = () => events.filter(event => event.type === 'message:new' || event.type === 'message:updated' || event.type === 'conversation');

        beforeEach(async () => {
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', { kind: 'CREATED', conversationId: REMOTE_ID, messageId: 'm9', sequence: 's9', sentAt: '2026-11-27T03:00:00.000Z' }));
            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-9' });
        });

        it('P6 an answer that arrives once another user is connected gives them no event and starts no request', async () => {
            const send = holdNext(backend, 'SendChatV2Message');
            const sent = transport.sendMessage(draft).catch(() => undefined);

            await send.arrived;
            transport.disconnect();
            await transport.connect(OTHER);
            await transport.openConversation({ orderId: 'o-9' });
            transport.watch(ORDER);
            await transport.listMessages(ORDER);
            await flush();
            events.length = 0;
            backend.calls.length = 0;

            send.release();
            await sent;
            await flush();

            expect(threadEvents()).toEqual([]);
            expect(backend.calls.map(call => call.operationName)).toEqual([]);
        });

        it('P6 the same user reconnected still gets the message and the conversation', async () => {
            const send = holdNext(backend, 'SendChatV2Message');
            const sent = transport.sendMessage(draft);

            await send.arrived;
            transport.disconnect();
            await transport.connect(ME);
            await flush();
            events.length = 0;
            send.release();

            expect(await sent).toMatchObject({ id: 'm9', clientId: 'local-1', senderId: ME.id, delivery: 'sent' });
            await flush();
            expect(events).toContainEqual({ type: 'conversation', conversation: expect.objectContaining({ id: ORDER }) });
        });

        it('P6b does not repeat a send the backend did not understand once another user is connected', async () => {
            const answer = backend.handlers.get('SendChatV2Message')!;
            let tries = 0;

            backend.on('SendChatV2Message', call => (tries++ === 0 ? graphqlError('GRAPHQL_VALIDATION_FAILED', 'Unknown field.') : answer(call)));

            const send = holdNext(backend, 'SendChatV2Message');
            const sent = transport.sendMessage(draft).catch(() => undefined);

            await send.arrived;
            transport.disconnect();
            await transport.connect(OTHER);
            send.release();
            await sent;
            await flush();

            expect(backend.count('SendChatV2Message')).toBe(1);
        });

        it('F5 a send the backend did not understand asks for nothing more once another user is connected', async () => {
            backend.on('SendChatV2Message', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Unknown field.'));

            const send = holdNext(backend, 'SendChatV2Message');
            const sent = transport.sendMessage(draft).catch(() => undefined);

            await send.arrived;
            transport.disconnect();
            await transport.connect(OTHER);
            await flush();
            backend.calls.length = 0;
            send.release();
            await sent;
            await flush();

            expect(backend.calls.map(call => call.operationName)).toEqual([]);
        });
    });

    describe('image upload', () => {
        beforeEach(() => {
            backend.on('CreateChatV2ImageIntent', () => ok('createChatV2ImageIntent', { id: 'att-1', state: 'UPLOADING' }));
            backend.on('CompleteChatV2ImageUpload', () => ok('completeChatV2ImageUpload', {
                id: 'att-1',
                state: 'READY',
                byteSize: 99,
                format: 'PNG',
                width: 600,
                height: 300,
                mime: 'image/png',
                originalUrl: '/rest/chat-v2/images/att-1?audience=CUSTOMER',
            }));
        });

        it('creates an intent, uploads the bytes, then completes it', async () => {
            const progress: number[] = [];

            await transport.connect(ME);

            const attachment = await transport.uploadAttachment(`GENERAL-${ME.id}`, new File(['x'], 'a.png', { type: 'image/png' }), percent => progress.push(percent));

            expect(backend.last('CreateChatV2ImageIntent').variables.input).toEqual({ audience: 'CUSTOMER', channel: 'GENERAL' });
            expect(uploads[0]?.url).toBe(`${API}/rest/chat-v2/images/att-1?audience=CUSTOMER`);
            expect(backend.last('CompleteChatV2ImageUpload').variables.input).toEqual({ audience: 'CUSTOMER', attachmentId: 'att-1' });
            expect(attachment).toMatchObject({ id: 'att-1', url: `${API}/rest/chat-v2/images/att-1?audience=CUSTOMER`, isProtected: true, size: 99 });
            expect(progress.at(-1)).toBe(100);
        });

        it('retries a busy server on the same intent', async () => {
            uploadResponses = [{ status: 503, retryAfter: 1 }, { status: 204 }];
            await transport.connect(ME);
            await transport.uploadAttachment(`GENERAL-${ME.id}`, new File(['x'], 'a.png', { type: 'image/png' }), () => undefined);

            expect(uploads).toHaveLength(2);
            expect(backend.count('CreateChatV2ImageIntent')).toBe(1);
        });

        it('gives up after three busy answers', async () => {
            uploadResponses = [{ status: 503 }, { status: 503 }, { status: 503 }];
            await transport.connect(ME);

            const error = await transport.uploadAttachment(`GENERAL-${ME.id}`, new File(['x'], 'a.png'), () => undefined).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('temporary');
            expect(backend.count('CompleteChatV2ImageUpload')).toBe(0);
        });

        it('reports an expired intent so the retry starts a fresh one', async () => {
            uploadResponses = [{ status: 409, code: 'UPLOAD_NOT_READY' }];
            await transport.connect(ME);

            const error = await transport.uploadAttachment(`GENERAL-${ME.id}`, new File(['x'], 'a.png'), () => undefined).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('attachmentExpired');
        });

        describe('cancel', () => {
            const CONVERSATION = `GENERAL-${ME.id}`;
            let controller: AbortController;

            function withUpload(options: Pick<ConstructorParameters<typeof ChatV2Transport>[0], 'uploadBytes' | 'sleep'>) {
                transport.disconnect();
                transport = new ChatV2Transport({
                    graphqlUrl: `${API}/graphql`,
                    graphqlWsUrl: 'ws://api.test/graphql',
                    apiOrigin: API,
                    fetch: backend.fetch,
                    createWsClient: ws.create,
                    sleep: async () => undefined,
                    ...options,
                });
            }

            function upload() {
                return transport.uploadAttachment(CONVERSATION, new File(['x'], 'a.png', { type: 'image/png' }), () => undefined, controller.signal)
                    .catch((caught: unknown) => caught);
            }

            beforeEach(() => {
                controller = new AbortController();
                backend.on('DiscardChatV2Image', () => ok('discardChatV2Image', { id: 'att-1', state: 'ABANDONED' }));
            });

            it('before it starts: rejects at once, with no intent made', async () => {
                await transport.connect(ME);
                controller.abort();

                expect(isChatCancelled(await upload())).toBe(true);
                expect(backend.count('CreateChatV2ImageIntent')).toBe(0);
                expect(backend.count('DiscardChatV2Image')).toBe(0);
            });

            it('while the intent is made: lets it finish, then discards it without uploading', async () => {
                backend.on('CreateChatV2ImageIntent', () => {
                    controller.abort();

                    return ok('createChatV2ImageIntent', { id: 'att-1', state: 'UPLOADING' });
                });
                await transport.connect(ME);

                const error = await upload();

                await flush();
                expect(isChatCancelled(error)).toBe(true);
                expect(getFailureReason(error)).toBeUndefined();
                expect(uploads).toHaveLength(0);
                expect(backend.last('DiscardChatV2Image').variables.input).toEqual({ audience: 'CUSTOMER', attachmentId: 'att-1' });
            });

            it('while the bytes upload: aborts the request and discards the intent', async () => {
                let received: AbortSignal | undefined;

                withUpload({
                    uploadBytes: (_url, _file, _onProgress, signal) => {
                        received = signal;

                        return new Promise(() => undefined);
                    },
                });
                await transport.connect(ME);

                const pending = upload();

                await flush();
                controller.abort();

                const error = await pending;

                await flush();
                expect(isChatCancelled(error)).toBe(true);
                expect(received?.aborted).toBe(true);
                expect(backend.count('CompleteChatV2ImageUpload')).toBe(0);
                expect(backend.count('DiscardChatV2Image')).toBe(1);
            });

            it('while the bytes upload: stops waiting even if the upload ignores the signal', async () => {
                withUpload({ uploadBytes: () => new Promise(() => undefined) });
                await transport.connect(ME);

                const pending = upload();

                await flush();
                controller.abort();

                expect(isChatCancelled(await pending)).toBe(true);
            });

            it('while waiting to retry a busy server: stops waiting and tries no more', async () => {
                let attempts = 0;
                let isUploading = false;

                withUpload({
                    uploadBytes: async () => {
                        attempts += 1;

                        return { status: 503, retryAfter: 5 };
                    },
                    // Connecting may wait too; only the wait between upload tries hangs.
                    sleep: async () => {
                        if (isUploading) {
                            await new Promise(() => undefined);
                        }
                    },
                });
                await transport.connect(ME);
                isUploading = true;

                const pending = upload();

                await flush();
                controller.abort();

                const error = await pending;

                await flush();
                expect(isChatCancelled(error)).toBe(true);
                expect(attempts).toBe(1);
                expect(backend.count('DiscardChatV2Image')).toBe(1);
            });

            it('while the upload is completed: lets it finish, then discards the image', async () => {
                backend.on('CompleteChatV2ImageUpload', () => {
                    controller.abort();

                    return ok('completeChatV2ImageUpload', { id: 'att-1', state: 'READY' });
                });
                await transport.connect(ME);

                const error = await upload();

                await flush();
                expect(isChatCancelled(error)).toBe(true);
                expect(backend.count('DiscardChatV2Image')).toBe(1);
            });

            it.each([
                ['is refused', () => graphqlError('STALE_STATE', 'expired')],
                ['gets no answer', () => {
                    throw new TypeError('Failed to fetch');
                }],
            ])('while the upload is completed: is a cancel, not a failure, when that %s', async (_name, answer) => {
                backend.on('CompleteChatV2ImageUpload', () => {
                    controller.abort();

                    return answer();
                });
                await transport.connect(ME);

                const error = await upload();

                await flush();
                expect(isChatCancelled(error)).toBe(true);
                expect(getFailureReason(error)).toBeUndefined();
                expect(backend.count('DiscardChatV2Image')).toBe(1);
            });

            it.each([
                ['the bytes are up', 204],
                ['the server is busy', 503],
            ])('by another user connecting: sends nothing more once %s', async (_name, status) => {
                const waiting: Array<(response: UploadResponse) => void> = [];

                withUpload({ uploadBytes: () => new Promise(resolve => waiting.push(resolve)) });
                await transport.connect(ME);

                const pending = upload();

                await flush();
                transport.disconnect();
                await transport.connect({ id: 'user-2', name: 'Bao' });
                waiting[0]!({ status });
                // Without this a second try would wait for ever.
                await flush();
                waiting[1]?.({ status: 204 });

                const error = await pending;

                await flush();
                expect(isChatCancelled(error)).toBe(true);
                expect(waiting).toHaveLength(1);
                expect(backend.count('CompleteChatV2ImageUpload')).toBe(0);
                expect(backend.count('DiscardChatV2Image')).toBe(0);
            });

            it('by another user connecting while waiting to retry a busy server: sends no more bytes for them', async () => {
                let attempts = 0;
                let isUploading = false;
                let endWait = () => {};

                withUpload({
                    uploadBytes: async () => {
                        attempts += 1;

                        return { status: attempts === 1 ? 503 : 204 };
                    },
                    sleep: async () => {
                        if (isUploading) {
                            await new Promise<void>((resolve) => {
                                endWait = resolve;
                            });
                        }
                    },
                });
                await transport.connect(ME);
                isUploading = true;

                const pending = upload();

                await flush();
                isUploading = false;
                transport.disconnect();
                await transport.connect({ id: 'user-2', name: 'Bao' });
                endWait();

                expect(isChatCancelled(await pending)).toBe(true);
                expect(attempts).toBe(1);
            });

            it('after it finished: discardAttachment gives the image back', async () => {
                await transport.connect(ME);

                const attachment = await transport.uploadAttachment(CONVERSATION, new File(['x'], 'a.png', { type: 'image/png' }), () => undefined, controller.signal);

                controller.abort();
                await transport.discardAttachment(CONVERSATION, attachment.id!);

                expect(backend.count('DiscardChatV2Image')).toBe(1);
                expect(backend.last('DiscardChatV2Image').variables.input).toEqual({ audience: 'CUSTOMER', attachmentId: 'att-1' });
            });

            it('never reports a failed discard', async () => {
                backend.on('DiscardChatV2Image', () => graphqlError('STALE_STATE', 'This image was already sent and cannot be discarded.'));
                await transport.connect(ME);

                await expect(transport.discardAttachment(CONVERSATION, 'att-1')).resolves.toBeUndefined();
            });

            it('aborts the browser request in the default uploader', async () => {
                const requests: Array<{ aborted: boolean; onabort?: () => void }> = [];

                class FakeXhr {
                    upload = {};
                    aborted = false;
                    onabort?: () => void;
                    open() {}
                    setRequestHeader() {}
                    send() {
                        requests.push(this);
                    }

                    abort() {
                        this.aborted = true;
                        this.onabort?.();
                    }
                }

                vi.stubGlobal('XMLHttpRequest', FakeXhr);
                withUpload({});
                try {
                    await transport.connect(ME);

                    const pending = upload();

                    await flush();
                    controller.abort();

                    expect(isChatCancelled(await pending)).toBe(true);
                    expect(requests).toHaveLength(1);
                    expect(requests[0]?.aborted).toBe(true);
                }
                finally {
                    vi.unstubAllGlobals();
                }
            });
        });

        describe('time limit of the default uploader', () => {
            class SilentXhr {
                static last: SilentXhr;
                upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
                aborted = false;
                onabort?: () => void;
                constructor() {
                    SilentXhr.last = this;
                }

                open() {}
                setRequestHeader() {}
                send() {}
                abort() {
                    this.aborted = true;
                    this.onabort?.();
                }

                progress(loaded: number) {
                    this.upload.onprogress?.({ lengthComputable: true, loaded, total: 100 });
                }
            }

            afterEach(() => {
                vi.restoreAllMocks();
                vi.unstubAllGlobals();
            });

            it('fails an upload that stops moving, not a slow one', async () => {
                vi.stubGlobal('XMLHttpRequest', SilentXhr);
                backend.on('DiscardChatV2Image', () => ok('discardChatV2Image', { id: 'att-1', state: 'ABANDONED' }));
                transport.disconnect();
                transport = new ChatV2Transport({
                    graphqlUrl: `${API}/graphql`,
                    graphqlWsUrl: 'ws://api.test/graphql',
                    apiOrigin: API,
                    fetch: backend.fetch,
                    createWsClient: ws.create,
                });
                await transport.connect(ME);
                vi.useFakeTimers();

                const settled = vi.fn();
                const pending = transport.uploadAttachment(`GENERAL-${ME.id}`, new File(['x'], 'a.png'), () => undefined).catch((caught: unknown) => caught);

                void pending.then(settled);
                await vi.advanceTimersByTimeAsync(0);
                for (const loaded of [10, 20, 30]) {
                    await vi.advanceTimersByTimeAsync(59_999);
                    SilentXhr.last.progress(loaded);
                }
                await vi.advanceTimersByTimeAsync(59_999);
                // The same byte count again is no progress.
                SilentXhr.last.progress(30);
                expect(settled).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(1);
                expect(settled).toHaveBeenCalledTimes(1);

                const error = await pending;

                expect(isChatCancelled(error)).toBe(false);
                expect(getFailureReason(error)).toBe('temporary');
                expect(SilentXhr.last.aborted).toBe(true);
                expect(backend.count('DiscardChatV2Image')).toBe(1);
            });

            it('leaves no timer and no abort listener behind when the browser refuses to send', async () => {
                class RefusingXhr extends SilentXhr {
                    override send() {
                        throw new Error('refused');
                    }
                }

                vi.stubGlobal('XMLHttpRequest', RefusingXhr);
                transport.disconnect();
                transport = new ChatV2Transport({ graphqlUrl: `${API}/graphql`, graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: API, fetch: backend.fetch, createWsClient: ws.create });
                await transport.connect(ME);
                vi.useFakeTimers();

                const { signal } = new AbortController();
                const started = vi.spyOn(globalThis, 'setTimeout');
                const cleared = vi.spyOn(globalThis, 'clearTimeout');
                const added = vi.spyOn(signal, 'addEventListener');
                const removed = vi.spyOn(signal, 'removeEventListener');

                await expect(transport.uploadAttachment(`GENERAL-${ME.id}`, new File(['x'], 'a.png'), () => undefined, signal)).rejects.toThrow('refused');

                const idle = started.mock.calls.findIndex(([, ms]) => ms === 60_000);

                expect(idle).toBeGreaterThanOrEqual(0);
                expect(cleared).toHaveBeenCalledWith(started.mock.results[idle]!.value);
                expect(added).toHaveBeenCalled();
                expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(expect.arrayContaining(added.mock.calls.map(([, listener]) => listener)));
            });
        });

        describe('busy retry', () => {
            it('tries three times in all, with growing gaps, then fails and discards the intent', async () => {
                const waits: number[] = [];

                backend.on('DiscardChatV2Image', () => ok('discardChatV2Image', { id: 'att-1', state: 'ABANDONED' }));
                vi.spyOn(Math, 'random').mockReturnValue(0.5);
                transport.disconnect();
                transport = new ChatV2Transport({
                    graphqlUrl: `${API}/graphql`,
                    graphqlWsUrl: 'ws://api.test/graphql',
                    apiOrigin: API,
                    fetch: backend.fetch,
                    createWsClient: ws.create,
                    uploadBytes: async (url, file) => {
                        uploads.push({ url, file });

                        return { status: 503 };
                    },
                    sleep: async (ms) => {
                        waits.push(ms);
                    },
                });
                await transport.connect(ME);
                waits.length = 0;

                const error = await transport.uploadAttachment(`GENERAL-${ME.id}`, new File(['x'], 'a.png'), () => undefined).catch((caught: unknown) => caught);

                await flush();
                expect(UPLOAD_ATTEMPTS).toBe(3);
                expect(uploads).toHaveLength(3);
                expect(waits).toEqual([750, 1500]);
                expect(getFailureReason(error)).toBe('temporary');
                expect(isChatCancelled(error)).toBe(false);
                expect(backend.count('DiscardChatV2Image')).toBe(1);
                vi.restoreAllMocks();
            });

            it('waits at least Retry-After, and longer for each later try', () => {
                expect(uploadRetryWait(1, 3, () => 0)).toBe(3000);
                expect(uploadRetryWait(1, undefined, () => 0)).toBe(500);
                expect(uploadRetryWait(1, undefined, () => 1)).toBe(1000);
                expect(uploadRetryWait(2, undefined, () => 0)).toBe(1000);
                expect(uploadRetryWait(2, undefined, () => 1)).toBe(2000);
                // Jitter never makes a later gap shorter than the earlier one.
                expect(uploadRetryWait(2, undefined, () => 0)).toBeGreaterThanOrEqual(uploadRetryWait(1, undefined, () => 1));
                expect(uploadRetryWait(20, 600, () => 1)).toBe(30_000);
            });
        });

        it('reads a protected image with the login cookie', async () => {
            await transport.connect(ME);

            const blob = await transport.loadAttachment(`${API}/rest/chat-v2/images/att-1?audience=CUSTOMER`);

            expect(blob.size).toBe('image-bytes'.length);
            expect(backend.assetReads).toEqual([{ url: `${API}/rest/chat-v2/images/att-1?audience=CUSTOMER`, init: { credentials: 'include' } }]);
        });
    });

    describe('live updates', () => {
        let page: ReturnType<typeof remoteMessage>[];

        beforeEach(() => {
            page = [remoteMessage('m1', 's1')];
            backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', conversation()));
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', { items: page, nextCursor: null }));
        });

        it('listens only while the conversation is watched, with the customer audience', async () => {
            await transport.connect(ME);

            const release = transport.watch(`GENERAL-${ME.id}`);

            expect(ws.options?.connectionParams).toEqual({ chatV2Audience: 'CUSTOMER' });
            expect(ws.active).toHaveLength(1);
            expect(ws.active[0]?.payload.variables).toEqual({ input: { audience: 'CUSTOMER', conversationId: REMOTE_ID } });

            release();
            expect(ws.active).toHaveLength(0);
        });

        it('treats the thread\'s first page as history, then announces only new messages', async () => {
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            ws.signal('LISTENER_READY');
            await flush();
            // Nothing to compare with before the thread has loaded, so no message refetch yet.
            expect(backend.count('GetChatV2Messages')).toBe(0);

            await transport.listMessages(`GENERAL-${ME.id}`);
            await flush();
            expect(events.filter(event => event.type === 'message:new')).toEqual([]);
            expect(events).toContainEqual({ type: 'connection', status: 'connected' });

            page = [...page, remoteMessage('m2', 's2')];
            ws.signal('MESSAGE', 's2');
            await flush();

            const announced = events.filter(event => event.type === 'message:new');

            expect(announced).toHaveLength(1);
            expect(announced[0]).toMatchObject({ message: { id: 'm2', conversationId: `GENERAL-${ME.id}` } });
        });

        it('collapses a burst of hints into one refetch plus one follow-up', async () => {
            let release: () => void = () => undefined;

            // A backend before release 1C: no capabilities query, messages without reply and reactions.
            backend.on('GetChatV2Capabilities', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "chatV2Capabilities" on type "Query".'));
            backend.on('GetChatV2Messages', () => {
                return new Promise<unknown>((resolve) => {
                    release = () => resolve(ok('chatV2Messages', { items: page, nextCursor: null }));
                });
            });
            transport = new ChatV2Transport({ graphqlUrl: `${API}/graphql`, graphqlWsUrl: 'ws://x', apiOrigin: API, fetch: backend.fetch, createWsClient: ws.create });
            await transport.connect(ME);
            // The thread's first page; it is the baseline for later refetches.
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', { items: page, nextCursor: null }));
            await transport.listMessages(`GENERAL-${ME.id}`);
            backend.on('GetChatV2Messages', () => {
                return new Promise<unknown>((resolve) => {
                    release = () => resolve(ok('chatV2Messages', { items: page, nextCursor: null }));
                });
            });
            transport.watch(`GENERAL-${ME.id}`);

            ws.signal('LISTENER_READY');
            ws.signal('MESSAGE');
            ws.signal('MESSAGE');
            ws.signal('MESSAGE');
            await flush();
            release();
            await flush();
            release();
            await flush();

            // One for the thread's page, then one refetch plus one follow-up for the burst.
            expect(backend.count('GetChatV2Messages')).toBe(3);
        });

        it('announces a message that arrived between the thread\'s first page and the listener', async () => {
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);
            ws.signal('LISTENER_READY');
            await flush();

            const loading = transport.listMessages(`GENERAL-${ME.id}`);

            page = [...page, remoteMessage('m2', 's2')];
            await loading;
            await flush();

            expect(events.filter(event => event.type === 'message:new').map(event => event.type === 'message:new' && event.message.id)).toEqual(['m2']);
        });

        it('pages back after a long gap, so nothing between the old and new messages is skipped', async () => {
            await transport.connect(ME);
            await transport.listMessages(`GENERAL-${ME.id}`);
            transport.watch(`GENERAL-${ME.id}`);
            backend.on('GetChatV2Messages', ({ variables }) => (variables.input?.['cursor']
                ? ok('chatV2Messages', { items: [remoteMessage('m1', 's1'), remoteMessage('m2', 's2')], nextCursor: 'C2' })
                : ok('chatV2Messages', { items: [remoteMessage('m3', 's3'), remoteMessage('m4', 's4')], nextCursor: 'C1' })));

            ws.signal('MESSAGE');
            await flush();

            expect(events.filter(event => event.type === 'message:new').map(event => event.type === 'message:new' && event.message.id)).toEqual(['m2', 'm3', 'm4']);
            expect(backend.count('GetChatV2Messages')).toBe(3);
        });

        it('fails, rather than reporting the end of history, when paging from a message it has no cursor for', async () => {
            await transport.connect(ME);

            const error = await transport.listMessages(`GENERAL-${ME.id}`, { beforeId: 'local-1' }).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('temporary');
        });

        it('retries once when a subscription both errors and completes', async () => {
            vi.useFakeTimers();
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            const [first] = ws.active;

            first!.sink.next({ errors: [{ message: 'busy', extensions: { code: 'QUOTA_EXCEEDED' } }] } as never);
            first!.sink.complete();
            await vi.advanceTimersByTimeAsync(31_000);

            expect(ws.subscriptions).toHaveLength(2);
            expect(ws.active).toHaveLength(1);
        });

        it('replaces "Reconnecting" with a failure when the session ends during a retry', async () => {
            vi.useFakeTimers();
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            ws.active[0]!.sink.error([{ message: 'busy', extensions: { code: 'RETRYABLE_DEPENDENCY' } }]);
            await vi.advanceTimersByTimeAsync(31_000);
            ws.active[0]!.sink.error([{ message: 'no', extensions: { code: 'UNAUTHENTICATED' } }]);

            expect(events.filter(event => event.type === 'connection').at(-1)).toEqual({ type: 'connection', status: 'failed' });
        });

        it('emits no signedOut event for a customer when a request or socket close 4401 fails as signed out', async () => {
            vi.useFakeTimers();
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            backend.on('GetChatV2Conversation', () => graphqlError('UNAUTHENTICATED', 'no'));
            await expect(transport.openConversation({})).rejects.toMatchObject({ reason: 'signedOut' });
            ws.active[0]!.sink.error({ code: 4401, reason: 'Unauthorized' });

            expect(events.filter(event => event.type === 'signedOut')).toEqual([]);
        });

        it('stops for good when the backend refuses the Origin', async () => {
            vi.useFakeTimers();
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            ws.active[0]!.sink.error({ code: 4403, reason: 'Forbidden' });
            await vi.advanceTimersByTimeAsync(60_000);

            expect(ws.subscriptions).toHaveLength(1);
            expect(events.filter(event => event.type === 'connection').at(-1)).toEqual({ type: 'connection', status: 'unavailable' });
        });

        it('starts listening once the first message creates the conversation', async () => {
            backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', null));
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', { kind: 'CREATED', conversationId: REMOTE_ID, messageId: 'm1', sequence: 's1', sentAt: '2026-11-27T03:00:00.000Z' }));
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            expect(ws.active).toHaveLength(0);

            await transport.sendMessage({ clientId: 'local-1', conversationId: `GENERAL-${ME.id}`, kind: 'text', text: 'hi' });

            expect(ws.active).toHaveLength(1);
        });

        it('reconnects after a retryable failure', async () => {
            vi.useFakeTimers();
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            ws.active[0]!.sink.error([{ message: 'busy', extensions: { code: 'RETRYABLE_DEPENDENCY' } }]);

            expect(events).toContainEqual({ type: 'connection', status: 'reconnecting' });

            await vi.advanceTimersByTimeAsync(31_000);

            expect(ws.subscriptions).toHaveLength(2);
        });

        it('checks again what the backend supports once a dropped connection is back', async () => {
            vi.useFakeTimers();
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);
            ws.signal('LISTENER_READY');
            await vi.advanceTimersByTimeAsync(0);
            const probes = () => backend.calls.filter(call => call.operationName === 'GetChatV2CapabilitiesFollowers').length;
            const before = probes();

            ws.active[0]!.sink.error([{ message: 'busy', extensions: { code: 'RETRYABLE_DEPENDENCY' } }]);
            await vi.advanceTimersByTimeAsync(31_000);
            expect(probes()).toBe(before);

            ws.signal('LISTENER_READY');
            await vi.advanceTimersByTimeAsync(0);

            expect(probes()).toBe(before + 1);
        });

        it('stops for good when the session is gone', async () => {
            vi.useFakeTimers();
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            ws.active[0]!.sink.error([{ message: 'no', extensions: { code: 'UNAUTHENTICATED' } }]);
            await vi.advanceTimersByTimeAsync(60_000);

            expect(ws.subscriptions).toHaveLength(1);
        });

        it('doesn\'t retry an Origin the backend refuses', async () => {
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            expect(ws.options?.shouldRetry?.({ code: 4403 } as CloseEvent)).toBe(false);
            expect(ws.options?.shouldRetry?.({ code: 1013 } as CloseEvent)).toBe(true);
        });

        it('closes everything on disconnect and ignores late hints', async () => {
            await transport.connect(ME);
            transport.watch(`GENERAL-${ME.id}`);

            const [subscription] = ws.active;

            transport.disconnect();

            expect(ws.active).toHaveLength(0);
            expect(ws.disposed).toBe(true);

            subscription!.sink.next({ data: { chatV2Updates: { kind: 'MESSAGE', conversationId: REMOTE_ID, sequence: 's9' } } });
            await flush();
            expect(events.filter(event => event.type === 'message:new')).toEqual([]);
        });
    });

    describe('reply and reactions (release 1C)', () => {
        const GENERAL = `GENERAL-${ME.id}`;
        let page: Array<ReturnType<typeof remoteMessage>>;
        let reactions: Array<{ emoji: string; count: number; mine: boolean; names: string[] }>;

        beforeEach(() => {
            backend.on('GetChatV2Capabilities', () => ok('chatV2Capabilities', { reply: true, reactions: true, reactionEmojis: ['👍', '❤️'] }));
            backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', conversation()));
            page = [remoteMessage('m1', 's1', { replyTo: null, reactions: [] })];
            backend.on('GetChatV2MessagesWithReactions', () => ok('chatV2Messages', { items: page, nextCursor: null }));
            reactions = [];
            backend.on('SetChatV2Reaction', (call) => {
                const { emoji, active } = call.variables.input as { emoji: string; active: boolean };

                reactions = active ? [{ emoji, count: 1, mine: true, names: [ME.name] }] : [];

                return ok('setChatV2Reaction', { messageId: 'm1', reactions, consistencyToken: null });
            });
        });

        it('turns reply and reactions on with the server\'s emoji, and reads messages with them', async () => {
            await transport.connect(ME);
            await transport.listMessages(GENERAL);

            expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, reactionEmojis: ['👍', '❤️'] });
            expect(backend.count('GetChatV2MessagesWithReactions')).toBe(1);
            expect(backend.count('GetChatV2Messages')).toBe(0);
        });

        it('keeps them off and reads messages as before on a backend without release 1C', async () => {
            backend.on('GetChatV2Capabilities', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "chatV2Capabilities" on type "Query".'));
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', { items: [remoteMessage('m1', 's1')], nextCursor: null }));

            await transport.connect(ME);
            const { messages } = await transport.listMessages(GENERAL);

            expect(transport.capabilities).toMatchObject({ reply: false, reactions: false });
            expect(backend.count('GetChatV2MessagesWithReactions')).toBe(0);
            expect(messages[0]).toMatchObject({ id: 'm1', reactions: [] });
            expect(messages[0]?.replyTo).toBeUndefined();
        });

        it('reads quotes, removed quotes and reactions', async () => {
            page = [
                remoteMessage('m2', 's2', {
                    replyTo: { messageId: 'm1', available: true, sequence: 's1', authorName: 'Linh', kind: 'CUSTOMER', body: '', attachmentCount: 2 },
                    reactions: [{ emoji: '👍', count: 2, mine: true, names: ['Linh', 'An'] }],
                }),
                remoteMessage('m3', 's3', {
                    replyTo: { messageId: 'gone', available: false, sequence: null, authorName: null, kind: null, body: null, attachmentCount: 0 },
                    reactions: [],
                }),
            ];
            await transport.connect(ME);

            const { messages } = await transport.listMessages(GENERAL);

            expect(messages[0]?.replyTo).toEqual({ messageId: 'm1', senderName: 'Linh', kind: 'image', text: '', available: true, attachmentCount: 2 });
            expect(messages[0]?.reactions).toEqual([{ emoji: '👍', userIds: [], count: 2, mine: true, names: ['Linh', 'An'] }]);
            expect(messages[1]?.replyTo).toMatchObject({ messageId: 'gone', available: false });
        });

        it('sends a reply with the quoted message\'s id and shows the quote', async () => {
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', {
                kind: 'CREATED', conversationId: REMOTE_ID, messageId: 'm9', sequence: 's9', sentAt: '2026-12-06T03:00:00.000Z',
            }));
            await transport.connect(ME);
            await transport.listMessages(GENERAL);

            const sent = await transport.sendMessage({ clientId: 'c1', conversationId: GENERAL, kind: 'text', text: 'Yes, that one.', replyToId: 'm1' });

            expect(backend.last('SendChatV2Message').variables.input).toMatchObject({ replyToMessageId: 'm1', text: 'Yes, that one.' });
            expect(sent.replyTo).toMatchObject({ messageId: 'm1', senderName: 'An', text: 'body m1', available: true });
        });

        it('turns my reaction on, then off, as a routed write', async () => {
            await transport.connect(ME);
            await transport.listMessages(GENERAL);

            const on = await transport.toggleReaction(GENERAL, 'm1', '👍');
            const off = await transport.toggleReaction(GENERAL, 'm1', '👍');

            expect(on.reactions).toEqual([{ emoji: '👍', userIds: [], count: 1, mine: true, names: [ME.name] }]);
            expect(off.reactions).toEqual([]);
            expect(backend.calls.filter(call => call.operationName === 'SetChatV2Reaction').map(call => call.variables.input?.['active'])).toEqual([true, false]);
            expect(backend.last('SetChatV2Reaction').headers['X-Chat-Route']).toBe('write');
            expect(backend.last('SetChatV2Reaction').variables.input).toMatchObject({ audience: 'CUSTOMER', conversationId: REMOTE_ID, messageId: 'm1', emoji: '👍' });
        });

        it('asks a busy backend again with the same value, and forgets a refused reaction', async () => {
            const answer = backend.handlers.get('SetChatV2Reaction')!;
            let busy = 1;

            backend.on('SetChatV2Reaction', call => (busy-- > 0 ? graphqlError('RETRYABLE_DEPENDENCY', 'Busy.') : answer(call)));
            await transport.connect(ME);
            await transport.listMessages(GENERAL);
            await transport.toggleReaction(GENERAL, 'm1', '👍');

            expect(backend.calls.filter(call => call.operationName === 'SetChatV2Reaction').map(call => call.variables.input?.['active'])).toEqual([true, true]);

            backend.on('SetChatV2Reaction', () => graphqlError('QUOTA_EXCEEDED', 'Too many reactions.'));
            const error = await transport.toggleReaction(GENERAL, 'm1', '❤️').catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('rateLimited');
            backend.on('SetChatV2Reaction', answer);
            await transport.toggleReaction(GENERAL, 'm1', '❤️');
            // Not taken as done: the next click asks to turn it on again.
            expect(backend.last('SetChatV2Reaction').variables.input?.['active']).toBe(true);
        });

        it('reloads only the message a MESSAGE_UPDATED hint names', async () => {
            await transport.connect(ME);
            await transport.listMessages(GENERAL);
            transport.watch(GENERAL);
            ws.signal('LISTENER_READY');
            await flush();
            backend.on('GetChatV2MessagesByIds', () => ok('chatV2MessagesByIds', [
                remoteMessage('m1', 's1', { replyTo: null, reactions: [{ emoji: '❤️', count: 1, mine: false, names: ['An'] }] }),
            ]));
            const pageReads = backend.count('GetChatV2MessagesWithReactions');

            expect(ws.active.at(-1)!.payload.query).toContain('messageId');
            ws.active.at(-1)!.sink.next({ data: { chatV2Updates: { kind: 'MESSAGE_UPDATED', conversationId: REMOTE_ID, sequence: null, messageId: 'm1' } } });
            await flush();

            expect(backend.last('GetChatV2MessagesByIds').variables.input).toMatchObject({ conversationId: REMOTE_ID, ids: ['m1'] });
            expect(backend.count('GetChatV2MessagesWithReactions')).toBe(pageReads);
            expect(events).toContainEqual({ type: 'message:updated', message: expect.objectContaining({ id: 'm1', reactions: [expect.objectContaining({ emoji: '❤️', names: ['An'] })] }) });
        });

        it('picks up a reaction whose hint was lost on the next refetch', async () => {
            await transport.connect(ME);
            await transport.listMessages(GENERAL);
            transport.watch(GENERAL);
            ws.signal('LISTENER_READY');
            await flush();
            page = [remoteMessage('m1', 's1', { replyTo: null, reactions: [{ emoji: '👍', count: 1, mine: false, names: ['An'] }] })];

            ws.signal('MESSAGE');
            await flush();

            expect(events).toContainEqual({ type: 'message:updated', message: expect.objectContaining({ id: 'm1', reactions: [expect.objectContaining({ emoji: '👍' })] }) });
            expect(events.some(event => event.type === 'message:new')).toBe(false);
        });

        describe('a reaction read that lands late', () => {
            const withReactions = (list: typeof reactions) => remoteMessage('m1', 's1', { replyTo: null, reactions: list });
            const updates = () => events.filter(event => event.type === 'message:updated');
            let leave: () => void;

            /** The chat is open and a hint has started a read, which saw the reaction `seen`. */
            async function startRead(seen: typeof reactions) {
                await transport.connect(ME);
                leave = transport.watch(GENERAL);
                await transport.listMessages(GENERAL);
                await flush();
                backend.on('GetChatV2MessagesByIds', () => ok('chatV2MessagesByIds', [withReactions(seen)]));

                const read = holdNext(backend, 'GetChatV2MessagesByIds');

                ws.active.at(-1)!.sink.next({ data: { chatV2Updates: { kind: 'MESSAGE_UPDATED', conversationId: REMOTE_ID, sequence: null, messageId: 'm1' } } });
                await read.arrived;

                return read;
            }

            const HEART = [{ emoji: '❤️', count: 1, mine: false, names: ['An'] }];
            const MY_LIKE = [{ emoji: '👍', count: 1, mine: true, names: [ME.name] }];

            it('R1 is not announced when the chat was left and opened again', async () => {
                const read = await startRead(HEART);

                leave();
                transport.watch(GENERAL);
                await transport.listMessages(GENERAL);
                await flush();
                events.length = 0;
                read.release();
                await flush();

                expect(updates()).toEqual([]);
            });

            it('R1 does not replace the copy the new opening loaded', async () => {
                const read = await startRead([]);

                leave();
                transport.watch(GENERAL);
                page = [withReactions(MY_LIKE)];
                await transport.listMessages(GENERAL);
                await flush();
                read.release();
                await flush();
                await transport.toggleReaction(GENERAL, 'm1', '👍');

                // The new opening shows my reaction, so a click takes it off.
                expect(backend.last('SetChatV2Reaction').variables.input?.['active']).toBe(false);
            });

            it('R2 is announced while the chat stays open', async () => {
                const read = await startRead(HEART);

                expect(updates()).toEqual([]);
                read.release();
                await flush();

                expect(updates()).toEqual([{ type: 'message:updated', message: expect.objectContaining({ id: 'm1', reactions: [expect.objectContaining({ emoji: '❤️' })] }) }]);
            });

            it('R3 is not announced when the chat was opened again but has not loaded', async () => {
                const read = await startRead(HEART);

                leave();
                transport.watch(GENERAL);
                await flush();
                events.length = 0;
                read.release();
                await flush();

                expect(updates()).toEqual([]);
            });
        });
    });
});

describe('ChatV2Transport for a customer with release 1D', () => {
    let backend: FakeBackend;
    let ws: FakeWs;
    let events: ChatEvent[];
    let transport: ChatV2Transport;
    let unread: { unreadCount: number; unreadCountCapped: boolean; items: Array<Record<string, unknown>> };

    beforeEach(async () => {
        backend = new FakeBackend();
        ws = new FakeWs();
        events = [];
        unread = { unreadCount: 0, unreadCountCapped: false, items: [] };
        backend.on('GetChatV2CapabilitiesFull', () => ok('chatV2Capabilities', { reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: false, inboxSearch: false, readReceipts: true, customerUnread: true }));
        backend.on('GetChatV2ConversationWithReceipts', () => ok('chatV2Conversation', null));
        backend.on('GetChatV2CustomerUnread', () => ok('chatV2CustomerUnread', unread));
        transport = new ChatV2Transport({ graphqlUrl: `${API}/graphql`, graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: API, fetch: backend.fetch, createWsClient: ws.create, sleep: async () => undefined });
        transport.subscribe(event => events.push(event));
        await transport.connect(ME);
        await flush();
    });

    afterEach(() => transport.disconnect());

    it('stops at release 1D when the followers probe is rejected and never asks for followerNames or following', async () => {
        await transport.openConversation({ orderId: 'o-9', orderCode: 'CNL-9' });

        const capOps = backend.calls.map(call => call.operationName).filter(name => name.startsWith('GetChatV2Capabilities'));
        expect(capOps).toEqual(['GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesWelcomeFallback', 'GetChatV2CapabilitiesWelcomeLines', 'GetChatV2CapabilitiesCustomerId', 'GetChatV2CapabilitiesOrderSearch', 'GetChatV2CapabilitiesFollowers', 'GetChatV2CapabilitiesFull']);

        const conversationCalls = backend.answered.filter(call => call.query?.includes('doneThroughSequence'));
        expect(conversationCalls.length).toBeGreaterThan(0);
        expect(conversationCalls.some(call => /\b(followerNames|following)\b/.test(call.query ?? ''))).toBe(false);
    });

    it('reports unread messages over all chats, also in ones not opened here, and follows live hints', async () => {
        expect(ws.active[0]?.payload.variables).toEqual({ audience: 'CUSTOMER' });
        expect(events).toContainEqual({ type: 'unread', unread: { total: 0, isCapped: false, conversations: [] } });

        unread = { unreadCount: 2, unreadCountCapped: false, items: [{ conversationId: 'conv-order', channel: 'ORDER', orderId: 'o-7', orderCode: 'ORD-7', unreadCount: 2 }] };
        ws.active[0]!.sink.next({ data: { chatV2CustomerInbox: { kind: 'INBOX', conversationId: 'conv-order', sequence: 's1' } } });
        await flush();

        expect(events).toContainEqual({ type: 'unread', unread: { total: 2, isCapped: false, conversations: [{ remoteId: 'conv-order', kind: 'order', orderId: 'o-7', orderCode: 'ORD-7', unreadCount: 2 }] } });
    });

    it('goes live in a chat on screen when support writes first', async () => {
        const key = `GENERAL-${ME.id}`;

        transport.watch(key);
        await transport.listMessages(key);
        backend.on('GetChatV2ConversationWithReceipts', () => ok('chatV2Conversation', conversation()));
        backend.on('GetChatV2MessagesWithReactions', () => ok('chatV2Messages', { items: [remoteMessage('hello', 's1')], nextCursor: null }));
        unread = { unreadCount: 1, unreadCountCapped: false, items: [{ conversationId: REMOTE_ID, channel: 'GENERAL', orderId: null, orderCode: null, unreadCount: 1 }] };
        ws.active[0]!.sink.next({ data: { chatV2CustomerInbox: { kind: 'INBOX', conversationId: REMOTE_ID, sequence: 's1' } } });
        await flush();
        ws.signal('LISTENER_READY');
        await flush();

        expect(events).toContainEqual({ type: 'message:new', message: expect.objectContaining({ id: 'hello', conversationId: key }) });
    });

    it('closes the unread listener on disconnect', () => {
        transport.disconnect();
        expect(ws.active).toHaveLength(0);
    });
});

describe('when the look at what the backend supports fails', () => {
    const NEWEST = 'GetChatV2CapabilitiesSendKey';
    const CHAT = `GENERAL-${ME.id}`;
    const ALL = {
        reply: true,
        reactions: true,
        reactionEmojis: ['👍'],
        staffStart: false,
        inboxSearch: false,
        readReceipts: true,
        customerUnread: true,
        followerNames: false,
        inboxOrderSearch: false,
        customerId: false,
        welcomeLines: true,
        welcomeLinesFallback: true,
        messageSendKey: true,
    };
    const never = () => new Promise<never>(() => undefined);
    const busy = () => graphqlError('RETRYABLE_DEPENDENCY', 'busy');
    let backend: FakeBackend;
    let ws: FakeWs;
    let transport: ChatV2Transport;

    const probes = () => backend.calls.map(call => call.operationName).filter(name => name.startsWith('GetChatV2Capabilities'));
    const isLive = (query: string) => ws.active.some(({ payload }) => payload.query.includes(query));

    beforeEach(() => {
        vi.useFakeTimers();
        backend = new FakeBackend();
        ws = new FakeWs();
        backend.on(NEWEST, () => ok('chatV2Capabilities', ALL));
        // It rejects a field, as `ALL` says, so the first read makes the transport look.
        for (const name of ['GetChatV2Conversation', 'GetChatV2ConversationWithReceipts']) {
            backend.on(name, ({ query }) => (query?.includes('followerNames')
                ? graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "followerNames" on type "T_ChatV2Conversation".')
                : ok('chatV2Conversation', conversation())));
        }
        for (const name of ['GetChatV2Messages', 'GetChatV2MessagesWithReactions']) {
            backend.on(name, () => ok('chatV2Messages', { items: [remoteMessage('m1', 's1')], nextCursor: null }));
        }
        backend.on('GetChatV2CustomerUnread', () => ok('chatV2CustomerUnread', { items: [], unreadCount: 0, unreadCountCapped: false }));
        transport = new ChatV2Transport({
            graphqlUrl: `${API}/graphql`,
            graphqlWsUrl: 'ws://api.test/graphql',
            apiOrigin: API,
            fetch: backend.fetch,
            createWsClient: ws.create,
            sleep: async () => undefined,
        });
    });

    afterEach(() => {
        transport.disconnect();
        vi.useRealTimers();
    });

    it.each([
        // Three tries of 30 seconds.
        ['a time limit', never, 90_000],
        ['a busy backend', busy, 0],
        ['a lost connection', () => {
            throw new TypeError('Failed to fetch');
        }, 0],
    ])('%s: asks no older question, and turns everything on once a later look succeeds', async (_name, failure, duration) => {
        backend.on(NEWEST, failure);

        const connecting = transport.connect(ME);

        await vi.advanceTimersByTimeAsync(duration);
        await connecting;
        expect(probes()).toEqual([NEWEST, NEWEST, NEWEST]);
        expect(transport.capabilities).toMatchObject({ reply: false, reactions: false });
        transport.watch(CHAT);
        await transport.listMessages(CHAT);
        await vi.advanceTimersByTimeAsync(0);
        expect(isLive('ChatV2UpdatesWithMessage')).toBe(false);

        const events: ChatEvent[] = [];

        transport.subscribe(event => events.push(event));
        backend.on(NEWEST, () => ok('chatV2Capabilities', ALL));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, reactionEmojis: ['👍'] });
        // The app sees new capabilities with the next conversation event.
        expect(events.some(event => event.type === 'conversation')).toBe(true);
        expect(backend.count('GetChatV2MessagesWithReactions')).toBe(1);
        expect(backend.count('GetChatV2CustomerUnread')).toBe(1);
        expect(ws.active).toHaveLength(2);
        expect(isLive('ChatV2UpdatesWithMessage')).toBe(true);
        expect(isLive('ChatV2CustomerInboxUpdates')).toBe(true);
    });

    it('keeps what is known when the same user connects again, and when a dropped connection is back', async () => {
        await transport.connect(ME);
        transport.watch(CHAT);
        ws.active.forEach(({ sink }) => sink.next({ data: { chatV2Updates: { kind: 'LISTENER_READY' } } }));
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.capabilities.reply).toBe(true);

        backend.on(NEWEST, busy);
        transport.disconnect();
        await transport.connect(ME);
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true });

        ws.active[0]!.sink.next({ data: { chatV2Updates: { kind: 'LISTENER_READY' } } });
        await vi.advanceTimersByTimeAsync(0);
        ws.active[0]!.sink.next({ data: { chatV2Updates: { kind: 'LISTENER_READY' } } });
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.capabilities).toMatchObject({ reply: true, reactions: true });
        expect(new Set(probes())).toEqual(new Set([NEWEST]));
    });

    it('looks again three times by itself, then when a dropped connection is back', async () => {
        backend.on(NEWEST, busy);
        await transport.connect(ME);
        transport.watch(CHAT);
        ws.signal('LISTENER_READY');
        await vi.advanceTimersByTimeAsync(3_600_000);
        // Four looks of three tries each.
        expect(probes()).toEqual(Array.from({ length: 12 }, () => NEWEST));

        backend.on(NEWEST, () => ok('chatV2Capabilities', ALL));
        ws.signal('LISTENER_READY');
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.capabilities.reply).toBe(true);
        expect(ws.active).toHaveLength(2);
    });

    it.each([
        ['a disconnect', undefined],
        ['the same user connects again', ME],
        ['another user connects', { id: 'user-2', name: 'Bao' }],
    ])('looks for nothing after %s when a read from before is not understood', async (_name, next) => {
        await transport.connect(ME);
        backend.on('GetChatV2MessagesWithReactions', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Unknown field.'));

        const read = holdNext(backend, 'GetChatV2MessagesWithReactions');
        const loading = transport.listMessages(CHAT).catch((caught: unknown) => caught);

        await read.arrived;
        transport.disconnect();
        if (next) {
            await transport.connect(next);
        }
        await vi.advanceTimersByTimeAsync(0);
        backend.calls.length = 0;
        backend.on(NEWEST, busy);
        read.release();

        expect(await loading).toBeInstanceOf(Error);
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(probes()).toEqual([]);
    });

    it('looks for nothing when a subscription is ready again only after a disconnect', async () => {
        await transport.connect(ME);
        transport.watch(CHAT);

        const { sink } = ws.active.at(-1)!;
        const ready = () => sink.next({ data: { chatV2Updates: { kind: 'LISTENER_READY' } } });

        ready();
        await vi.advanceTimersByTimeAsync(0);
        transport.disconnect();
        backend.calls.length = 0;
        ready();
        await vi.advanceTimersByTimeAsync(0);

        expect(backend.calls).toEqual([]);
    });

    it('stops looking after a disconnect', async () => {
        backend.on(NEWEST, busy);
        await transport.connect(ME);
        transport.disconnect();
        await vi.advanceTimersByTimeAsync(3_600_000);

        expect(probes()).toEqual([NEWEST, NEWEST, NEWEST]);
    });
});

describe('ChatV2Transport for staff', () => {
    let backend: FakeBackend;
    let ws: FakeWs;
    let events: ChatEvent[];
    let transport: ChatV2Transport;
    let inbox: Array<ReturnType<typeof conversation>>;

    function createStaffTransport(extra: Partial<ConstructorParameters<typeof ChatV2Transport>[0]> = {}) {
        transport = new ChatV2Transport({
            audience: 'STAFF',
            graphqlUrl: `${API}/graphql`,
            graphqlWsUrl: 'ws://api.test/graphql',
            apiOrigin: API,
            fetch: backend.fetch,
            createWsClient: ws.create,
            uploadBytes: async () => ({ status: 204 }),
            sleep: async () => undefined,
            ...extra,
        });
        transport.subscribe(event => events.push(event));
    }

    beforeEach(() => {
        backend = new FakeBackend();
        ws = new FakeWs();
        events = [];
        inbox = [
            conversation({ id: 'conv-general', unreadCount: 2 }),
            conversation({ id: 'conv-order', channel: 'ORDER', orderId: 'o-7' }),
        ];
        backend.on('GetChatV2Conversations', () => ok('chatV2Conversations', { items: inbox, nextCursor: null }));
        backend.on('GetChatV2Conversation', ({ variables }) => ok('chatV2Conversation', inbox.find(item => item.id === variables.input?.['conversationId']) ?? null));
        backend.on('GetChatV2StaffConversation', () => ok('chatV2StaffConversation', null));
        backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
            items: [remoteMessage('m1', 's1'), remoteMessage('m2', 's2', { kind: 'CUSTOMER', authorId: 'cust-1', authorName: null })],
            nextCursor: null,
        }));
        createStaffTransport();
    });

    afterEach(() => {
        transport.disconnect();
    });

    it('loads the shared inbox on connect and listens to it with the staff audience', async () => {
        await transport.connect(ME);

        const list = await transport.listConversations();

        expect(list.map(item => [item.id, item.kind, item.title, item.unreadCount])).toEqual([
            ['GENERAL-conv-general', 'general', 'Customer', 2],
            ['ORDER-o-7', 'order', 'o-7', 1],
        ]);
        expect(backend.last('GetChatV2Conversations').variables.input).toEqual({ audience: 'STAFF', filter: 'ALL', limit: 50 });
        expect(ws.options?.connectionParams).toEqual({ chatV2Audience: 'STAFF' });
        expect(ws.active[0]?.payload.variables).toEqual({ audience: 'STAFF' });
        expect(backend.last('GetChatV2MediaCapabilities').variables.input).toEqual({ audience: 'STAFF', conversationId: 'conv-general' });
    });

    it('refetches the inbox on a hint', async () => {
        await transport.connect(ME);
        inbox = [conversation({ id: 'conv-new', unreadCount: 1 }), ...inbox];

        ws.active[0]!.sink.next({ data: { chatV2Inbox: { kind: 'INBOX', conversationId: 'conv-new', sequence: 's9' } } });
        await flush();

        expect(events).toContainEqual({ type: 'conversation', conversation: expect.objectContaining({ id: 'GENERAL-conv-new', unreadCount: 1 }) });
    });

    it('shows a teammate\'s message as theirs on my side, and keeps the customer\'s name', async () => {
        backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
            items: [
                remoteMessage('m1', 's1'),
                remoteMessage('m2', 's2', { kind: 'CUSTOMER', authorId: 'cust-1', authorName: null }),
                remoteMessage('m3', 's3', { authorId: ME.id, authorName: null }),
                remoteMessage('m4', 's4', { authorId: 'agent-9', authorName: null }),
            ],
            nextCursor: null,
        }));
        await transport.connect(ME);

        const { messages } = await transport.listMessages('GENERAL-conv-general');

        expect(messages.map(message => [message.senderId, message.senderName, message.fromMySide])).toEqual([
            ['agent-7', 'An', true],
            ['cust-1', 'Customer', undefined],
            [ME.id, ME.name, undefined],
            ['agent-9', 'Agent', true],
        ]);
        // A teammate's name never replaces the customer's in the header.
        expect((await transport.listConversations()).find(item => item.id === 'GENERAL-conv-general')?.participants.map(user => user.name)).toEqual([ME.name, 'Customer']);
        expect(backend.last('GetChatV2Messages').variables.input).toMatchObject({ audience: 'STAFF', conversationId: 'conv-general' });
    });

    it('tells my staff messages from the ones I wrote as a customer with the same account id', async () => {
        backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
            items: [
                remoteMessage('m1', 's1', { kind: 'CUSTOMER', authorId: ME.id, authorName: 'Me as buyer' }),
                remoteMessage('m2', 's2', { authorId: ME.id }),
            ],
            nextCursor: null,
        }));
        await transport.connect(ME);

        const { messages } = await transport.listMessages('GENERAL-conv-general');

        expect(messages.map(message => [message.senderId === ME.id, message.fromMySide, message.senderRole])).toEqual([
            [false, undefined, 'customer'],
            [true, undefined, 'staff'],
        ]);
    });

    it('shows each inbox row\'s newest message and the customer\'s name, read again only after a change', async () => {
        backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
            items: [remoteMessage('m1', 's1'), remoteMessage('m2', 's2', { kind: 'CUSTOMER', authorId: 'cust-1', authorName: 'Vinh Hi' })],
            nextCursor: null,
        }));
        await transport.connect(ME);
        await flush();

        const general = (await transport.listConversations()).find(item => item.id === 'GENERAL-conv-general');

        expect(general?.lastMessage?.id).toBe('m2');
        expect(general?.title).toBe('Vinh Hi');
        expect(general?.participants.map(participant => participant.name)).toEqual([ME.name, 'Vinh Hi']);
        expect(backend.count('GetChatV2Messages')).toBe(2);
        expect(backend.last('GetChatV2Messages').variables.input).toMatchObject({ audience: 'STAFF', limit: 5 });

        // A hint with nothing new in either conversation reads no messages.
        ws.active[0]!.sink.next({ data: { chatV2Inbox: { kind: 'INBOX', conversationId: 'conv-general', sequence: 's2' } } });
        await flush();
        expect(backend.count('GetChatV2Messages')).toBe(2);

        inbox = [conversation({ id: 'conv-general', unreadCount: 3, latestMessageSequence: 's3' }), inbox[1]!];
        ws.active[0]!.sink.next({ data: { chatV2Inbox: { kind: 'INBOX', conversationId: 'conv-general', sequence: 's3' } } });
        await flush();
        expect(backend.count('GetChatV2Messages')).toBe(3);
    });

    it('keeps the newest name when an older page is read later', async () => {
        backend.on('GetChatV2Messages', ({ variables }) => ok('chatV2Messages', {
            items: variables.input?.['cursor']
                ? [remoteMessage('m0', 's0', { kind: 'CUSTOMER', authorId: 'cust-1', authorName: 'Old Name' })]
                : [remoteMessage('m2', 's2', { kind: 'CUSTOMER', authorId: 'cust-1', authorName: 'New Name' })],
            nextCursor: variables.input?.['cursor'] ? null : 'older',
        }));
        await transport.connect(ME);
        await flush();
        await transport.listMessages('GENERAL-conv-general', { beforeId: 'm2' });

        const general = (await transport.listConversations()).find(item => item.id === 'GENERAL-conv-general');

        expect(general?.participants[1]?.name).toBe('New Name');
    });

    it('opens a conversation by its backend id, and files an Order chat under its Order', async () => {
        await transport.connect(ME);

        const opened = await transport.openConversation({ conversationId: 'conv-order' });

        expect(opened).toMatchObject({ id: 'ORDER-o-7', kind: 'order' });
    });

    it('refuses to open a general chat without an id, since staff have none of their own', async () => {
        await transport.connect(ME);

        const error = await transport.openConversation({}).catch((caught: unknown) => caught);

        expect(getFailureReason(error)).toBe('invalidInput');
    });

    it('sends and uploads with the staff audience', async () => {
        const uploads: string[] = [];

        createStaffTransport({
            uploadBytes: async (url) => {
                uploads.push(url);

                return { status: 204 };
            },
        });
        backend.on('SendChatV2Message', () => ok('sendChatV2Message', { kind: 'CREATED', conversationId: 'conv-general', messageId: 'm9', sequence: 's9', sentAt: '2026-11-27T03:00:00.000Z' }));
        backend.on('CreateChatV2ImageIntent', () => ok('createChatV2ImageIntent', { id: 'att-1', state: 'UPLOADING' }));
        backend.on('CompleteChatV2ImageUpload', () => ok('completeChatV2ImageUpload', { id: 'att-1', state: 'READY', originalUrl: '/rest/chat-v2/images/att-1?audience=STAFF' }));
        await transport.connect(ME);

        await transport.sendMessage({ clientId: 'local-1', conversationId: 'GENERAL-conv-general', kind: 'text', text: 'hi' });
        await transport.uploadAttachment('GENERAL-conv-general', new File(['x'], 'a.png', { type: 'image/png' }), () => undefined);

        expect(backend.last('SendChatV2Message').variables.input).toMatchObject({ audience: 'STAFF', conversationId: 'conv-general' });
        expect(uploads).toEqual([`${API}/rest/chat-v2/images/att-1?audience=STAFF`]);
    });

    it('opens an Order chat via chatV2StaffConversation without scanning the inbox', async () => {
        const orderChat = conversation({ id: 'conv-old-order', channel: 'ORDER', orderId: 'o-1' });

        backend.on('GetChatV2StaffConversation', ({ variables }) => {
            expect(variables.input).toEqual({ audience: 'STAFF', channel: 'ORDER', orderId: 'o-1' });

            return ok('chatV2StaffConversation', orderChat);
        });
        await transport.connect(ME);
        const inboxCallsBefore = backend.count('GetChatV2Conversations');

        const opened = await transport.openConversation({ orderId: 'o-1', orderCode: 'ORD-1' });

        expect(opened).toMatchObject({ id: 'ORDER-o-1', kind: 'order', remoteId: 'conv-old-order', orderId: 'o-1', orderCode: 'ORD-1' });
        expect(backend.count('GetChatV2Conversations')).toBe(inboxCallsBefore);
    });

    it('uses customerName on chatV2StaffConversation only when the server has none', async () => {
        backend.on('GetChatV2StaffConversation', ({ variables }) => ok('chatV2StaffConversation', variables.input?.['orderId'] === 'o-named'
            ? conversation({ id: 'conv-named', channel: 'ORDER', orderId: 'o-named', customerName: 'Server Name' })
            : conversation({ id: 'conv-unnamed', channel: 'ORDER', orderId: 'o-unnamed' })));
        await transport.connect(ME);

        const unnamed = await transport.openConversation({ orderId: 'o-unnamed', orderCode: 'ORD-1', customerName: 'LeKy' });
        const named = await transport.openConversation({ orderId: 'o-named', orderCode: 'ORD-2', customerName: 'LeKy' });

        expect(unnamed.participants[1]?.name).toBe('LeKy');
        expect(named.participants[1]?.name).toBe('Server Name');
    });

    it('opens a customer general chat via chatV2StaffConversation with channel GENERAL', async () => {
        const generalChat = conversation({ id: 'conv-cust-42', channel: 'GENERAL' });

        backend.on('GetChatV2StaffConversation', ({ variables }) => {
            expect(variables.input).toEqual({ audience: 'STAFF', channel: 'GENERAL', customerId: 'cust-42' });

            return ok('chatV2StaffConversation', generalChat);
        });
        await transport.connect(ME);

        const opened = await transport.openConversation({ customerId: 'cust-42' });

        expect(opened).toMatchObject({ id: 'GENERAL-conv-cust-42', kind: 'general', remoteId: 'conv-cust-42' });
    });

    it('says a chat has not started when chatV2StaffConversation returns null', async () => {
        await transport.connect(ME);

        const orderError = await transport.openConversation({ orderId: 'o-none' }).catch((caught: unknown) => caught);
        const customerError = await transport.openConversation({ customerId: 'cust-none' }).catch((caught: unknown) => caught);

        expect(getFailureReason(orderError)).toBe('notStarted');
        expect(getFailureReason(customerError)).toBe('notStarted');
    });

    it('passes trimmed search to chatV2Conversations and skips search when empty or whitespace', async () => {
        await transport.connect(ME);
        const callsBefore = backend.count('GetChatV2Conversations');

        await transport.listConversations({ search: '' });
        await transport.listConversations({ search: '   ' });
        expect(backend.count('GetChatV2Conversations')).toBe(callsBefore);

        const matched = conversation({ id: 'conv-match', channel: 'ORDER', orderId: 'o-99' });

        backend.on('GetChatV2Conversations', () => ok('chatV2Conversations', { items: [matched], nextCursor: null }));
        const results = await transport.listConversations({ search: '  CNL-99  ' });

        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({ id: 'ORDER-o-99', remoteId: 'conv-match' });
        expect(backend.last('GetChatV2Conversations').variables.input).toEqual({
            audience: 'STAFF',
            filter: 'ALL',
            limit: 50,
            search: 'CNL-99',
        });

        await transport.listConversations({ search: 'x'.repeat(255) });
        expect(backend.last('GetChatV2Conversations').variables.input?.['search']).toBe('x'.repeat(254));
    });

    describe('with release 1D', () => {
        const FULL = { reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: true };
        let started: ReturnType<typeof conversation> | null;

        beforeEach(() => {
            started = null;
            backend.on('GetChatV2CapabilitiesFull', () => ok('chatV2Capabilities', FULL));
            backend.on('GetChatV2MessagesWithReactions', () => ok('chatV2Messages', { items: [], nextCursor: null }));
            backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: inbox, nextCursor: null }));
            backend.on('GetChatV2ConversationWithReceipts', ({ variables }) => ok('chatV2Conversation', variables.input?.['orderId']
                ? started
                : [...inbox, started].find(item => item?.id === variables.input?.['conversationId']) ?? null));
            backend.on('OpenChatV2Conversation', () => {
                started ??= conversation({ id: 'conv-started', channel: 'ORDER', orderId: 'o-new', orderCode: 'ORD-9', customerName: 'Cara', latestMessageSequence: '', lastMessageAt: null, unreadCount: 0 });

                return ok('openChatV2Conversation', started);
            });
            backend.on('SendChatV2Message', () => ok('sendChatV2Message', { kind: 'CREATED', conversationId: 'conv-started', messageId: 'm1', sequence: 's1', sentAt: '2026-12-13T03:00:00.000Z' }));
        });

        it('searches with the release 1D query, so results keep the customer name, order code and read receipt', async () => {
            const matched = conversation({ id: 'conv-match', channel: 'ORDER', orderId: 'o-99', orderCode: 'CNL-99', customerName: 'Dana', peerLastReadSequence: 's3' });

            backend.on('GetChatV2ConversationsWithReceipts', ({ variables }) => ok('chatV2Conversations', {
                items: variables.input?.['search'] ? [matched] : inbox,
                nextCursor: null,
            }));
            await transport.connect(ME);
            const callsBefore = backend.count('GetChatV2Conversations');

            const results = await transport.listConversations({ search: 'CNL-99' });

            expect(backend.count('GetChatV2Conversations')).toBe(callsBefore);
            expect(backend.last('GetChatV2ConversationsWithReceipts').variables.input).toEqual({ audience: 'STAFF', filter: 'ALL', limit: 50, search: 'CNL-99' });
            expect(results).toHaveLength(1);
            expect(results[0]).toMatchObject({ id: 'ORDER-o-99', remoteId: 'conv-match', orderCode: 'CNL-99' });
            expect(results[0]?.participants.map(participant => participant.name)).toContain('Dana');
        });

        it('opens an Order chat nobody has started without creating it, and leaves it out of the inbox', async () => {
            await transport.connect(ME);

            const opened = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORD-9' });

            expect(opened).toMatchObject({ id: 'ORDER-o-new', orderCode: 'ORD-9', notStarted: true });
            expect(opened.remoteId).toBeUndefined();
            expect(await transport.listMessages(opened.id)).toEqual({ messages: [], hasMore: false });
            expect(backend.count('OpenChatV2Conversation')).toBe(0);
            expect((await transport.listConversations()).map(item => item.id)).not.toContain('ORDER-o-new');
            // Finds it by Order directly instead of paging through the inbox.
            expect(backend.answered.filter(call => call.operationName === 'GetChatV2ConversationsWithReceipts')).toHaveLength(1);
        });

        it('uses customerName as the peer name for an unstarted Order chat, and keeps the orderCode as title', async () => {
            await transport.connect(ME);

            const opened = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'LeKy' });

            expect(opened.title).toBe('ORDER-20260910-0001');
            expect(opened.participants[1]?.name).toBe('LeKy');
        });

        it('falls back to Customer when customerName is omitted or empty on an unstarted Order chat', async () => {
            await transport.connect(ME);

            const omitted = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001' });
            const empty = await transport.openConversation({ orderId: 'o-empty', orderCode: 'ORDER-20260910-0002', customerName: '' });

            expect(omitted.participants[1]?.name).toBe('Customer');
            expect(empty.participants[1]?.name).toBe('Customer');
        });

        it('trims customerName and treats a blank one as not given', async () => {
            await transport.connect(ME);

            const padded = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: '  LeKy  ' });
            const blank = await transport.openConversation({ orderId: 'o-blank', orderCode: 'ORDER-20260910-0003', customerName: '   ' });

            expect(padded.participants[1]?.name).toBe('LeKy');
            expect(blank.participants[1]?.name).toBe('Customer');
        });

        it('keeps the prop when the server supplies a blank customerName', async () => {
            await transport.connect(ME);

            started = conversation({ id: 'conv-started', channel: 'ORDER', orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: '  ' });
            const opened = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'LeKy' });

            expect(opened.participants[1]?.name).toBe('LeKy');
        });

        it('uses the latest customerName on each open, and falls back to Customer when it is cleared', async () => {
            await transport.connect(ME);

            const first = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'LeKy' });
            const renamed = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'Le Ky' });
            const cleared = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: '' });

            expect(first.participants[1]?.name).toBe('LeKy');
            expect(renamed.participants[1]?.name).toBe('Le Ky');
            expect(cleared.participants[1]?.name).toBe('Customer');
        });

        it('keeps the server customerName when a later open passes a different or no prop', async () => {
            await transport.connect(ME);

            started = conversation({ id: 'conv-started', channel: 'ORDER', orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'Server Name' });
            const other = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'LeKy' });
            const none = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001' });

            expect(other.participants[1]?.name).toBe('Server Name');
            expect(none.participants[1]?.name).toBe('Server Name');
        });

        it('prefers server customerName over the prop once the server supplies one', async () => {
            await transport.connect(ME);

            const unstarted = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'LeKy' });

            expect(unstarted.participants[1]?.name).toBe('LeKy');

            started = conversation({ id: 'conv-started', channel: 'ORDER', orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'Server Name' });
            const reopened = await transport.openConversation({ orderId: 'o-new', orderCode: 'ORDER-20260910-0001', customerName: 'LeKy' });

            expect(reopened.participants[1]?.name).toBe('Server Name');
        });

        it('creates the conversation when staff send first, then listens to it', async () => {
            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-new' });
            transport.watch('ORDER-o-new');

            await transport.sendMessage({ clientId: 'local-1', conversationId: 'ORDER-o-new', kind: 'text', text: 'Please log in' });

            expect(backend.last('OpenChatV2Conversation').variables.input).toEqual({ audience: 'STAFF', channel: 'ORDER', orderId: 'o-new' });
            expect(backend.last('SendChatV2Message').variables.input).toMatchObject({ audience: 'STAFF', conversationId: 'conv-started' });
            expect(ws.active.some(entry => JSON.stringify(entry.payload.variables).includes('conv-started'))).toBe(true);

            await transport.sendMessage({ clientId: 'local-2', conversationId: 'ORDER-o-new', kind: 'text', text: 'again' });
            expect(backend.count('OpenChatV2Conversation')).toBe(1);
        });

        it.each([
            ['was not understood', 'GRAPHQL_VALIDATION_FAILED'],
            ['failed for a passing reason', 'RETRYABLE_DEPENDENCY'],
        ])('F5 asks for nothing more once another agent is connected and starting the chat for a first send %s', async (_name, code) => {
            backend.on('OpenChatV2Conversation', () => graphqlError(code, 'Refused.'));
            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-9', orderCode: 'CNL-9' });

            const start = holdNext(backend, 'OpenChatV2Conversation');
            const sent = transport.sendMessage({ clientId: 'c1', conversationId: 'ORDER-o-9', kind: 'text', text: 'Hi' }).catch(() => undefined);

            await start.arrived;
            transport.disconnect();
            await transport.connect({ ...ME, id: 'agent-9' });
            await flush();
            backend.calls.length = 0;
            start.release();
            await sent;
            await flush();

            expect(backend.calls.map(call => call.operationName)).toEqual([]);
        });

        it('creates the conversation before the first upload too', async () => {
            backend.on('CreateChatV2ImageIntent', () => ok('createChatV2ImageIntent', { id: 'att-1', state: 'UPLOADING' }));
            backend.on('CompleteChatV2ImageUpload', () => ok('completeChatV2ImageUpload', { id: 'att-1', state: 'READY', originalUrl: '/x' }));
            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-new' });

            await transport.uploadAttachment('ORDER-o-new', new File(['x'], 'a.png', { type: 'image/png' }), () => undefined);

            expect(backend.last('CreateChatV2ImageIntent').variables.input).toEqual({ audience: 'STAFF', conversationId: 'conv-started' });
        });

        it('reports a cancel while the conversation is created for an upload, not why that failed', async () => {
            const controller = new AbortController();

            backend.on('OpenChatV2Conversation', () => {
                controller.abort();

                return graphqlError('STALE_STATE', 'The Order changed.');
            });
            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-new' });

            const error = await transport.uploadAttachment('ORDER-o-new', new File(['x'], 'a.png', { type: 'image/png' }), () => undefined, controller.signal).catch((caught: unknown) => caught);

            expect(isChatCancelled(error)).toBe(true);
            expect(getFailureReason(error)).toBeUndefined();
            expect(backend.count('CreateChatV2ImageIntent')).toBe(0);
        });

        it('explains an unpaid Order on the message, and can retry', async () => {
            backend.on('OpenChatV2Conversation', () => graphqlError('FORBIDDEN', 'Order chat is available after payment.'));
            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-new' });

            const error = await transport.sendMessage({ clientId: 'local-1', conversationId: 'ORDER-o-new', kind: 'text', text: 'x' }).catch((caught: unknown) => caught);

            expect(getFailureReason(error)).toBe('orderUnpaid');
            expect(backend.count('SendChatV2Message')).toBe(0);
        });

        it('shows the customer\'s first message in an Order chat that staff have open', async () => {
            await transport.connect(ME);
            await transport.openConversation({ orderId: 'o-new' });
            transport.watch('ORDER-o-new');
            await transport.listMessages('ORDER-o-new');

            inbox = [conversation({ id: 'conv-started', channel: 'ORDER', orderId: 'o-new', unreadCount: 1 }), ...inbox];
            backend.on('GetChatV2MessagesWithReactions', () => ok('chatV2Messages', { items: [remoteMessage('first', 's1', { kind: 'CUSTOMER', authorId: 'cust-1' })], nextCursor: null }));
            ws.active[0]!.sink.next({ data: { chatV2Inbox: { kind: 'INBOX', conversationId: 'conv-started', sequence: 's1' } } });
            await flush();
            ws.active.at(-1)!.sink.next({ data: { chatV2Updates: { kind: 'LISTENER_READY', conversationId: 'conv-started', sequence: null } } });
            await flush();

            expect(events).toContainEqual({ type: 'message:new', message: expect.objectContaining({ id: 'first', conversationId: 'ORDER-o-new' }) });
        });

        it('never sends search text under 3 characters (the backend minimum)', async () => {
            await transport.connect(ME);
            backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: [], nextCursor: null }));
            const before = backend.count('GetChatV2ConversationsWithReceipts');

            await expect(transport.listConversationPage({ search: ' ab ' })).rejects.toMatchObject({ reason: 'invalidInput' });
            expect(backend.count('GetChatV2ConversationsWithReceipts')).toBe(before);

            await transport.listConversationPage({ search: 'abc' });
            expect(backend.last('GetChatV2ConversationsWithReceipts').variables.input?.['search']).toBe('abc');
        });

        it('searches and pages every conversation, with names, and marks them as outside the inbox', async () => {
            const old = conversation({ id: 'conv-old', channel: 'ORDER', orderId: 'o-old', orderCode: 'ORD-1', customerName: 'Cara', unreadCount: 3 });

            await transport.connect(ME);
            backend.on('GetChatV2ConversationsWithReceipts', ({ variables }) => ok('chatV2Conversations', variables.input?.['search'] ? { items: [old], nextCursor: 'p2' } : { items: inbox, nextCursor: null }));

            const page = await transport.listConversationPage({ search: ' ORD-1 ', kind: 'order' });

            expect(backend.last('GetChatV2ConversationsWithReceipts').variables.input).toEqual({ audience: 'STAFF', filter: 'ALL', limit: 50, channel: 'ORDER', search: 'ORD-1' });
            expect(page.nextCursor).toBe('p2');
            expect(page.conversations[0]).toMatchObject({ id: 'ORDER-o-old', title: 'ORD-1', orderCode: 'ORD-1', isOutsideInbox: true });
            expect(page.conversations[0]?.participants[1]?.name).toBe('Cara');
            expect((await transport.listConversations()).find(item => item.id === 'GENERAL-conv-general')?.isOutsideInbox).toBeUndefined();

            // A new message brings it back into the inbox, so it may ring again.
            inbox = [old, ...inbox];
            ws.active[0]!.sink.next({ data: { chatV2Inbox: { kind: 'INBOX', conversationId: 'conv-old', sequence: 's9' } } });
            await flush();
            expect((await transport.listConversations()).find(item => item.id === 'ORDER-o-old')?.isOutsideInbox).toBeUndefined();
        });

        describe('with Order search (inboxOrderSearch)', () => {
            type Row = { orderId: string; orderCode?: string | null; customerId?: string | null; customerName?: string | null; conversation: ReturnType<typeof conversation> | null };
            let pages: Record<string, { items: Row[]; nextCursor: string | null }>;

            function row(orderId: string, extra: Partial<Row> = {}): Row {
                return { orderId, orderCode: `ORD-${orderId}`, customerId: `cust-${orderId}`, customerName: `Name ${orderId}`, conversation: null, ...extra };
            }

            beforeEach(() => {
                pages = { first: { items: [], nextCursor: null } };
                backend.on('GetChatV2CapabilitiesOrderSearch', () => ok('chatV2Capabilities', { ...FULL, followerNames: false, inboxOrderSearch: true }));
                backend.on('InboxOrderSearch', ({ variables }) => ok('chatV2InboxOrderSearch', pages[String(variables.input?.['cursor'] ?? 'first')] ?? { items: [], nextCursor: null }));
            });

            it('searches the Order tab with InboxOrderSearch instead of chatV2Conversations', async () => {
                await transport.connect(ME);
                const before = backend.count('GetChatV2ConversationsWithReceipts');

                await transport.listConversationPage({ search: ' 2026 ', kind: 'order' });

                expect(backend.count('InboxOrderSearch')).toBe(1);
                expect(backend.last('InboxOrderSearch').variables.input).toEqual({ audience: 'STAFF', search: '2026', filter: 'ALL', limit: 50 });
                expect(backend.count('GetChatV2ConversationsWithReceipts')).toBe(before);
            });

            it('lists a row with a conversation under its Order, named by the conversation', async () => {
                pages['first'] = { items: [row('o-1', { customerName: 'Order Name', conversation: conversation({ id: 'conv-1', channel: 'ORDER', orderId: 'o-1', orderCode: 'ORD-o-1', customerName: 'Chat Name' }) })], nextCursor: null };
                await transport.connect(ME);

                const page = await transport.listConversationPage({ search: 'ORD-o', kind: 'order' });

                expect(page.conversations).toHaveLength(1);
                expect(page.conversations[0]).toMatchObject({ id: 'ORDER-o-1', remoteId: 'conv-1', orderId: 'o-1', orderCode: 'ORD-o-1', isOutsideInbox: true });
                expect(page.conversations[0]?.notStarted).toBeUndefined();
                expect(page.conversations[0]?.participants[1]?.name).toBe('Chat Name');
            });

            it('lists an Order nobody has written in yet without creating its chat', async () => {
                pages['first'] = { items: [row('o-2', { orderCode: 'ORD-2026-2', customerName: ' Bao ' })], nextCursor: null };
                await transport.connect(ME);

                const page = await transport.listConversationPage({ search: 'ORD-2026', kind: 'order' });
                const [found] = page.conversations;

                expect(found).toMatchObject({ id: 'ORDER-o-2', kind: 'order', title: 'ORD-2026-2', orderCode: 'ORD-2026-2', orderId: 'o-2', notStarted: true, isOutsideInbox: true });
                expect(found?.remoteId).toBeUndefined();
                expect(found?.participants[1]?.name).toBe('Bao');
                expect(events).toContainEqual({ type: 'conversation', conversation: expect.objectContaining({ id: 'ORDER-o-2', notStarted: true }) });
                expect(backend.count('OpenChatV2Conversation')).toBe(0);
                expect(ws.active.some(entry => JSON.stringify(entry.payload.variables).includes('o-2'))).toBe(false);
            });

            it('marks an empty conversation as not started but keeps its id', async () => {
                pages['first'] = { items: [row('o-3', { conversation: conversation({ id: 'conv-3', channel: 'ORDER', orderId: 'o-3', latestMessageSequence: '', lastMessageAt: null, unreadCount: 0 }) })], nextCursor: null };
                await transport.connect(ME);

                const [found] = (await transport.listConversationPage({ search: 'ORD-o-3', kind: 'order' })).conversations;

                expect(found).toMatchObject({ id: 'ORDER-o-3', remoteId: 'conv-3', notStarted: true, orderCode: 'ORD-o-3', title: 'ORD-o-3' });
                expect(found?.participants[1]?.name).toBe('Name o-3');
            });

            it('lists each Order once per page, even when it comes back on a later page', async () => {
                const started = conversation({ id: 'conv-4', channel: 'ORDER', orderId: 'o-4' });

                pages['first'] = { items: [row('o-4', { conversation: started }), row('o-5'), row('o-4', { conversation: started })], nextCursor: 'c2' };
                pages['c2'] = { items: [row('o-6'), row('o-4', { conversation: started }), row('o-6')], nextCursor: null };
                await transport.connect(ME);

                const first = await transport.listConversationPage({ search: 'ORD-o', kind: 'order' });
                const second = await transport.listConversationPage({ search: 'ORD-o', kind: 'order', cursor: first.nextCursor! });

                expect(first.conversations.map(item => item.id)).toEqual(['ORDER-o-4', 'ORDER-o-5']);
                expect(second.conversations.map(item => item.id)).toEqual(['ORDER-o-6', 'ORDER-o-4']);
            });

            it('returns the next cursor and sends it back unchanged', async () => {
                pages['first'] = { items: [row('o-7')], nextCursor: 'opaque:cursor/==' };
                await transport.connect(ME);

                const first = await transport.listConversationPage({ search: 'ORD-o', kind: 'order' });

                expect(first.nextCursor).toBe('order-search:opaque:cursor/==');
                await transport.listConversationPage({ search: 'ORD-o', kind: 'order', cursor: first.nextCursor! });
                expect(backend.last('InboxOrderSearch').variables.input).toEqual({ audience: 'STAFF', search: 'ORD-o', filter: 'ALL', limit: 50, cursor: 'opaque:cursor/==' });
            });

            it('sends each cursor to the query that made it', async () => {
                pages['first'] = { items: [row('o-8')], nextCursor: 'from-order-search' };
                await transport.connect(ME);

                // A cursor from the old search (made before the capability turned on) stays with the old search.
                await transport.listConversationPage({ search: 'ORD-o', kind: 'order', cursor: 'from-old-search' });
                expect(backend.count('InboxOrderSearch')).toBe(0);
                expect(backend.last('GetChatV2ConversationsWithReceipts').variables.input).toMatchObject({ search: 'ORD-o', cursor: 'from-old-search' });

                const first = await transport.listConversationPage({ search: 'ORD-o', kind: 'order' });

                // And an Order-search cursor never reaches chatV2Conversations.
                await expect(transport.listConversationPage({ search: 'ORD-o', kind: 'general', cursor: first.nextCursor! })).rejects.toMatchObject({ reason: 'invalidInput' });
                expect(backend.last('GetChatV2ConversationsWithReceipts').variables.input).toMatchObject({ cursor: 'from-old-search' });
            });

            it('goes back to the old Order search when the backend loses the query (rollback)', async () => {
                await transport.connect(ME);
                await transport.listConversationPage({ search: 'ORD-o', kind: 'order' });
                expect(backend.count('InboxOrderSearch')).toBe(1);

                backend.on('GetChatV2CapabilitiesOrderSearch', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "inboxOrderSearch" on type "T_ChatV2Capabilities".'));
                backend.on('InboxOrderSearch', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "chatV2InboxOrderSearch" on type "Query".'));
                await transport.listConversationPage({ search: 'ORD-o', kind: 'order' }).catch(() => undefined);
                await transport.listConversationPage({ search: 'ORD-o', kind: 'order' });

                expect(backend.last('GetChatV2ConversationsWithReceipts').variables.input).toMatchObject({ search: 'ORD-o', channel: 'ORDER' });
            });

            it.each([undefined, 'general'] as const)('keeps the old search for kind %s', async (kind) => {
                await transport.connect(ME);

                await transport.listConversationPage({ search: 'ORD-1', ...(kind ? { kind } : {}) });

                expect(backend.count('InboxOrderSearch')).toBe(0);
                expect(backend.last('GetChatV2ConversationsWithReceipts').variables.input).toMatchObject({ search: 'ORD-1' });
            });

            it('keeps the old Order search, and every other capability, on a backend without it', async () => {
                backend.on('GetChatV2CapabilitiesOrderSearch', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "inboxOrderSearch" on type "T_ChatV2Capabilities".'));
                backend.on('GetChatV2CapabilitiesFollowers', () => ok('chatV2Capabilities', { ...FULL, followerNames: true }));
                await transport.connect(ME);

                await transport.listConversationPage({ search: 'ORD-1', kind: 'order' });

                expect(backend.count('InboxOrderSearch')).toBe(0);
                expect(backend.last('GetChatV2ConversationsWithReceipts').variables.input).toEqual({ audience: 'STAFF', filter: 'ALL', limit: 50, channel: 'ORDER', search: 'ORD-1' });
                expect(backend.last('GetChatV2ConversationsWithReceipts').query).toContain('doneThroughSequence followerNames following');
                expect(transport.capabilities).toMatchObject({ reply: true, reactions: true, conversationSearch: true });
                // staffStart: a not-started Order opens without the staff read and starts on the first send.
                await transport.openConversation({ orderId: 'o-new' });
                expect(backend.count('GetChatV2StaffConversation')).toBe(0);
                await transport.sendMessage({ clientId: 'local-1', conversationId: 'ORDER-o-new', kind: 'text', text: 'hi' });
                expect(backend.count('OpenChatV2Conversation')).toBe(1);
            });

            it('asks for nothing below 3 characters', async () => {
                await transport.connect(ME);
                const before = backend.calls.length;

                await expect(transport.listConversationPage({ search: ' 20 ', kind: 'order' })).rejects.toMatchObject({ reason: 'invalidInput' });
                expect(backend.calls.length).toBe(before);
            });

            it('opens a found Order without creating it, and creates it on the first send', async () => {
                pages['first'] = { items: [row('o-new', { orderCode: 'ORD-9', customerName: 'Cara' })], nextCursor: null };
                await transport.connect(ME);
                const [found] = (await transport.listConversationPage({ search: 'ORD-9', kind: 'order' })).conversations;

                transport.watch(found!.id);
                expect(await transport.listMessages(found!.id)).toEqual({ messages: [], hasMore: false });
                expect(backend.count('OpenChatV2Conversation')).toBe(0);

                await transport.sendMessage({ clientId: 'local-1', conversationId: found!.id, kind: 'text', text: 'Hello' });

                expect(backend.count('OpenChatV2Conversation')).toBe(1);
                expect(backend.last('OpenChatV2Conversation').variables.input).toEqual({ audience: 'STAFF', channel: 'ORDER', orderId: 'o-new' });
                expect(backend.last('SendChatV2Message').variables.input).toMatchObject({ audience: 'STAFF', conversationId: 'conv-started', text: 'Hello' });
                expect(backend.calls.findIndex(call => call.operationName === 'OpenChatV2Conversation'))
                    .toBeLessThan(backend.calls.findIndex(call => call.operationName === 'SendChatV2Message'));
            });
        });

        it('reloads only the conversation on a PEER_READ hint, and reports how far the customer read', async () => {
            await transport.connect(ME);
            await flush();
            transport.watch('GENERAL-conv-general');
            inbox[0] = conversation({ id: 'conv-general', peerLastReadSequence: 's5' });
            const reads = backend.count('GetChatV2MessagesWithReactions');

            ws.active.at(-1)!.sink.next({ data: { chatV2Updates: { kind: 'PEER_READ', conversationId: 'conv-general', sequence: 's5' } } });
            await flush();

            expect(events).toContainEqual(expect.objectContaining({ type: 'read', conversationId: 'GENERAL-conv-general', sequence: 's5' }));
            expect(backend.count('GetChatV2MessagesWithReactions')).toBe(reads);
        });

        it('reloads only the conversation on a CUSTOMER_LOCALE hint, so its welcome lines follow the customer', async () => {
            backend.on('GetChatV2CapabilitiesWelcomeLines', () => ok('chatV2Capabilities', {
                reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true,
            }));
            await transport.connect(ME);
            await flush();
            transport.watch('GENERAL-conv-general');
            const lines = ['注文日時: CNL-1.', 'こんにちは。ご注文を承りました。'];
            inbox[0] = conversation({ id: 'conv-general', welcomeLines: lines });
            const reads = backend.count('GetChatV2MessagesWithReactions');

            ws.active.at(-1)!.sink.next({ data: { chatV2Updates: { kind: 'CUSTOMER_LOCALE', conversationId: 'conv-general' } } });
            await flush();

            expect(events).toContainEqual(expect.objectContaining({ type: 'conversation', conversation: expect.objectContaining({ welcomeLines: lines }) }));
            expect(backend.count('GetChatV2MessagesWithReactions')).toBe(reads);
            expect(backend.count('SetChatV2CustomerLocale')).toBe(0);
        });

        it('shows an Order with no chat its welcome lines in the customer last known language, and reloads them on an inbox hint for that customer', async () => {
            backend.on('GetChatV2CapabilitiesWelcomeFallback', () => ok('chatV2Capabilities', {
                reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true, welcomeLinesFallback: true,
            }));
            let lines = ['Order Created: CNL-9.', 'We have your order.'];
            backend.on('GetChatV2StaffWelcomeLines', () => ok('chatV2StaffWelcomeLines', { customerId: 'cust-9', lines }));
            await transport.connect(ME);
            await flush();
            const inboxListener = ws.active.find(entry => entry.payload.query.includes('chatV2Inbox'))!;
            expect(inboxListener.payload.query).toContain('customerId');

            const opened = await transport.openConversation({ orderId: 'o-9' });
            expect(opened.welcomeLines).toEqual(lines);
            expect(backend.last('GetChatV2StaffWelcomeLines').variables.input).toEqual({ audience: 'STAFF', orderId: 'o-9' });
            transport.watch('ORDER-o-9');
            const inboxReads = backend.calls.filter(call => call.operationName.startsWith('GetChatV2Conversations')).length;

            lines = ['Заказ создан: CNL-9.', 'Мы получили ваш заказ.'];
            inboxListener.sink.next({ data: { chatV2Inbox: { kind: 'CUSTOMER_LOCALE', customerId: 'cust-other' } } });
            await flush();
            expect(backend.count('GetChatV2StaffWelcomeLines')).toBe(1);

            inboxListener.sink.next({ data: { chatV2Inbox: { kind: 'CUSTOMER_LOCALE', customerId: 'cust-9' } } });
            await flush();
            expect(backend.count('GetChatV2StaffWelcomeLines')).toBe(2);
            expect(events).toContainEqual(expect.objectContaining({
                type: 'conversation',
                conversation: expect.objectContaining({ id: 'ORDER-o-9', welcomeLines: lines }),
            }));
            expect(backend.calls.filter(call => call.operationName.startsWith('GetChatV2Conversations'))).toHaveLength(inboxReads);
        });

        it('keeps the client lines for an Order with no chat on a backend without welcomeLinesFallback', async () => {
            backend.on('GetChatV2CapabilitiesWelcomeLines', () => ok('chatV2Capabilities', {
                reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true,
            }));
            await transport.connect(ME);
            await flush();

            const opened = await transport.openConversation({ orderId: 'o-9' });

            expect(opened.welcomeLines).toBeUndefined();
            expect(backend.count('GetChatV2StaffWelcomeLines')).toBe(0);
            expect(ws.active.find(entry => entry.payload.query.includes('chatV2Inbox'))!.payload.query).not.toContain('customerId');
        });
    });

    describe('mark done', () => {
        let saved: ReturnType<typeof remoteMessage>[];

        beforeEach(async () => {
            saved = [remoteMessage('m-7', 'seq-7', { kind: 'CUSTOMER' })];
            inbox[0] = conversation({ id: 'conv-general', latestMessageSequence: 'seq-7', done: false, doneRevision: 0, markDoneAvailable: true });
            backend.on('GetChatV2Messages', () => ok('chatV2Messages', { items: [...saved], nextCursor: null }));
            // As the backend does: only the newest saved message can be marked done.
            backend.on('MarkChatV2Done', ({ variables }) => {
                if (variables.input?.['expectedLatestMessageSequence'] !== saved.at(-1)?.sequence) {
                    return graphqlError('STALE_STATE', 'A newer message arrived. Refresh before marking done.');
                }
                inbox[0] = { ...inbox[0]!, done: true, doneRevision: 1, markDoneAvailable: false };

                return ok('markChatV2Done', { kind: 'COMPLETED', changed: true, done: true, doneRevision: 1 });
            });
            await transport.connect(ME);
        });

        const press = async () => transport.markDone('conv-general').then(() => 'done', getFailureReason);
        const shownIds = () => events.flatMap(event => (event.type === 'message:new' ? [event.message.id] : []));
        /** Saved on the backend. No live update tells the open chat. */
        const save = (...messages: typeof saved) => {
            saved.push(...messages);
            inbox[0] = { ...inbox[0]!, latestMessageSequence: messages.at(-1)!.sequence };
        };

        it('marks the newest message on screen done and refreshes the conversation', async () => {
            await transport.listMessages('GENERAL-conv-general');

            const result = await transport.markDone('GENERAL-conv-general');

            expect(result).toEqual({ kind: 'COMPLETED', changed: true, done: true });
            const call = backend.last('MarkChatV2Done');
            expect(call.variables.input).toMatchObject({ audience: 'STAFF', conversationId: 'conv-general', expectedLatestMessageSequence: 'seq-7' });
            expect(call.variables.input?.['doneKey']).toMatch(/^[\w-]{1,128}$/);
            expect(call.headers['X-Chat-Route']).toBe('write');
            expect(events).toContainEqual({ type: 'conversation', conversation: expect.objectContaining({ id: 'GENERAL-conv-general', done: true, markDoneAvailable: false }) });
        });

        it('refuses a customer message that is saved but not on screen, shows it, then works', async () => {
            await transport.listMessages('GENERAL-conv-general');
            save(remoteMessage('m-8', 'seq-8', { kind: 'CUSTOMER' }));

            expect(await press()).toBe('staleState');
            expect(backend.count('MarkChatV2Done')).toBe(0);
            await vi.waitFor(() => expect(shownIds()).toEqual(['m-8']));
            expect(await press()).toBe('done');
        });

        it('refuses an unseen customer message that my own reply came after', async () => {
            await transport.listMessages('GENERAL-conv-general');
            backend.on('SendChatV2Message', () => {
                save(remoteMessage('m-8', 'seq-8', { kind: 'CUSTOMER' }), remoteMessage('m-9', 'seq-9', { authorId: ME.id }));

                return ok('sendChatV2Message', { kind: 'CREATED', messageId: 'm-9', conversationId: 'conv-general', sequence: 'seq-9', sentAt: '2026-11-27T03:00:00.000Z' });
            });
            await transport.sendMessage({ clientId: 'c-9', conversationId: 'GENERAL-conv-general', kind: 'text', text: 'Hi' });

            expect(await press()).toBe('staleState');
            expect(backend.count('MarkChatV2Done')).toBe(0);
            await vi.waitFor(() => expect(shownIds()).toContain('m-8'));
            expect(await press()).toBe('done');
        });

        it('refuses a message that reaches the screen only after the press', async () => {
            await transport.listMessages('GENERAL-conv-general');
            save(remoteMessage('m-8', 'seq-8', { kind: 'CUSTOMER' }));

            const pressed = press();
            await transport.listMessages('GENERAL-conv-general');

            expect(await pressed).toBe('staleState');
        });

        it('shows a message saved between the check and Mark done, which the backend refuses', async () => {
            await transport.listMessages('GENERAL-conv-general');
            backend.on('MarkChatV2Done', () => {
                save(remoteMessage('m-8', 'seq-8', { kind: 'CUSTOMER' }));

                return graphqlError('STALE_STATE', 'A newer message arrived. Refresh before marking done.');
            });

            expect(await press()).toBe('staleState');
            await vi.waitFor(() => expect(shownIds()).toEqual(['m-8']));
        });

        /** Pages like the backend: newest page first, oldest message first in each. */
        const servePages = () => backend.on('GetChatV2Messages', ({ variables }) => {
            const end = Number(variables.input?.['cursor'] ?? saved.length);
            const start = Math.max(0, end - Number(variables.input?.['limit']));

            return ok('chatV2Messages', { items: saved.slice(start, end), nextCursor: start > 0 ? String(start) : null });
        });
        const burst = (from: number, count: number, extra = {}) => Array.from({ length: count }, (_, index) => {
            const number = String(from + index).padStart(4, '0');

            return remoteMessage(`b-${number}`, `seq-b${number}`, { kind: 'CUSTOMER', ...extra });
        });

        it('shows every message missed behind my own reply, over several pages, before it works', async () => {
            servePages();
            await transport.listMessages('GENERAL-conv-general');
            const missed = burst(1, 31);
            backend.on('SendChatV2Message', () => {
                save(...missed, remoteMessage('m-9', 'seq-c', { authorId: ME.id }));

                return ok('sendChatV2Message', { kind: 'CREATED', messageId: 'm-9', conversationId: 'conv-general', sequence: 'seq-c', sentAt: '2026-11-27T03:00:00.000Z' });
            });
            await transport.sendMessage({ clientId: 'c-9', conversationId: 'GENERAL-conv-general', kind: 'text', text: 'Hi' });

            expect(await press()).toBe('staleState');
            await vi.waitFor(() => expect(shownIds()).toEqual(missed.map(message => message.id)));
            expect(await press()).toBe('done');
        });

        it('shows a very long gap in full before it works', async () => {
            servePages();
            await transport.listMessages('GENERAL-conv-general');
            save(...burst(1, 301));

            expect(await press()).toBe('staleState');
            await vi.waitFor(() => expect(shownIds()).toHaveLength(301));
            expect(await press()).toBe('done');
        });

        it('refuses when more than a page of my own replies hides whether something came before them', async () => {
            servePages();
            await transport.listMessages('GENERAL-conv-general');
            const missed = remoteMessage('m-8', 'seq-8', { kind: 'CUSTOMER' });
            const replies = burst(1, 30, { kind: 'AGENT', authorId: ME.id });
            save(missed);
            backend.on('SendChatV2Message', () => {
                const reply = replies.shift()!;
                save(reply);

                return ok('sendChatV2Message', { kind: 'CREATED', messageId: reply.id, conversationId: 'conv-general', sequence: reply.sequence, sentAt: reply.sentAt });
            });
            for (let count = 0; count < 30; count++) {
                await transport.sendMessage({ clientId: `c-${count}`, conversationId: 'GENERAL-conv-general', kind: 'text', text: 'Hi' });
            }

            expect(await press()).toBe('staleState');
            await vi.waitFor(() => expect(shownIds()).toEqual(['m-8']));
            expect(await press()).toBe('done');
        });

        it('refuses in a chat opened again until its messages have loaded, also when the first load lands late', async () => {
            let leave = transport.watch('GENERAL-conv-general');
            await transport.listMessages('GENERAL-conv-general');
            leave();
            leave = transport.watch('GENERAL-conv-general');

            expect(await press()).toBe('staleState');

            // A load that is still running when the agent leaves doesn't count for the next opening.
            const late = transport.listMessages('GENERAL-conv-general');
            leave();
            transport.watch('GENERAL-conv-general');
            await late;

            expect(await press()).toBe('staleState');
            await transport.listMessages('GENERAL-conv-general');
            expect(await press()).toBe('done');
        });

        it('fills a hole left open when the agent leaves and opens the chat again', async () => {
            servePages();
            let leave = transport.watch('GENERAL-conv-general');
            await transport.listMessages('GENERAL-conv-general');
            save(...burst(1, 31));

            const pressed = press();
            leave();
            expect(await pressed).toBe('staleState');
            events.length = 0;
            leave = transport.watch('GENERAL-conv-general');
            const { messages } = await transport.listMessages('GENERAL-conv-general');
            expect(messages.map(message => message.id)).not.toContain('b-0001');

            expect(await press()).toBe('staleState');
            await vi.waitFor(() => expect(shownIds()).toContain('b-0001'));
            expect(await press()).toBe('done');
            leave();
        });

        it('counts my own reply as seen right after sending it, without a live update', async () => {
            await transport.listMessages('GENERAL-conv-general');
            backend.on('SendChatV2Message', () => {
                save(remoteMessage('m-9', 'seq-9', { authorId: ME.id }));

                return ok('sendChatV2Message', { kind: 'CREATED', messageId: 'm-9', conversationId: 'conv-general', sequence: 'seq-9', sentAt: '2026-11-27T03:00:00.000Z' });
            });
            await transport.sendMessage({ clientId: 'c-9', conversationId: 'GENERAL-conv-general', kind: 'text', text: 'Hi' });

            expect(await press()).toBe('done');
        });

        it('shows a reply that finished sending after the chat was opened again, before it works', async () => {
            const leave = transport.watch('GENERAL-conv-general');
            await transport.listMessages('GENERAL-conv-general');
            let finish = () => {};
            const held = new Promise<void>((resolve) => {
                finish = resolve;
            });
            backend.on('SendChatV2Message', async () => {
                await held;
                save(remoteMessage('m-9', 'seq-9', { authorId: ME.id }));

                return ok('sendChatV2Message', { kind: 'CREATED', messageId: 'm-9', conversationId: 'conv-general', sequence: 'seq-9', sentAt: '2026-11-27T03:00:00.000Z' });
            });
            const sent = transport.sendMessage({ clientId: 'c-9', conversationId: 'GENERAL-conv-general', kind: 'text', text: 'Hi' });
            leave();
            transport.watch('GENERAL-conv-general');
            await transport.listMessages('GENERAL-conv-general');
            finish();
            await sent;

            await vi.waitFor(() => expect(shownIds()).toEqual(['m-9']));
            expect(await press()).toBe('done');
        });

        it('refuses when another agent signs in while the messages are being checked', async () => {
            await transport.listMessages('GENERAL-conv-general');
            save(remoteMessage('m-8', 'seq-8', { authorId: 'agent-9' }));

            const pressed = press();
            await transport.connect({ ...ME, id: 'agent-9' });

            expect(await pressed).not.toBe('done');
            expect(backend.count('MarkChatV2Done')).toBe(0);
        });

        it('fills a hole left open in a chat that was empty when it was first opened', async () => {
            servePages();
            saved = [];
            const leave = transport.watch('GENERAL-conv-general');
            await transport.listMessages('GENERAL-conv-general');
            save(...burst(1, 31));

            const pressed = press();
            leave();
            expect(await pressed).toBe('staleState');
            events.length = 0;
            transport.watch('GENERAL-conv-general');
            await transport.listMessages('GENERAL-conv-general');

            expect(await press()).toBe('staleState');
            await vi.waitFor(() => expect(shownIds()).toContain('b-0001'));
            expect(await press()).toBe('done');
        });

        it('stops, still refusing, when the backend repeats pages', async () => {
            await transport.listMessages('GENERAL-conv-general');
            backend.on('GetChatV2Messages', ({ variables }) => ok('chatV2Messages', { items: [remoteMessage('m-8', 'seq-8', { kind: 'CUSTOMER' })], nextCursor: variables.input?.['cursor'] === 'A' ? 'B' : 'A' }));

            expect(await press()).toBe('staleState');
            await flush();
            expect(await press()).toBe('staleState');
            expect(backend.count('GetChatV2Messages')).toBeLessThan(10);
        });

        it('refuses a chat whose messages were never loaded, and one without messages', async () => {
            expect(await press()).toBe('staleState');

            saved = [];

            expect(await press()).toBe('notStarted');
            expect(backend.count('MarkChatV2Done')).toBe(0);
        });

        describe('when the session changes', () => {
            const CHAT = 'GENERAL-conv-general';
            const OTHER = { ...ME, id: 'agent-9' };
            const marks = () => backend.count('MarkChatV2Done');

            /** Everything is on screen, Done is pressed and its check is still being read. */
            async function pressDone() {
                await transport.listMessages(CHAT);

                const check = holdNext(backend, 'GetChatV2Messages');
                const pressed = press();

                await check.arrived;

                return { check, pressed };
            }

            it.each([['another agent', OTHER], ['the same agent', ME]])('C1 refuses, sending nothing, once %s has connected again during the check', async (_name, next) => {
                const { check, pressed } = await pressDone();

                transport.disconnect();
                await transport.connect(next);
                await flush();
                backend.calls.length = 0;
                check.release();

                expect(await pressed).toBe('staleState');
                await flush();
                expect(marks()).toBe(0);
                // Nor does it start a refetch for the new session.
                expect(backend.calls.map(call => call.operationName)).toEqual([]);
            });

            it('C1 loads nothing for the next agent when the check finds a message not shown', async () => {
                await transport.listMessages(CHAT);
                saved = [...saved, remoteMessage('m9', '01M6J7ZHW00000000000000009')];

                const check = holdNext(backend, 'GetChatV2Messages');
                const pressed = press();

                await check.arrived;
                transport.disconnect();
                await transport.connect(OTHER);
                await flush();
                backend.calls.length = 0;
                check.release();

                expect(await pressed).toBe('staleState');
                await flush();
                expect(backend.calls.map(call => call.operationName)).toEqual([]);
            });

            it('C2 refuses, sending nothing, when the next agent already has the chat open', async () => {
                const { check, pressed } = await pressDone();

                transport.disconnect();
                await transport.connect(OTHER);
                transport.watch(CHAT);
                await transport.listMessages(CHAT);
                await flush();
                check.release();

                expect(await pressed).toBe('staleState');
                await flush();
                expect(marks()).toBe(0);
            });

            it('C3 still completes when the same agent leaves and opens the chat again', async () => {
                const leave = transport.watch(CHAT);
                const { check, pressed } = await pressDone();

                leave();
                transport.watch(CHAT);
                check.release();

                expect(await pressed).toBe('done');
                expect(marks()).toBe(1);
            });

            /** The backend doesn't understand the first Done, as after a rollback. */
            function refuseFirstDone() {
                const answer = backend.handlers.get('MarkChatV2Done')!;
                let tries = 0;

                backend.on('MarkChatV2Done', call => (tries++ === 0 ? graphqlError('GRAPHQL_VALIDATION_FAILED', 'Unknown field.') : answer(call)));
            }

            it('C4 does not send Done again for a new session after the backend did not understand it', async () => {
                await transport.listMessages(CHAT);
                refuseFirstDone();

                const mutation = holdNext(backend, 'MarkChatV2Done');
                const pressed = press();

                await mutation.arrived;
                expect(marks()).toBe(1);
                transport.disconnect();
                await transport.connect(OTHER);
                mutation.release();

                expect(await pressed).toBe('staleState');
                await flush();
                expect(marks()).toBe(1);
            });

            it('C6 sends Done again in the same session after the backend did not understand it', async () => {
                await transport.listMessages(CHAT);
                refuseFirstDone();

                expect(await press()).toBe('done');
                expect(marks()).toBe(2);
            });

            it('C7 refuses, sending nothing, when chat was disconnected during the check', async () => {
                const { check, pressed } = await pressDone();

                transport.disconnect();
                check.release();

                expect(await pressed).toBe('staleState');
                await flush();
                expect(marks()).toBe(0);
            });

            const nextSessions = [['another agent', OTHER], ['the same agent', ME]] as const;

            it.each(nextSessions.flatMap(([name, next]) => [
                [name, 'was not understood', 'GRAPHQL_VALIDATION_FAILED', next] as const,
                [name, 'failed for a passing reason', 'RETRYABLE_DEPENDENCY', next] as const,
            ]))('F5 asks for nothing more once %s is connected and the check %s', async (_name, _why, code, next) => {
                await transport.listMessages(CHAT);

                const answer = backend.handlers.get('GetChatV2Messages')!;
                let isFirst = true;

                backend.on('GetChatV2Messages', (call) => {
                    if (isFirst) {
                        isFirst = false;

                        return graphqlError(code, 'Refused.');
                    }

                    return answer(call);
                });

                const check = holdNext(backend, 'GetChatV2Messages');
                const pressed = press();

                await check.arrived;
                transport.disconnect();
                await transport.connect(next);
                await flush();
                backend.calls.length = 0;
                check.release();

                expect(await pressed).toBe('staleState');
                await flush();
                expect(backend.calls.map(call => call.operationName)).toEqual([]);
            });

            it.each(nextSessions)('F5 asks for nothing more once %s is connected and Done was not understood', async (_name, next) => {
                await transport.listMessages(CHAT);
                refuseFirstDone();

                const mutation = holdNext(backend, 'MarkChatV2Done');
                const pressed = press();

                await mutation.arrived;
                transport.disconnect();
                await transport.connect(next);
                await flush();
                backend.calls.length = 0;
                mutation.release();

                expect(await pressed).toBe('staleState');
                await flush();
                expect(backend.calls.map(call => call.operationName)).toEqual([]);
            });
        });

        it('C5 works when all is shown, and passes on what the backend and an empty chat answer', async () => {
            await transport.listMessages('GENERAL-conv-general');
            expect(await press()).toBe('done');

            backend.on('MarkChatV2Done', () => graphqlError('STALE_STATE', 'A newer message arrived. Refresh before marking done.'));
            expect(await press()).toBe('staleState');

            saved = [];
            expect(await press()).toBe('notStarted');
        });

        it('C8 is refused for a customer and for an unknown conversation', async () => {
            expect(await transport.markDone('nope').then(() => 'done', getFailureReason)).toBe('invalidInput');

            transport.disconnect();
            createStaffTransport({ audience: 'CUSTOMER' });
            await transport.connect(ME);
            expect(await transport.markDone(`GENERAL-${ME.id}`).then(() => 'done', getFailureReason)).toBe('invalidInput');
            expect(backend.count('MarkChatV2Done')).toBe(0);
        });
    });

    it('reads conversation state and plain message pages for app rules', async () => {
        backend.on('GetChatV2Messages', ({ variables }) => ok('chatV2Messages', {
            items: [remoteMessage('m1', 's1', { kind: 'CUSTOMER', authorName: null, attachments: [{ id: 'a1' }] }), remoteMessage('m2', 's2')],
            nextCursor: variables.input?.['cursor'] ? null : 'older',
        }));
        await transport.connect(ME);

        const state = await transport.fetchConversationState('conv-general');
        const page = await transport.fetchMessagePage('conv-general', { limit: 500 });

        expect(state).toMatchObject({ id: 'conv-general', unreadCount: 2 });
        expect(page).toEqual({
            messages: [
                { id: 'm1', kind: 'CUSTOMER', sentAt: '2026-11-27T03:00:00.000Z', sequence: 's1', text: 'body m1', imageCount: 1 },
                { id: 'm2', kind: 'AGENT', authorName: 'An', sentAt: '2026-11-27T03:00:00.000Z', sequence: 's2', text: 'body m2', imageCount: 0 },
            ],
            nextCursor: 'older',
        });
        expect(backend.last('GetChatV2Messages').variables.input).toEqual({ audience: 'STAFF', conversationId: 'conv-general', limit: 50 });
    });

    it('asks for followerNames and following on every staff conversation query only when capabilities.followerNames is true', async () => {
        // Without the capability flag: falls back to 1D then 1C, and no query carries followerNames or following.
        backend.on('GetChatV2Capabilities', () => ok('chatV2Capabilities', { reply: true, reactions: true, reactionEmojis: ['👍'] }));
        await transport.connect(ME);
        await transport.listConversations();

        const capOps = backend.calls.map(call => call.operationName).filter(name => name.startsWith('GetChatV2Capabilities'));
        expect(capOps).toEqual(['GetChatV2CapabilitiesStaffReaders', 'GetChatV2CapabilitiesStaffAlertsSendKey', 'GetChatV2CapabilitiesStaffAlerts', 'GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesDoneAt', 'GetChatV2CapabilitiesWelcomeFallback', 'GetChatV2CapabilitiesWelcomeLines', 'GetChatV2CapabilitiesCustomerId', 'GetChatV2CapabilitiesOrderSearch', 'GetChatV2CapabilitiesFollowers', 'GetChatV2CapabilitiesFull', 'GetChatV2Capabilities']);

        let conversationCalls = backend.answered.filter(call => call.query?.includes('doneThroughSequence'));
        expect(conversationCalls.length).toBeGreaterThan(0);
        expect(conversationCalls.some(call => call.query?.includes('followerNames') || call.query?.includes('following'))).toBe(false);

        // With the capability flag: every conversation query carries followerNames following.
        backend.calls.length = 0;
        backend.on('GetChatV2CapabilitiesFollowers', () => ok('chatV2Capabilities', {
            reply: true,
            reactions: true,
            reactionEmojis: ['👍'],
            staffStart: true,
            inboxSearch: true,
            readReceipts: true,
            customerUnread: false,
            followerNames: true,
        }));
        backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: inbox, nextCursor: null }));
        backend.on('GetChatV2ConversationWithReceipts', ({ variables }) => ok('chatV2Conversation', inbox.find(item => item.id === variables.input?.['conversationId']) ?? null));

        createStaffTransport();
        await transport.connect(ME);
        await transport.listConversations();

        conversationCalls = backend.answered.filter(call => call.query?.includes('doneThroughSequence'));
        expect(conversationCalls.length).toBeGreaterThan(0);
        expect(conversationCalls.every(call => call.query?.includes('doneThroughSequence followerNames following'))).toBe(true);
    });

    it('asks for customerId on staff conversation queries only when capabilities.customerId is true and exposes it', async () => {
        backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: inbox.map(item => ({ ...item, customerId: `user-${item.id}` })), nextCursor: null }));
        await transport.connect(ME);
        await transport.listConversations();
        expect(backend.answered.filter(call => call.query?.includes('doneThroughSequence')).some(call => call.query?.includes('customerId'))).toBe(false);

        backend.calls.length = 0;
        backend.on('GetChatV2CapabilitiesCustomerId', () => ok('chatV2Capabilities', {
            reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true,
        }));
        createStaffTransport();
        await transport.connect(ME);
        const conversations = await transport.listConversations();

        expect(backend.calls.filter(call => call.operationName.startsWith('GetChatV2Capabilities')).map(call => call.operationName)).toEqual(['GetChatV2CapabilitiesStaffReaders', 'GetChatV2CapabilitiesStaffAlertsSendKey', 'GetChatV2CapabilitiesStaffAlerts', 'GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesDoneAt', 'GetChatV2CapabilitiesWelcomeFallback', 'GetChatV2CapabilitiesWelcomeLines', 'GetChatV2CapabilitiesCustomerId']);
        const conversationCalls = backend.answered.filter(call => call.query?.includes('doneThroughSequence'));
        expect(conversationCalls.length).toBeGreaterThan(0);
        expect(conversationCalls.every(call => call.query?.includes('doneThroughSequence followerNames following customerId'))).toBe(true);
        expect(conversations.find(item => item.remoteId === inbox[0]!.id)?.customerId).toBe(`user-${inbox[0]!.id}`);
    });

    it('asks for doneAt on staff conversation queries only when capabilities.doneAt is true, and exposes it while done', async () => {
        const doneAt = '2026-12-27T01:05:00.000Z';
        const [first, second] = inbox;
        backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: [{ ...first!, done: true, doneAt }, { ...second!, done: false, doneAt }], nextCursor: null }));
        await transport.connect(ME);
        await transport.listConversations();
        expect(backend.answered.some(call => call.query?.includes('doneAt'))).toBe(false);

        backend.calls.length = 0;
        backend.on('GetChatV2CapabilitiesDoneAt', () => ok('chatV2Capabilities', {
            reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true, welcomeLinesFallback: true, doneAt: true,
        }));
        createStaffTransport();
        await transport.connect(ME);
        const conversations = await transport.listConversations();

        expect(backend.looks).toEqual(['GetChatV2CapabilitiesStaffReaders', 'GetChatV2CapabilitiesStaffAlertsSendKey', 'GetChatV2CapabilitiesStaffAlerts', 'GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesDoneAt']);
        const conversationCalls = backend.answered.filter(call => call.query?.includes('doneThroughSequence'));
        expect(conversationCalls.length).toBeGreaterThan(0);
        expect(conversationCalls.every(call => call.query?.includes('doneThroughSequence doneAt'))).toBe(true);
        expect(conversations.find(item => item.remoteId === first!.id)?.doneAt).toBe(doneAt);
        // Written in again since: the stored time no longer says anything about the chat.
        expect(conversations.find(item => item.remoteId === second!.id)).not.toHaveProperty('doneAt');
    });

    it('keeps a newer Done or reopening when an older answer arrives late', async () => {
        const [first] = inbox;
        const base = { ...first!, latestMessageSequence: '01KDH000000000000000000002' };
        let answer: Record<string, unknown> = { ...base, done: true, doneRevision: 3, markDoneAvailable: false };
        backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: [answer], nextCursor: null }));
        const read = async () => (await transport.listConversations({ search: 'buyer@example.com' })).find(item => item.remoteId === first!.id);
        createStaffTransport();
        backend.on('GetChatV2CapabilitiesFull', () => ok('chatV2Capabilities', {
            reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false,
        }));
        await transport.connect(ME);
        expect(await read()).toMatchObject({ done: true, markDoneAvailable: false });

        answer = { ...base, done: false, doneRevision: 2, markDoneAvailable: true };
        expect(await read()).toMatchObject({ done: true, markDoneAvailable: false });

        answer = { ...base, latestMessageSequence: '01KDH000000000000000000003', done: false, doneRevision: 4, markDoneAvailable: true };
        expect(await read()).toMatchObject({ done: false, markDoneAvailable: true });

        answer = { ...base, done: true, doneRevision: 3, markDoneAvailable: false };
        expect(await read()).toMatchObject({ done: false, markDoneAvailable: true });
    });

    it('asks for welcomeLines on staff conversation queries only when capabilities.welcomeLines is true and exposes them', async () => {
        const lines = ['Заказ создан: CNL-1.', 'Мы получили ваш заказ.'];
        backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: inbox.map(item => ({ ...item, welcomeLines: lines })), nextCursor: null }));
        backend.on('GetChatV2CapabilitiesWelcomeLines', () => ok('chatV2Capabilities', {
            reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true, inboxOrderSearch: true, customerId: true, welcomeLines: true,
        }));
        createStaffTransport({ locale: 'en' });
        await transport.connect(ME);
        const conversations = await transport.listConversations();

        expect(backend.calls.filter(call => call.operationName.startsWith('GetChatV2Capabilities')).map(call => call.operationName)).toEqual(['GetChatV2CapabilitiesStaffReaders', 'GetChatV2CapabilitiesStaffAlertsSendKey', 'GetChatV2CapabilitiesStaffAlerts', 'GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesDoneAt', 'GetChatV2CapabilitiesWelcomeFallback', 'GetChatV2CapabilitiesWelcomeLines']);
        const conversationCalls = backend.answered.filter(call => call.query?.includes('doneThroughSequence'));
        expect(conversationCalls.length).toBeGreaterThan(0);
        expect(conversationCalls.every(call => call.query?.includes('doneThroughSequence followerNames following customerId welcomeLines'))).toBe(true);
        expect(conversations.find(item => item.remoteId === inbox[0]!.id)?.welcomeLines).toEqual(lines);
    });

    it('learns a rolled-back backend from a rejected query and sends it once more without the new fields', async () => {
        backend.on('GetChatV2CapabilitiesFollowers', () => ok('chatV2Capabilities', {
            reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false, followerNames: true,
        }));
        backend.on('GetChatV2ConversationsWithReceipts', () => ok('chatV2Conversations', { items: inbox, nextCursor: null }));
        await transport.connect(ME);

        // Rolled back to a backend without followerNames while the chat stays open.
        backend.on('GetChatV2CapabilitiesFollowers', () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "followerNames" on type "T_ChatV2Capabilities".'));
        backend.on('GetChatV2CapabilitiesFull', () => ok('chatV2Capabilities', {
            reply: true, reactions: true, reactionEmojis: ['👍'], staffStart: true, inboxSearch: true, readReceipts: true, customerUnread: false,
        }));
        backend.on('GetChatV2ConversationsWithReceipts', ({ query }) => (query?.includes('followerNames')
            ? graphqlError('GRAPHQL_VALIDATION_FAILED', 'Cannot query field "followerNames" on type "T_ChatV2Conversation".')
            : ok('chatV2Conversations', { items: inbox, nextCursor: null })));
        backend.calls.length = 0;

        const page = await transport.listConversationPage();

        expect(page.conversations.length).toBe(inbox.length);
        const inboxCalls = backend.calls.filter(call => call.operationName === 'GetChatV2ConversationsWithReceipts');
        expect(inboxCalls.map(call => call.query?.includes('followerNames'))).toEqual([true, false]);
        expect(backend.calls.filter(call => call.operationName.startsWith('GetChatV2Capabilities')).map(call => call.operationName))
            .toEqual(['GetChatV2CapabilitiesStaffReaders', 'GetChatV2CapabilitiesStaffAlertsSendKey', 'GetChatV2CapabilitiesStaffAlerts', 'GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesDoneAt', 'GetChatV2CapabilitiesWelcomeFallback', 'GetChatV2CapabilitiesWelcomeLines', 'GetChatV2CapabilitiesCustomerId', 'GetChatV2CapabilitiesOrderSearch', 'GetChatV2CapabilitiesFollowers', 'GetChatV2CapabilitiesFull']);

        // Later queries leave the new fields out from the start.
        backend.calls.length = 0;
        await transport.listConversationPage();
        expect(backend.calls.filter(call => call.operationName === 'GetChatV2ConversationsWithReceipts').map(call => call.query?.includes('followerNames'))).toEqual([false]);
    });

    it('does not re-check or repeat a request the backend rejects for another reason', async () => {
        await transport.connect(ME);
        backend.on('GetChatV2Conversations', () => graphqlError('INVALID_INPUT', 'Search is too short.'));
        backend.calls.length = 0;

        await expect(transport.listConversations({ search: 'ab' })).rejects.toMatchObject({ reason: 'invalidInput' });
        expect(backend.calls.filter(call => call.operationName.startsWith('GetChatV2Capabilities'))).toHaveLength(0);
        expect(backend.calls.filter(call => call.operationName === 'GetChatV2Conversations')).toHaveLength(1);
    });

    it('gives inbox conversations their backend id, Order and Done state', async () => {
        inbox[1] = conversation({ id: 'conv-order', channel: 'ORDER', orderId: 'o-7', done: true, markDoneAvailable: false });
        await transport.connect(ME);

        const list = await transport.listConversations();

        expect(list[1]).toMatchObject({ id: 'ORDER-o-7', remoteId: 'conv-order', orderId: 'o-7', done: true, markDoneAvailable: false });
    });

    it('names conversations with the host app\'s titles', async () => {
        createStaffTransport({ conversationTitle: info => (info.channel === 'GENERAL' ? `Chat ${info.conversationId}` : undefined) });
        await transport.connect(ME);

        const list = await transport.listConversations();

        expect(list.map(item => item.title)).toEqual(['Chat conv-general', 'o-7']);
    });

    it('maps senderRole, doneThroughSequence, followerNames, and following, and refreshes on DONE and FOLLOW signals', async () => {
        inbox[0] = conversation({
            id: 'conv-general',
            channel: 'GENERAL',
            doneThroughSequence: '01J00000000000000000000001',
            followerNames: ['Alice'],
            following: true,
        });
        backend.on('GetChatV2Messages', () => ok('chatV2Messages', {
            items: [
                remoteMessage('m1', '01J00000000000000000000001', { kind: 'CUSTOMER', authorName: 'Jane' }),
                remoteMessage('m2', '01J00000000000000000000002', { kind: 'AGENT', authorName: 'Alice' }),
                remoteMessage('m3', '01J00000000000000000000003', { kind: 'SYSTEM', authorName: 'System' }),
            ],
            nextCursor: null,
        }));
        await transport.connect(ME);

        const [general] = await transport.listConversations();
        expect(general).toMatchObject({
            doneThroughSequence: '01J00000000000000000000001',
            followerNames: ['Alice'],
            following: true,
        });

        const { messages } = await transport.listMessages('GENERAL-conv-general');
        expect(messages.map(item => item.senderRole)).toEqual(['customer', 'staff', 'system']);

        const observed: ChatEvent[] = [];
        transport.subscribe(event => observed.push(event));
        const release = transport.watch('GENERAL-conv-general');

        inbox[0] = conversation({
            id: 'conv-general',
            channel: 'GENERAL',
            doneThroughSequence: '01J00000000000000000000003',
            followerNames: ['Alice', 'Bob'],
        });
        ws.active.at(-1)!.sink.next({ data: { chatV2Updates: { kind: 'FOLLOW', conversationId: 'conv-general' } } });
        await flush();

        expect(observed).toContainEqual({
            type: 'conversation',
            conversation: expect.objectContaining({
                id: 'GENERAL-conv-general',
                doneThroughSequence: '01J00000000000000000000003',
                followerNames: ['Alice', 'Bob'],
            }),
        });
        release();
    });
});

describe('toChatV2Error', () => {
    it.each([
        ['CHAT_V2_DISABLED', '', 'chatUnavailable'],
        ['CHAT_MIGRATING', '', 'migrating'],
        ['UNAUTHENTICATED', '', 'signedOut'],
        ['FORBIDDEN', 'Order chat starts after payment.', 'orderUnpaid'],
        ['FORBIDDEN', 'That Order is not available in this chat.', 'orderUnavailable'],
        ['QUOTA_EXCEEDED', '', 'rateLimited'],
        ['UPLOAD_NOT_READY', '', 'attachmentExpired'],
        ['STALE_STATE', '', 'staleState'],
        ['INVALID_INPUT', '', 'invalidInput'],
        [400, 'GraphQL document exceeds the limit', 'invalidInput'],
        ['RETRYABLE_DEPENDENCY', '', 'temporary'],
        ['INDETERMINATE_COMMIT', '', 'temporary'],
        [undefined, '', 'temporary'],
    ])('maps %s %s to %s', (code, message, reason) => {
        expect(toChatV2Error(code, message).reason).toBe(reason);
    });
});

describe('toSendKey', () => {
    it('keeps valid keys and replaces anything the backend refuses', () => {
        expect(toSendKey('local-1_a')).toBe('local-1_a');
        expect(toSendKey('a.b c')).toBe('a_b_c');
        expect(toSendKey('x'.repeat(200))).toHaveLength(128);
    });
});
