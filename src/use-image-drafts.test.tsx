import type { ReactNode } from 'react';

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatAttachment, ChatConversation } from './chat.type.ts';

import { createMockChatTransport, MOCK_CHAT_CAPABILITIES } from './chat-mock.transport.ts';
import { ChatProvider } from './chat-provider.tsx';
import { ChatCancelledError, ChatTransportError } from './chat-transport.error.ts';
import { CHAT_V2_CAPABILITIES } from './chat-v2.transport.ts';
import { useChatThread } from './use-chat-thread.ts';
import { canSendMessage } from './use-image-drafts.ts';

// jsdom has no createImageBitmap, so the real shrinkImage sends every file as it is; the spy keeps
// that and records the limits it is given.
const shrink = vi.hoisted(() => ({ calls: [] as Array<{ file: File; options: Record<string, unknown> }>, reencoded: undefined as File | undefined }));

vi.mock('./chat-image.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./chat-image.ts')>();

    return {
        ...actual,
        shrinkImage: async (file: File, options: Record<string, unknown>) => {
            shrink.calls.push({ file, options });

            return options.reencode && shrink.reencoded ? shrink.reencoded : file;
        },
    };
});

const ME = { id: 'me', name: 'Me' };

/** The first bytes of a real JPEG: the composer reads them to check the file is an image. */
const JPEG_BYTES = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);

function photo(name = 'a.jpg') {
    return new File([JPEG_BYTES], name, { type: 'image/jpeg' });
}

function uploaded(id: string): ChatAttachment {
    return { id, url: `https://cdn.test/${id}`, name: `${id}.jpg`, size: 10, mimeType: 'image/jpeg' };
}

/** An upload the test settles by hand, keeping the signal it was given. */
interface PendingUpload {
    signal?: AbortSignal | undefined;
    progress: (percent: number) => void;
    resolve: (attachment: ChatAttachment) => void;
    reject: (error: unknown) => void;
}

describe('canSendMessage', () => {
    it('needs text or a photo', () => {
        expect(canSendMessage('', [])).toBe(false);
        expect(canSendMessage('   ', [])).toBe(false);
        expect(canSendMessage('hi', [])).toBe(true);
        expect(canSendMessage('', [{ status: 'uploaded' }])).toBe(true);
    });

    it('waits until every photo of the message is uploaded', () => {
        expect(canSendMessage('hi', [{ status: 'uploaded' }, { status: 'preparing' }])).toBe(false);
        expect(canSendMessage('hi', [{ status: 'uploaded' }, { status: 'uploading' }])).toBe(false);
        expect(canSendMessage('hi', [{ status: 'uploaded' }, { status: 'failed' }])).toBe(false);
        expect(canSendMessage('hi', [{ status: 'uploaded' }, { status: 'uploaded' }])).toBe(true);
    });
});

describe('photos in the composer', () => {
    let transport: MockChatTransport;
    let conversation: ChatConversation;
    let pending: PendingUpload[];

    function wrapper({ children }: { children?: ReactNode }) {
        return <ChatProvider transport={transport} me={ME}>{children}</ChatProvider>;
    }

    async function renderThread() {
        const view = renderHook(() => useChatThread(conversation), { wrapper });

        await waitFor(() => expect(view.result.current.status).toBe('ready'));

        return view;
    }

    beforeEach(async () => {
        let nextUrl = 0;

        URL.createObjectURL = vi.fn(() => `blob:local-${(nextUrl += 1)}`);
        URL.revokeObjectURL = vi.fn();
        pending = [];
        shrink.calls = [];
        shrink.reencoded = undefined;
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
        await transport.connect(ME);
        conversation = await transport.openConversation({ orderId: '48213', orderCode: 'CNL-48213' });
        vi.spyOn(transport, 'uploadAttachment').mockImplementation((_id, _file, progress, signal) => new Promise((resolve, reject) => {
            pending.push({ signal, progress, resolve, reject });
        }));
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
        vi.restoreAllMocks();
    });

    it('uploads a photo as soon as it is picked, with progress', async () => {
        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));
        expect(result.current.images[0]).toMatchObject({ status: 'uploading', previewUrl: 'blob:local-1' });

        act(() => pending[0]!.progress(40));
        expect(result.current.images[0]?.progress).toBe(40);

        act(() => pending[0]!.resolve(uploaded('att-1')));
        await waitFor(() => expect(result.current.images[0]?.status).toBe('uploaded'));
    });

    it('sends nothing while a photo is still uploading', async () => {
        const { result } = await renderThread();
        const before = result.current.messages.length;
        let sent = true;

        act(() => void result.current.addImages([photo('a.jpg'), photo('b.jpg')]));
        await waitFor(() => expect(pending).toHaveLength(2));
        act(() => pending[0]!.resolve(uploaded('att-1')));
        await waitFor(() => expect(result.current.images[0]?.status).toBe('uploaded'));

        act(() => {
            sent = result.current.sendMessage('look');
        });

        expect(sent).toBe(false);
        expect(result.current.messages).toHaveLength(before);
        expect(result.current.images).toHaveLength(2);
    });

    it('sends the text and every photo as one message once all are uploaded', async () => {
        const send = vi.spyOn(transport, 'sendMessage');
        const { result } = await renderThread();
        const before = result.current.messages.length;

        act(() => void result.current.addImages([photo('a.jpg'), photo('b.jpg')]));
        await waitFor(() => expect(pending).toHaveLength(2));
        act(() => {
            pending[0]!.resolve(uploaded('att-1'));
            pending[1]!.resolve(uploaded('att-2'));
        });
        await waitFor(() => expect(result.current.images.every(image => image.status === 'uploaded')).toBe(true));

        act(() => void result.current.sendMessage('look'));

        // Until the server confirms, the photos stay in the tray and there is no bubble.
        expect(result.current.images).toHaveLength(2);
        expect(result.current.messages).toHaveLength(before);
        await waitFor(() => expect(result.current.images).toEqual([]));
        expect(result.current.messages).toHaveLength(before + 1);
        expect(result.current.messages.at(-1)?.delivery).toBe('sent');
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[0]).toMatchObject({ kind: 'image', text: 'look', attachments: [{ id: 'att-1' }, { id: 'att-2' }] });
        expect(result.current.messages.at(-1)?.attachments?.map(item => item.id)).toEqual(['att-1', 'att-2']);
    });

    it('cancel during the upload aborts it and removes the photo without an error', async () => {
        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));

        const key = result.current.images[0]!.key;

        act(() => result.current.cancelImage(key));
        expect(pending[0]!.signal?.aborted).toBe(true);
        expect(result.current.images).toEqual([]);
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-1');

        // The transport then rejects as cancelled: nothing comes back as failed.
        await act(async () => pending[0]!.reject(new ChatCancelledError()));
        expect(result.current.images).toEqual([]);
        expect(result.current.messages.some(message => message.delivery === 'failed')).toBe(false);
    });

    it('cancel after the upload finished discards the uploaded image', async () => {
        const discard = vi.spyOn(transport, 'discardAttachment');
        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));
        act(() => pending[0]!.resolve(uploaded('att-1')));
        await waitFor(() => expect(result.current.images[0]?.status).toBe('uploaded'));

        act(() => result.current.cancelImage(result.current.images[0]!.key));

        expect(result.current.images).toEqual([]);
        expect(discard).toHaveBeenCalledWith(conversation.id, 'att-1');
    });

    it('gives back an image a transport finished despite the cancel', async () => {
        const discard = vi.spyOn(transport, 'discardAttachment');
        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));
        act(() => result.current.cancelImage(result.current.images[0]!.key));
        await act(async () => pending[0]!.resolve(uploaded('att-late')));

        expect(result.current.images).toEqual([]);
        expect(discard).toHaveBeenCalledWith(conversation.id, 'att-late');
    });

    it('shows a failed upload with its reason, and retry uploads it again', async () => {
        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));
        await act(async () => pending[0]!.reject(new ChatTransportError('temporary')));

        expect(result.current.images[0]).toMatchObject({ status: 'failed', failureReason: 'temporary' });
        expect(canSendMessage('hi', result.current.images)).toBe(false);

        act(() => result.current.retryImage(result.current.images[0]!.key));
        await waitFor(() => expect(pending).toHaveLength(2));
        expect(result.current.images[0]?.status).toBe('uploading');
        expect(result.current.images[0]?.failureReason).toBeUndefined();

        act(() => pending[1]!.resolve(uploaded('att-1')));
        await waitFor(() => expect(result.current.images[0]?.status).toBe('uploaded'));
    });

    it('refuses photos beyond what one message may carry', async () => {
        const { result } = await renderThread();
        let refused: Array<{ file: File; error: string }> = [];

        act(() => {
            refused = result.current.addImages(['a', 'b', 'c', 'd'].map(name => photo(`${name}.jpg`)));
        });

        expect(MOCK_CHAT_CAPABILITIES.maxAttachmentsPerMessage).toBe(3);
        expect(result.current.images).toHaveLength(3);
        expect(refused.map(item => [item.file.name, item.error])).toEqual([['d.jpg', 'attachmentLimit']]);
    });

    it('takes one photo per message from a transport that sets no per-message limit', async () => {
        const { maxAttachmentsPerMessage: _unset, ...custom } = MOCK_CHAT_CAPABILITIES;

        transport.capabilities = custom;

        const { result } = await renderThread();
        let refused: Array<{ file: File; error: string }> = [];

        act(() => {
            refused = result.current.addImages([photo('a.jpg'), photo('b.jpg')]);
        });

        expect(result.current.images).toHaveLength(1);
        expect(refused.map(item => [item.file.name, item.error])).toEqual([['b.jpg', 'attachmentLimit']]);
    });

    it('also sets `attachment` when a message has one photo, for transports that read only that', async () => {
        const send = vi.spyOn(transport, 'sendMessage');
        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));
        act(() => pending[0]!.resolve(uploaded('att-1')));
        await waitFor(() => expect(result.current.images[0]?.status).toBe('uploaded'));
        act(() => void result.current.sendMessage(''));

        await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        expect(send.mock.calls[0]?.[0]).toMatchObject({ kind: 'image', attachment: { id: 'att-1' }, attachments: [{ id: 'att-1' }] });
    });

    it('refuses at pick time a type the server doesn\'t take, as before', async () => {
        transport.capabilities = CHAT_V2_CAPABILITIES;

        const { result } = await renderThread();
        let refused: Array<{ file: File; error: string }> = [];

        act(() => {
            refused = result.current.addImages([
                new File(['GIF89a'], 'a.gif', { type: 'image/gif' }),
                new File(['heic'], 'b.heic', { type: 'image/heic' }),
                photo('c.jpg'),
            ]);
        });

        expect(refused.map(item => [item.file.name, item.error])).toEqual([['a.gif', 'attachmentUnsupported'], ['b.heic', 'attachmentUnsupported']]);
        expect(result.current.images.map(image => image.name)).toEqual(['c.jpg']);
    });

    describe('checking what the file really is', () => {
        const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj');
        const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13]);
        const WEBP_BYTES = new Uint8Array([...Array.from('RIFF', c => c.charCodeAt(0)), 0, 0, 0, 0, ...Array.from('WEBPVP8 ', c => c.charCodeAt(0))]);
        const GIF_BYTES = new Uint8Array(Array.from('GIF89a......', c => c.charCodeAt(0)));
        const HEIC_BYTES = new Uint8Array([0, 0, 0, 24, ...Array.from('ftypheic', c => c.charCodeAt(0)), 0, 0, 0, 0]);

        it('refuses a PDF renamed .jpg without uploading it, saying why', async () => {
            transport.capabilities = CHAT_V2_CAPABILITIES;

            const { result } = await renderThread();

            act(() => void result.current.addImages([new File([PDF_BYTES], 'invoice.jpg', { type: 'image/jpeg' })]));
            await waitFor(() => expect(result.current.images[0]?.status).toBe('failed'));
            expect(result.current.images[0]).toMatchObject({ error: 'imageUnsupported' });
            expect(pending).toHaveLength(0);
            expect(shrink.calls).toHaveLength(0);

            // Nothing to retry, and Send stays off while it is there.
            act(() => result.current.retryImage(result.current.images[0]!.key));
            expect(pending).toHaveLength(0);
            expect(canSendMessage('hi', result.current.images)).toBe(false);
        });

        it('still uploads the real JPEG, PNG and WebP the server takes, under any name', async () => {
            transport.capabilities = CHAT_V2_CAPABILITIES;

            const { result } = await renderThread();

            act(() => void result.current.addImages([
                new File([PNG_BYTES], 'screenshot.jpg', { type: 'image/jpeg' }),
                new File([WEBP_BYTES], 'a.webp', { type: 'image/webp' }),
            ]));
            await waitFor(() => expect(pending).toHaveLength(2));
            expect(result.current.images.map(image => image.status)).toEqual(['uploading', 'uploading']);
        });

        it('lets every real image type through when the server gives no list (GIF, HEIC)', async () => {
            const { result } = await renderThread();

            act(() => void result.current.addImages([
                new File([GIF_BYTES], 'a.gif', { type: 'image/gif' }),
                new File([HEIC_BYTES], 'b.heic', { type: 'image/heic' }),
                new File([PNG_BYTES], 'c.png', { type: 'image/png' }),
            ]));
            await waitFor(() => expect(pending).toHaveLength(3));
            expect(result.current.images.map(image => image.name)).toEqual(['a.gif', 'b.heic', 'c.png']);
            expect(result.current.images.filter(image => image.error)).toEqual([]);
        });

        it('refuses a real GIF named .jpg when the server does not take GIF', async () => {
            transport.capabilities = CHAT_V2_CAPABILITIES;

            const { result } = await renderThread();

            act(() => void result.current.addImages([new File([GIF_BYTES], 'a.jpg', { type: 'image/jpeg' })]));
            await waitFor(() => expect(result.current.images[0]?.error).toBe('imageUnsupported'));
            expect(pending).toHaveLength(0);
        });
    });

    it('shrinks with the server\'s edge and pixel limits', async () => {
        transport.capabilities = { ...MOCK_CHAT_CAPABILITIES, maxImageEdge: 3000, maxImagePixels: 9_000_000 };

        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));

        expect(shrink.calls[0]?.options).toMatchObject({ serverMaxEdge: 3000, serverMaxPixels: 9_000_000 });
    });

    it('re-encodes and uploads again once when the server refuses a photo sent as it was', async () => {
        const reencoded = new File(['re-encoded'], 'a.jpg', { type: 'image/jpeg' });

        shrink.reencoded = reencoded;

        const upload = vi.mocked(transport.uploadAttachment);
        const { result } = await renderThread();
        const original = photo();

        act(() => void result.current.addImages([original]));
        await waitFor(() => expect(pending).toHaveLength(1));
        expect(upload.mock.calls[0]?.[1]).toBe(original);

        await act(async () => pending[0]!.reject(new ChatTransportError('invalidInput', 'JPEG scan data is truncated before EOI')));
        await waitFor(() => expect(pending).toHaveLength(2));
        expect(upload.mock.calls[1]?.[1]).toBe(reencoded);
        expect(shrink.calls[1]?.options).toMatchObject({ reencode: true });
        expect(result.current.images[0]?.status).toBe('uploading');

        // Refused again: no third try.
        await act(async () => pending[1]!.reject(new ChatTransportError('invalidInput', 'still refused')));
        await waitFor(() => expect(result.current.images[0]).toMatchObject({ status: 'failed', failureReason: 'invalidInput' }));
        expect(pending).toHaveLength(2);
    });

    it('does not re-encode after a refusal it can\'t fix that way', async () => {
        shrink.reencoded = new File(['re-encoded'], 'a.jpg', { type: 'image/jpeg' });

        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));
        await act(async () => pending[0]!.reject(new ChatTransportError('temporary')));

        expect(result.current.images[0]).toMatchObject({ status: 'failed', failureReason: 'temporary' });
        expect(shrink.calls).toHaveLength(1);
    });

    it('marks a photo still too large after shrinking as refused, with no retry', async () => {
        transport.capabilities = { ...MOCK_CHAT_CAPABILITIES, maxAttachmentBytes: 4 };

        const { result } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(result.current.images[0]?.status).toBe('failed'));

        expect(result.current.images[0]?.error).toBe('attachmentTooLarge');
        act(() => result.current.retryImage(result.current.images[0]!.key));
        expect(pending).toHaveLength(0);
    });

    it('cancels uploads still running when the conversation closes', async () => {
        const { result, unmount } = await renderThread();

        act(() => void result.current.addImages([photo()]));
        await waitFor(() => expect(pending).toHaveLength(1));
        unmount();

        expect(pending[0]!.signal?.aborted).toBe(true);
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
    });
});
