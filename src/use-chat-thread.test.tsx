import type { ReactNode } from 'react';

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatConversation } from './chat.type.ts';

import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider } from './chat-provider.tsx';
import { ChatTransportError } from './chat-transport.error.ts';
import { CHAT_V2_CAPABILITIES } from './chat-v2.transport.ts';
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
