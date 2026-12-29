import type { ReactNode } from 'react';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatConversation, ChatMessage, ChatTransport, ChatUser } from './chat.type.ts';
import type { Deferred } from '../test/chat-v2-backend.ts';
import type { ChatThread } from './use-chat-thread.ts';

import { API, conversation as remoteConversation, deferred, FakeBackend, FakeWs, flush, graphqlError, ok, remoteMessage } from '../test/chat-v2-backend.ts';
import { ChatBox } from './chat-box.tsx';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider, useChat } from './chat-provider.tsx';
import { ChatTransportError, getFailureReason } from './chat-transport.error.ts';
import { CHAT_V2_CAPABILITIES, ChatV2Transport } from './chat-v2.transport.ts';
import { ChatWindow } from './chat-window.tsx';
import { useChatThread } from './use-chat-thread.ts';

const ME = { id: 'me', name: 'Me' };

describe('useChatThread', () => {
    let transport: MockChatTransport;
    let conversation: ChatConversation;

    function wrapper({ children }: { children?: ReactNode }) {
        return <ChatProvider transport={transport} me={ME}>{children}</ChatProvider>;
    }

    async function renderThread(target: ChatConversation = conversation) {
        const view = renderHook(() => useChatThread(target), { wrapper });

        await waitFor(() => expect(view.result.current.status).toBe('ready'));

        return view;
    }

    beforeEach(async () => {
        URL.createObjectURL = vi.fn(() => 'blob:local');
        URL.revokeObjectURL = vi.fn();
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
        await transport.connect(ME);
        conversation = await transport.openConversation({ orderId: '48213', orderCode: 'CNL-48213' });
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
        vi.restoreAllMocks();
    });

    it('shows a sent message immediately, then replaces it with the saved one', async () => {
        const { result } = await renderThread();
        const before = result.current.messages.length;

        act(() => result.current.sendText('hello'));

        expect(result.current.messages).toHaveLength(before + 1);
        expect(result.current.messages.at(-1)?.delivery).toBe('sending');

        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('sent'));
        expect(result.current.messages).toHaveLength(before + 1);
        expect(result.current.messages.at(-1)?.text).toBe('hello');
    });

    it('marks a failed send, and retry delivers that same message once', async () => {
        const { result } = await renderThread();
        const before = result.current.messages.length;

        transport.setFailSends(true);
        act(() => result.current.sendText('hello'));
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('failed'));

        transport.setFailSends(false);
        act(() => result.current.retrySend(result.current.messages.at(-1)!.clientId!));
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('sent'));

        expect(result.current.messages).toHaveLength(before + 1);
    });

    it('shows my reaction at once and takes it back when the server refuses it', async () => {
        const { result } = await renderThread();
        const target = result.current.messages.find(message => message.delivery === 'sent')!;
        let refuse: (error: Error) => void = () => undefined;

        vi.spyOn(transport, 'toggleReaction').mockImplementation(() => new Promise((_resolve, reject) => {
            refuse = reject;
        }));

        let pending: Promise<void> = Promise.resolve();

        act(() => {
            pending = result.current.toggleReaction(target.id, '👍').catch(() => undefined);
        });

        const shown = result.current.messages.find(message => message.id === target.id)!;

        expect(shown.reactions).toContainEqual(expect.objectContaining({ emoji: '👍', mine: true, count: 1, names: [ME.name] }));

        await act(async () => {
            refuse(new ChatTransportError('rateLimited'));
            await pending;
        });

        expect(result.current.messages.find(message => message.id === target.id)?.reactions).toEqual(target.reactions);
    });

    it('removes a failed message when discarded', async () => {
        const { result } = await renderThread();
        const before = result.current.messages.length;

        transport.setFailSends(true);
        act(() => result.current.sendText('hello'));
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('failed'));

        act(() => result.current.discardFailed(result.current.messages.at(-1)!.clientId!));

        expect(result.current.messages).toHaveLength(before);
    });

    it('refuses an invalid file without adding a message', async () => {
        const { result } = await renderThread();
        const before = result.current.messages.length;
        let error: string | undefined;

        act(() => {
            error = result.current.sendFile(new File(['x'], 'virus.exe'));
        });

        expect(error).toBe('attachmentBlocked');
        expect(result.current.messages).toHaveLength(before);
    });

    it('refuses a non-image when the backend only takes images', async () => {
        transport.capabilities = CHAT_V2_CAPABILITIES;

        const { result } = await renderThread();
        let error: string | undefined;

        act(() => {
            error = result.current.sendFile(new File(['x'], 'receipt.pdf', { type: 'application/pdf' }));
        });

        expect(error).toBe('attachmentUnsupported');
    });

    it('keeps the reason a send failed', async () => {
        vi.spyOn(transport, 'sendMessage').mockRejectedValueOnce(new ChatTransportError('orderUnpaid'));

        const { result } = await renderThread();

        act(() => result.current.sendText('hello'));

        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('failed'));
        expect(result.current.messages.at(-1)?.failureReason).toBe('orderUnpaid');
    });

    it('uploads the image again when the retry follows an expired upload', async () => {
        const upload = vi.spyOn(transport, 'uploadAttachment');
        const send = vi.spyOn(transport, 'sendMessage').mockRejectedValueOnce(new ChatTransportError('attachmentExpired'));
        const { result } = await renderThread();

        act(() => {
            result.current.sendFile(new File(['x'], 'a.png', { type: 'image/png' }));
        });
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('failed'));

        act(() => result.current.retrySend(result.current.messages.at(-1)!.clientId!));
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('sent'));

        expect(upload).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenCalledTimes(2);
    });

    it('doesn\'t upload again when only the send failed', async () => {
        const upload = vi.spyOn(transport, 'uploadAttachment');

        vi.spyOn(transport, 'sendMessage').mockRejectedValueOnce(new ChatTransportError('temporary'));

        const { result } = await renderThread();

        act(() => {
            result.current.sendFile(new File(['x'], 'a.png', { type: 'image/png' }));
        });
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('failed'));

        act(() => result.current.retrySend(result.current.messages.at(-1)!.clientId!));
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('sent'));

        expect(upload).toHaveBeenCalledTimes(1);
    });

    it('uploads a photo and sends it as an image message', async () => {
        const { result } = await renderThread();

        act(() => {
            result.current.sendFile(new File(['x'], 'a.png', { type: 'image/png' }));
        });

        expect(result.current.messages.at(-1)?.kind).toBe('image');
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('sent'));
        expect(result.current.messages.at(-1)?.attachment?.name).toBe('a.png');
    });

    it('keeps the local preview when the server returns no image URL', async () => {
        vi.spyOn(transport, 'uploadAttachment').mockResolvedValueOnce({ id: 'att-1', url: '', name: 'a.png', size: 1, mimeType: 'image/png', isProtected: true });

        const { result } = await renderThread();

        act(() => {
            result.current.sendFile(new File(['x'], 'a.png', { type: 'image/png' }));
        });
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('sent'));

        expect(result.current.messages.at(-1)?.attachment).toMatchObject({ url: 'blob:local', isProtected: false });
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    });

    it('frees the local preview when a failed photo is discarded', async () => {
        vi.spyOn(transport, 'sendMessage').mockRejectedValueOnce(new ChatTransportError('temporary'));

        const { result } = await renderThread();

        act(() => {
            result.current.sendFile(new File(['x'], 'a.png', { type: 'image/png' }));
        });
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('failed'));
        act(() => result.current.discardFailed(result.current.messages.at(-1)!.clientId!));

        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local');
    });

    it('pages back from the oldest saved message, not from one still being sent', async () => {
        const general = await transport.openConversation({});
        const { result } = await renderThread(general);
        const oldestSaved = result.current.messages[0]!;
        const list = vi.spyOn(transport, 'listMessages');

        transport.setFailSends(true);
        // An unsent copy timestamped before everything, as a client clock running behind would.
        vi.setSystemTime(new Date('2000-01-01T00:00:00Z'));
        act(() => result.current.sendText('early'));
        vi.useRealTimers();
        await waitFor(() => expect(result.current.messages[0]?.text).toBe('early'));

        await act(() => result.current.loadOlder());

        expect(list).toHaveBeenLastCalledWith(general.id, expect.objectContaining({ beforeId: oldestSaved.id }));
    });

    it('quotes the replied message', async () => {
        const { result } = await renderThread();
        const original = result.current.messages[0]!;

        act(() => result.current.sendText('answer', original));
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('sent'));

        expect(result.current.messages.at(-1)?.replyTo?.messageId).toBe(original.id);
    });

    it('edits and deletes a message', async () => {
        const { result } = await renderThread();

        act(() => result.current.sendText('first'));
        await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe('sent'));
        const { id } = result.current.messages.at(-1)!;

        await act(() => result.current.editMessage(id, 'second'));
        expect(result.current.messages.at(-1)?.text).toBe('second');
        expect(result.current.messages.at(-1)?.editedAt).toBeDefined();

        await act(() => result.current.deleteMessage(id));
        expect(result.current.messages.at(-1)?.deletedAt).toBeDefined();
        expect(result.current.messages.at(-1)?.text).toBe('');
    });

    it('adds and removes my reaction', async () => {
        const { result } = await renderThread();
        const { id } = result.current.messages[0]!;

        await act(() => result.current.toggleReaction(id, '🔥'));
        expect(result.current.messages[0]?.reactions).toEqual([{ emoji: '🔥', userIds: ['me'] }]);

        await act(() => result.current.toggleReaction(id, '🔥'));
        expect(result.current.messages[0]?.reactions).toEqual([]);
    });

    it('receives messages from support and ignores other conversations', async () => {
        const { result } = await renderThread();
        const before = result.current.messages.length;

        act(() => transport.simulateIncoming(`GENERAL-${ME.id}`, 'elsewhere'));
        act(() => transport.simulateIncoming(conversation.id, 'for this thread'));

        await waitFor(() => expect(result.current.messages).toHaveLength(before + 1));
        expect(result.current.messages.at(-1)?.text).toBe('for this thread');
    });

    it('sets the unread divider on the first unread message', async () => {
        const { result } = await renderThread();

        expect(result.current.unreadAnchorId).toBe(result.current.messages[2]?.id);
    });

    it('loads older pages oldest-first without duplicates', async () => {
        const general = await transport.openConversation({});
        const { result } = await renderThread(general);

        expect(result.current.messages).toHaveLength(30);
        expect(result.current.hasMore).toBe(true);

        await act(() => result.current.loadOlder());
        await waitFor(() => expect(result.current.messages).toHaveLength(60));

        const ids = result.current.messages.map(message => message.id);

        expect(new Set(ids).size).toBe(60);
        expect(result.current.hasMore).toBe(false);
    });

    it('loads history until a search result is available', async () => {
        const general = await transport.openConversation({});
        const { result } = await renderThread(general);
        const [oldest] = (await transport.listMessages(general.id, { limit: 60 })).messages;

        expect(result.current.messages.some(message => message.id === oldest!.id)).toBe(false);

        let found = false;

        await act(async () => {
            found = await result.current.ensureLoaded(oldest!.id);
        });

        expect(found).toBe(true);
        await waitFor(() => expect(result.current.messages.some(message => message.id === oldest!.id)).toBe(true));
    });

    it('marks read once per latest message', async () => {
        const markRead = vi.spyOn(transport, 'markRead');
        const { result } = await renderThread();

        act(() => result.current.markRead());
        act(() => result.current.markRead());

        expect(markRead).toHaveBeenCalledTimes(1);
    });

    it('moves read ticks forward when support reads', async () => {
        const auto = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: true });

        transport = auto;
        await auto.connect(ME);
        const { result } = await renderThread(await auto.openConversation({ orderId: '48213' }));
        const before = result.current.peerLastReadAt;

        act(() => result.current.sendText('hello'));

        await waitFor(() => expect(result.current.peerLastReadAt).not.toBe(before));
    });

    it('shows an error state when history can\'t load, and retry recovers', async () => {
        const spy = vi.spyOn(transport, 'listMessages').mockRejectedValueOnce(new Error('boom'));
        const { result } = renderHook(() => useChatThread(conversation), { wrapper });

        await waitFor(() => expect(result.current.status).toBe('error'));

        act(() => result.current.retryLoad());
        await waitFor(() => expect(result.current.status).toBe('ready'));
        expect(spy).toHaveBeenCalledTimes(2);
    });

    it('records loadFailure when listMessages rejects with a ChatTransportError', async () => {
        vi.spyOn(transport, 'listMessages').mockRejectedValueOnce(new ChatTransportError('migrating'));
        const { result } = renderHook(() => useChatThread(conversation), { wrapper });

        await waitFor(() => expect(result.current.status).toBe('error'));
        expect(result.current.loadFailure).toBe('migrating');

        act(() => result.current.retryLoad());
        await waitFor(() => expect(result.current.status).toBe('ready'));
        expect(result.current.loadFailure).toBeUndefined();
    });
});

/** The hook as a chat window uses it: mounted while its chat is open. */
function OpenThread({ conversation, onThread }: { conversation: ChatConversation; onThread: (thread: ChatThread) => void }) {
    const { watchConversation } = useChat();
    const thread = useChatThread(conversation);

    useEffect(() => watchConversation(conversation.id), [watchConversation, conversation.id]);
    useEffect(() => {
        onThread(thread);
    });

    return null;
}

/** Opens and leaves chats while the provider stays mounted, as an app does. */
function mountChats(transport: ChatTransport, me: ChatUser) {
    let thread: ChatThread | undefined;
    let openings = 0;
    const tree = (children?: ReactNode) => <ChatProvider transport={transport} me={me}>{children}</ChatProvider>;
    const view = render(tree());

    return {
        thread: () => thread!,
        ids: () => thread!.messages.map(message => message.id),
        /** `sameWindow` keeps the mounted hook and only gives it another chat. */
        async open(conversation: ChatConversation, { sameWindow = false } = {}) {
            openings += sameWindow ? 0 : 1;
            thread = undefined;
            view.rerender(tree(<OpenThread key={openings} conversation={conversation} onThread={next => (thread = next)} />));
            await waitFor(() => expect(thread?.status).toBe('ready'));
        },
        leave() {
            view.rerender(tree());
        },
    };
}

describe('jumping to an older message', () => {
    let transport: MockChatTransport;
    let general: ChatConversation;
    let order: ChatConversation;
    /** Pages asked for before a message, oldest-first ids. */
    let olderReads: string[];
    /** Set to hold the next older page until it is settled. */
    let holdOlder: Deferred<void> | undefined;

    beforeEach(async () => {
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
        await transport.connect(ME);
        general = await transport.openConversation({});
        order = await transport.openConversation({ orderId: '48213', orderCode: 'CNL-48213' });
        olderReads = [];
        holdOlder = undefined;
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    /** Gives the general chat `count` messages from support, `m-1` the oldest. */
    function serveHistory(count: number, last: Partial<ChatMessage> = {}) {
        const history = Array.from({ length: count }, (_, index): ChatMessage => ({
            id: `m-${index + 1}`,
            conversationId: general.id,
            senderId: 'agent-1',
            senderName: 'Mai',
            kind: 'text',
            text: `message ${index + 1}`,
            reactions: [],
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
            delivery: 'sent',
            ...(index === count - 1 ? last : {}),
        }));
        const list = transport.listMessages;

        transport.listMessages = async (conversationId, options = {}) => {
            if (conversationId !== general.id) {
                return list(conversationId, options);
            }

            const { beforeId, limit = 30 } = options;
            const end = beforeId ? history.findIndex(message => message.id === beforeId) : history.length;
            const start = Math.max(0, end - limit);

            if (beforeId) {
                const held = holdOlder;

                holdOlder = undefined;
                olderReads.push(beforeId);
                await held?.promise;
            }

            return { messages: history.slice(start, end), hasMore: start > 0 };
        };
    }

    describe('A1 a chat left during the jump and opened again (Chat v2)', () => {
        const AGENT = { id: 'agent-7', name: 'An' };
        const id = (number: number) => `m-${String(number).padStart(3, '0')}`;
        let backend: FakeBackend;
        let staff: ChatV2Transport;
        let chats: ReturnType<typeof mountChats>;
        let chat: ChatConversation;
        /** How many customer messages are saved. */
        let saved: number;
        /** How many more reads of the newest page succeed: the background refetch after a load may not. */
        let newestReads: number;
        let page70: Deferred<void>;
        let jumped: Promise<boolean>;

        const cursorReads = (cursor: string) => backend.calls.filter(call => call.operationName === 'GetChatV2Messages' && call.variables.input?.['cursor'] === cursor).length;
        const pressDone = async () => {
            let outcome: string | undefined;

            await act(async () => {
                outcome = await staff.markDone(chat.id).then(() => 'done', getFailureReason);
                await flush();
            });

            return outcome;
        };

        /**
         * The chat was complete up to message 5. 95 more came, and only the newest page of them has
         * loaded when a jump to message 2 is started and the chat is left and opened again.
         */
        beforeEach(async () => {
            backend = new FakeBackend();
            page70 = deferred();
            saved = 5;
            newestReads = Infinity;

            const remote = () => remoteConversation({ id: 'conv-1', latestMessageSequence: `seq-${id(saved)}` });

            backend.on('GetChatV2Conversations', () => ok('chatV2Conversations', { items: [remote()], nextCursor: null }));
            backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', remote()));
            backend.on('MarkChatV2Done', () => ok('markChatV2Done', { kind: 'COMPLETED', changed: true, done: true, doneRevision: 1 }));
            backend.on('GetChatV2Messages', async ({ variables }) => {
                const { cursor, limit } = variables.input as { cursor?: string; limit: number };

                if (!cursor && limit === 30 && newestReads-- <= 0) {
                    return graphqlError('INVALID_INPUT', 'Refused.');
                }
                if (cursor === '70') {
                    await page70.promise;
                }

                const end = cursor ? Number(cursor) : saved;
                const start = Math.max(0, end - limit);
                const items = Array.from({ length: end - start }, (_, index) => remoteMessage(id(start + index + 1), `seq-${id(start + index + 1)}`, {
                    kind: 'CUSTOMER',
                    authorId: 'cust-1',
                    sentAt: new Date(Date.UTC(2026, 10, 27, 0, start + index)).toISOString(),
                }));

                return ok('chatV2Messages', { items, nextCursor: start > 0 ? String(start) : null });
            });
            staff = new ChatV2Transport({
                audience: 'STAFF',
                graphqlUrl: `${API}/graphql`,
                graphqlWsUrl: 'ws://api.test/graphql',
                apiOrigin: API,
                fetch: backend.fetch,
                createWsClient: new FakeWs().create,
                sleep: async () => undefined,
            });

            let isConnected = false;

            staff.subscribe((event) => {
                isConnected ||= event.type === 'connection' && event.status === 'connected';
            });
            chats = mountChats(staff, AGENT);
            await waitFor(() => expect(isConnected).toBe(true));
            chat = (await staff.listConversations())[0]!;
            await chats.open(chat);
            await act(flush);
            chats.leave();

            saved = 100;
            newestReads = 1;
            await chats.open(chat);
            await act(flush);
            expect(chats.ids()).toHaveLength(30);

            jumped = chats.thread().ensureLoaded(id(2));
            await act(flush);
            expect(cursorReads('70')).toBe(1);
            chats.leave();
            newestReads = 1;
            await chats.open(chat);
            await act(flush);
            page70.resolve();
            await act(flush);
        });

        afterEach(() => {
            cleanup();
            staff.disconnect();
        });

        it('A1 stops the old jump: it asks for no further page and finds nothing', async () => {
            expect(cursorReads('40')).toBe(0);
            expect(await jumped).toBe(false);
            expect(chats.ids()).toHaveLength(30);
        });

        it('A1 refuses Done until every message it covers was displayed in this opening', async () => {
            await jumped;
            newestReads = Infinity;

            expect(await pressDone()).toBe('staleState');
            expect(await pressDone()).toBe('done');
            expect(chats.ids()).toEqual(expect.arrayContaining(Array.from({ length: 95 }, (_, index) => id(index + 6))));
        });
    });

    it('A2 loads the pages up to a quoted message and highlights it when the chat stays open', async () => {
        const restore = [
            vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000),
            vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300),
        ];

        vi.stubGlobal('CSS', { escape: (value: string) => value });
        window.matchMedia ??= vi.fn().mockImplementation(() => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
        }));
        globalThis.ResizeObserver ??= class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        serveHistory(100, { replyTo: { messageId: 'm-5', senderName: 'Mai', kind: 'text', text: 'the quoted one' } });

        try {
            render(<ChatProvider transport={transport} me={ME}><ChatBox /></ChatProvider>);
            fireEvent.click(await screen.findByRole('button', { name: /the quoted one/ }, { timeout: 10_000 }));

            await waitFor(() => expect(document.querySelector('[data-message-id="m-5"] .group')?.className).toContain('ring-2'));
            expect(olderReads).toEqual(['m-71', 'm-41', 'm-11']);
        }
        finally {
            restore.forEach(spy => spy.mockRestore());
        }
    }, 15_000);

    it('A3 passes on a page that fails, keeps what is shown, and can jump again', async () => {
        serveHistory(100);
        const chats = mountChats(transport, ME);

        await chats.open(general);
        holdOlder = deferred();
        holdOlder.reject(new ChatTransportError('temporary'));

        await act(async () => expect(await chats.thread().ensureLoaded('m-5').catch(getFailureReason)).toBe('temporary'));
        expect(chats.ids()).toHaveLength(30);

        await act(async () => expect(await chats.thread().ensureLoaded('m-5')).toBe(true));
        expect(chats.ids()).toContain('m-5');
    });

    it.each([
        ['each in its own window', false],
        ['in the same window', true],
    ])('A4 stops a jump when the agent goes to another chat and back, %s', async (_name, sameWindow) => {
        serveHistory(100);
        const chats = mountChats(transport, ME);

        await chats.open(general);

        const page = deferred();

        holdOlder = page;

        const jumped = chats.thread().ensureLoaded('m-5');

        await chats.open(order, { sameWindow });
        await chats.open(general, { sameWindow });
        olderReads.length = 0;
        await act(async () => {
            page.resolve();
            await flush();
        });

        expect(olderReads).toEqual([]);
        expect(await jumped).toBe(false);
    });

    it('A5 breaks nothing when the page fails after the chat was left', async () => {
        serveHistory(100);
        const chats = mountChats(transport, ME);

        await chats.open(general);

        const page = deferred();

        holdOlder = page;

        const jumped = chats.thread().ensureLoaded('m-5').catch(() => false);

        chats.leave();
        await chats.open(general);
        olderReads.length = 0;
        await act(async () => {
            page.reject(new ChatTransportError('temporary'));
            await flush();
        });

        expect(await jumped).toBe(false);
        expect(olderReads).toEqual([]);
        expect(chats.thread().status).toBe('ready');
        expect(chats.ids()).toHaveLength(30);
    });

    it.each([
        ['A6 finds a message that is already loaded without asking for a page', 100, 'm-90', true, 0],
        ['A7 gives up when the history has no such message', 70, 'gone', false, 2],
        ['A8 gives up after 20 pages', 2000, 'm-1', false, 20],
    ])('%s', async (_name, count, target, isFound, reads) => {
        serveHistory(count);
        const chats = mountChats(transport, ME);

        await chats.open(general);
        await act(async () => expect(await chats.thread().ensureLoaded(target)).toBe(isFound));

        expect(olderReads).toHaveLength(reads);
    });

    describe('a mounted window given another chat', () => {
        const shownOfGeneral = () => screen.queryAllByText(/^message \d+$/).length;

        /** The general chat has loaded its newest page and is reading the one before it. */
        async function giveOrder() {
            const older = deferred();
            const tree = (conversation: ChatConversation) => <ChatProvider transport={transport} me={ME}><ChatWindow conversation={conversation} /></ChatProvider>;

            window.matchMedia ??= vi.fn().mockImplementation(() => ({
                matches: false,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                addListener: vi.fn(),
                removeListener: vi.fn(),
            }));
            globalThis.ResizeObserver ??= class {
                observe() {}
                unobserve() {}
                disconnect() {}
            };
            serveHistory(100);
            holdOlder = older;

            const view = render(tree(general));

            await screen.findByText('message 100', undefined, { timeout: 10_000 });
            expect(shownOfGeneral()).toBe(30);
            // At the top, the list asks for older messages.
            fireEvent.scroll(screen.getByRole('log'));
            await waitFor(() => expect(olderReads).toEqual(['m-71']));
            view.rerender(tree(order));
            await screen.findByText('Hi, how long will delivery take?');

            return older;
        }

        it('F10 shows none of the previous chat\'s messages', async () => {
            await giveOrder();

            expect(shownOfGeneral()).toBe(0);
        }, 15_000);

        it('F10 adds nothing when an older page of the previous chat arrives late', async () => {
            const older = await giveOrder();
            const before = shownOfGeneral();

            await act(async () => {
                older.resolve();
                await flush();
            });

            expect(shownOfGeneral()).toBe(before);
            expect(screen.getByText('Hi, how long will delivery take?')).toBeTruthy();
        }, 15_000);
    });
});

/** Cases C1-C10 of the 0.7.24 plan. */
describe('a message read with its send key (Chat v2)', () => {
    const CUSTOMER = { id: 'cust-1', name: 'Linh' };
    const SEND = 'SendChatV2Message';
    const lost = () => {
        throw new TypeError('Failed to fetch');
    };
    let backend: FakeBackend;
    let ws: FakeWs;
    let transport: ChatV2Transport;
    let conversation: ChatConversation;
    /** What the server has, oldest first. */
    let saved: Array<Record<string, unknown>>;
    /** Whether the server saves the send, and what it answers (or not). */
    let save: () => boolean;
    let answer: (result: unknown) => unknown;
    const onMessageSent = vi.fn();

    /** As the API: the key only to the author, and only when asked for. */
    const page = (query: string | undefined, items = saved) => items.map(({ sendKey, ...message }) => ({
        ...message, ...(query?.includes('sendKey') ? { sendKey: message['authorId'] === CUSTOMER.id ? sendKey : null } : {}),
    }));

    beforeEach(async () => {
        let nextUrl = 0;

        URL.createObjectURL = vi.fn(() => `blob:local-${(nextUrl += 1)}`);
        URL.revokeObjectURL = vi.fn();
        onMessageSent.mockClear();
        saved = [remoteMessage('m-1', 's-01')];
        save = () => true;
        answer = result => ok('sendChatV2Message', result);
        backend = new FakeBackend();
        backend.setLevel('messageSendKey');
        ws = new FakeWs();
        const chat = () => remoteConversation({ channel: 'ORDER', orderId: 'o-1', latestMessageSequence: saved.at(-1)!['sequence'] });

        for (const name of ['GetChatV2Conversation', 'GetChatV2ConversationWithReceipts']) {
            backend.on(name, () => ok('chatV2Conversation', chat()));
        }
        for (const name of ['GetChatV2Messages', 'GetChatV2MessagesWithReactions']) {
            backend.on(name, ({ query }) => ok('chatV2Messages', { items: page(query), nextCursor: null }));
        }
        backend.on('GetChatV2CustomerUnread', () => ok('chatV2CustomerUnread', { unreadCount: 0, unreadCountCapped: false, items: [] }));
        backend.on(SEND, ({ variables: { input } }) => {
            const { sendKey } = input!;
            let message = saved.find(item => item['sendKey'] === sendKey);

            if (!message && save()) {
                const number = saved.length + 1;

                message = remoteMessage(`m-${number}`, `s-0${number}`, { authorId: CUSTOMER.id, authorName: null, kind: 'CUSTOMER', body: input!['text'], sendKey, sentAt: new Date().toISOString() });
                saved.push(message);
            }

            return answer({ kind: 'CREATED', conversationId: remoteConversation().id, messageId: message?.['id'], sequence: message?.['sequence'], sentAt: message?.['sentAt'] });
        });
        transport = new ChatV2Transport({
            graphqlUrl: `${API}/graphql`, graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: API, fetch: backend.fetch, createWsClient: ws.create, sleep: async () => undefined,
        });
        await transport.connect(CUSTOMER);
        conversation = await transport.openConversation({ orderId: 'o-1' });
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
        vi.restoreAllMocks();
    });

    /** As in the app, the chat opens once it is connected. */
    function Connected({ children }: { children?: ReactNode }) {
        return useChat().connection === 'connected' ? children : null;
    }

    async function openThread() {
        const { result } = renderHook(() => useChatThread(conversation), {
            wrapper: ({ children }: { children?: ReactNode }) => (
                <ChatProvider transport={transport} me={CUSTOMER} onMessageSent={onMessageSent}><Connected>{children}</Connected></ChatProvider>
            ),
        });

        await waitFor(() => expect(result.current?.status).toBe('ready'));
        await act(flush);
        transport.watch(conversation.id);
        await act(flush);

        return {
            result,
            /** What each of my bubbles shows. */
            mine: () => result.current.messages.filter(message => message.senderId === CUSTOMER.id).map(({ text, delivery }) => `${text}: ${delivery}`),
        };
    }

    /** The live update that makes the open chat read its newest messages again. */
    const hint = () => ws.active.find(({ payload }) => payload.query.includes('chatV2Updates('))!.sink.next({ data: { chatV2Updates: { kind: 'MESSAGE', conversationId: remoteConversation().id } } });

    async function refetch() {
        hint();
        await act(flush);
    }

    const keysSent = () => backend.calls.filter(call => call.operationName === SEND).map(call => call.variables.input?.['sendKey']);

    it('C1 a "Not sent" message that was saved becomes that one message, sent, and can\'t be sent again', async () => {
        const { result, mine } = await openThread();

        answer = lost;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed']));
        const { clientId } = result.current.messages.at(-1)!;
        const sends = keysSent().length;

        await refetch();
        expect(mine()).toEqual(['hi: sent']);
        expect(result.current.messages.at(-1)).toMatchObject({ id: 'm-2', clientId, sequence: 's-02' });
        expect(result.current.messages.at(-1)).not.toHaveProperty('failureReason');
        expect(onMessageSent).toHaveBeenCalledTimes(1);
        expect(onMessageSent).toHaveBeenCalledWith(expect.objectContaining({ id: conversation.id }), expect.objectContaining({ id: 'm-2', text: 'hi' }));

        act(() => {
            result.current.retrySend(clientId!);
            result.current.discardFailed(clientId!);
        });
        await refetch();
        expect(keysSent()).toHaveLength(sends);
        expect(mine()).toEqual(['hi: sent']);
        expect(onMessageSent).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['is confirmed', (result: unknown) => ok('sendChatV2Message', result)],
        ['is lost', lost],
        ['refuses', () => graphqlError('RATE_LIMITED', 'Slow down.')],
    ])('C2 a message that shows while its send still waits stays one sent message when the answer %s', async (_name, finish) => {
        const { result, mine } = await openThread();
        const gate = deferred();

        answer = async (response) => {
            await gate.promise;

            return finish(response);
        };
        act(() => result.current.sendText('hi'));
        expect(mine()).toEqual(['hi: sending']);
        await act(flush);
        await refetch();
        expect(mine()).toEqual(['hi: sent']);
        expect(onMessageSent).toHaveBeenCalledTimes(1);

        gate.resolve();
        await act(flush);
        await act(flush);
        expect(mine()).toEqual(['hi: sent']);
        expect(result.current.messages).toHaveLength(2);
        expect(onMessageSent).toHaveBeenCalledTimes(1);
    });

    it('C3 someone else\'s message with the same text takes nothing\'s place', async () => {
        const { result, mine } = await openThread();

        save = () => false;
        answer = lost;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed']));
        saved.push(remoteMessage('m-9', 's-09', { body: 'hi', sendKey: result.current.messages.at(-1)!.clientId }));
        await refetch();

        expect(mine()).toEqual(['hi: failed']);
        expect(result.current.messages.map(({ id }) => id)).toContain('m-9');
        expect(onMessageSent).not.toHaveBeenCalled();
    });

    it('C4 of two messages that read the same, only the saved one counts as sent', async () => {
        const { result, mine } = await openThread();

        save = () => false;
        answer = lost;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed']));
        const first = result.current.messages.at(-1)!.clientId!;

        save = () => true;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed', 'hi: failed']));
        await refetch();

        expect(result.current.messages.find(message => message.clientId === first)?.delivery).toBe('failed');
        expect([...mine()].sort()).toEqual(['hi: failed', 'hi: sent']);
        expect(onMessageSent).toHaveBeenCalledTimes(1);

        // The other one still can be sent.
        answer = result => ok('sendChatV2Message', result);
        act(() => result.current.retrySend(first));
        await waitFor(() => expect(mine()).toEqual(['hi: sent', 'hi: sent']));
    });

    it('C5 Retry pressed before the saved message arrives: one message, saved once', async () => {
        const { result, mine } = await openThread();

        answer = lost;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed']));
        const { clientId } = result.current.messages.at(-1)!;
        const gate = deferred();

        answer = async () => {
            await gate.promise;

            return lost();
        };
        act(() => result.current.retrySend(clientId!));
        expect(mine()).toEqual(['hi: sending']);
        await refetch();
        expect(mine()).toEqual(['hi: sent']);

        const sends = keysSent().length;

        act(() => result.current.retrySend(clientId!));
        gate.resolve();
        await act(flush);
        await act(flush);
        expect(mine()).toEqual(['hi: sent']);
        // The repeat of the lost Retry itself, with the same key.
        expect(keysSent().length).toBeLessThanOrEqual(sends + 1);
        expect(new Set(keysSent())).toEqual(new Set([clientId]));
        expect(saved).toHaveLength(2);
        expect(onMessageSent).toHaveBeenCalledTimes(1);
    });

    it('C5 Retry pressed right as it arrives, before it is on screen, sends nothing', async () => {
        const { result, mine } = await openThread();

        answer = lost;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed']));
        const { clientId } = result.current.messages.at(-1)!;
        const sends = keysSent().length;
        const retry = result.current.retrySend;
        const leave = transport.subscribe((event) => {
            if (event.type === 'message:new') {
                retry(clientId!);
            }
        });

        await refetch();
        leave();
        expect(mine()).toEqual(['hi: sent']);
        expect(keysSent()).toHaveLength(sends);
    });

    it('C7 a backend without send keys: one rejected read, one look, then as before', async () => {
        backend.setLevel('doneAt');
        backend.calls.length = 0;
        const { result, mine } = await openThread();

        expect(backend.calls.filter(call => call.isRejected).map(call => call.operationName)).toEqual(['GetChatV2MessagesWithReactions', 'GetChatV2CapabilitiesSendKey']);
        expect(backend.looks).toEqual(['GetChatV2CapabilitiesSendKey', 'GetChatV2CapabilitiesWelcomeFallback']);

        answer = lost;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed']));
        await refetch();
        expect(mine()).toEqual(expect.arrayContaining(['hi: failed', 'hi: sent']));
        expect(backend.looks).toHaveLength(2);

        // Retry is answered with the saved message, which makes them one.
        answer = response => ok('sendChatV2Message', response);
        act(() => result.current.retrySend(result.current.messages.find(message => message.delivery === 'failed')!.clientId!));
        await waitFor(() => expect(mine()).toEqual(['hi: sent']));
        expect(onMessageSent).toHaveBeenCalledTimes(1);
    });

    describe('on screen already when the backend gets send keys', () => {
        /** The chat stays open while the backend is updated; the message is on screen without its key and as "Not sent". */
        async function update(send: (thread: Awaited<ReturnType<typeof openThread>>) => Promise<void>) {
            backend.setLevel('doneAt');
            const thread = await openThread();

            answer = lost;
            await send(thread);
            await refetch();
            expect(thread.mine()).toHaveLength(2);
            expect(onMessageSent).not.toHaveBeenCalled();

            backend.setLevel('messageSendKey');
            const updated = vi.fn();

            transport.subscribe(event => event.type === 'message:updated' && updated(event.message.id));
            // As after a reconnect: a look, then every open chat is read again.
            await act(async () => {
                await transport.connect(CUSTOMER);
                await flush();
            });
            await refetch();
            await refetch();

            return { ...thread, updated };
        }

        it('C7 a "Not sent" message and its saved copy become one, once', async () => {
            const { result, mine, updated } = await update(async ({ result, mine }) => {
                act(() => result.current.sendText('hi'));
                await waitFor(() => expect(mine()).toEqual(['hi: failed']));
            });

            expect(mine()).toEqual(['hi: sent']);
            expect(result.current.messages.map(({ id }) => id)).toEqual(['m-1', 'm-2']);
            expect(updated.mock.calls).toEqual([['m-2']]);
            expect(onMessageSent).toHaveBeenCalledTimes(1);

            const sends = keysSent().length;

            act(() => result.current.retrySend(result.current.messages.at(-1)!.clientId!));
            await act(flush);
            expect(keysSent()).toHaveLength(sends);
        });

        it('C7 a message sent as usual is not updated for its key', async () => {
            const { result, mine } = await openThread();
            const updated = vi.fn();

            transport.subscribe(event => event.type === 'message:updated' && updated());
            act(() => result.current.sendText('hi'));
            await waitFor(() => expect(mine()).toEqual(['hi: sent']));
            await refetch();
            backend.setLevel('doneAt');
            await refetch();

            expect(mine()).toEqual(['hi: sent']);
            expect(updated).not.toHaveBeenCalled();
            expect(onMessageSent).toHaveBeenCalledTimes(1);
        });
    });

    it('C8 a single photo that shows while its send still waits: its preview is freed once, and the answer brings it back no more', async () => {
        const { result, mine } = await openThread();
        const gate = deferred();
        const attachment = { id: 'a-1', kind: 'IMAGE', fileName: null, available: true, byteSize: 10, format: 'JPEG', width: 1, height: 1, mime: 'image/jpeg', originalUrl: '/rest/a-1' };

        vi.spyOn(transport, 'uploadAttachment').mockResolvedValue({ id: 'a-1', url: '', name: 'a.jpg', size: 10, mimeType: 'image/jpeg' });
        answer = async (response) => {
            await gate.promise;

            return ok('sendChatV2Message', response);
        };
        act(() => {
            result.current.sendFile(new File(['x'], 'a.jpg', { type: 'image/jpeg' }));
        });
        await act(flush);
        Object.assign(saved.at(-1)!, { attachments: [attachment] });
        await refetch();
        expect(mine()).toEqual([': sent']);
        expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);

        gate.resolve();
        await act(flush);
        expect(mine()).toEqual([': sent']);
        expect(result.current.messages.at(-1)?.attachments).toEqual([expect.objectContaining({ id: 'a-1', url: `${API}/rest/a-1` })]);
        expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
        expect(onMessageSent).toHaveBeenCalledTimes(1);
    });

    it('C9 loading the chat again finds it: the saved copy takes the place of the "Not sent" one', async () => {
        const { result, mine } = await openThread();

        answer = lost;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed']));
        const { clientId } = result.current.messages.at(-1)!;

        act(() => result.current.retryLoad());
        await waitFor(() => expect(mine()).toEqual(['hi: sent']));
        expect(result.current.messages.at(-1)).toMatchObject({ id: 'm-2', clientId });
        act(() => result.current.retrySend(clientId!));
        await act(flush);
        expect(mine()).toEqual(['hi: sent']);
        expect(onMessageSent).toHaveBeenCalledTimes(1);
    });

    it('C10 an older page finds it too', async () => {
        const read = ({ query, variables: { input } }: { query?: string; variables: { input?: Record<string, unknown> } }) => (input?.['cursor']
            ? ok('chatV2Messages', { items: page(query, saved.slice(1)), nextCursor: null })
            : ok('chatV2Messages', { items: page(query, [remoteMessage('m-8', 's-08')]), nextCursor: 'older' }));

        backend.on('GetChatV2MessagesWithReactions', read);
        const { result, mine } = await openThread();

        answer = lost;
        act(() => result.current.sendText('hi'));
        await waitFor(() => expect(mine()).toEqual(['hi: failed']));
        await act(() => result.current.loadOlder());

        expect(mine()).toEqual(['hi: sent']);
        expect(result.current.messages).toHaveLength(2);
        expect(onMessageSent).toHaveBeenCalledTimes(1);
    });
});
