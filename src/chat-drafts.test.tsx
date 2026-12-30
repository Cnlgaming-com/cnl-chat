import type { ComponentProps } from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Deferred } from '../test/chat-v2-backend.ts';
import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatAttachment, ChatEvent, ChatEventListener, ChatMessage, ChatMessageDraft, ChatTransport, ChatUser } from './chat.type.ts';

import { API, conversation, deferred, FakeBackend, FakeWs, flush, graphqlError, holdNext, ok, remoteMessage } from '../test/chat-v2-backend.ts';
import { ChatBox } from './chat-box.tsx';
import { ChatDraftStore } from './chat-drafts.ts';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider, useChat } from './chat-provider.tsx';
import { CHAT_COPY } from './chat-text.ts';
import { ChatTransportError, getFailureReason } from './chat-transport.error.ts';
import { CHAT_V2_CAPABILITIES, ChatV2Transport } from './chat-v2.transport.ts';
import { CHAT_MAX_TEXT_LENGTH } from './chat.util.ts';

// jsdom can't shrink a photo, so every file is sent as it is. `hold` keeps photos in "preparing".
const shrink = vi.hoisted(() => ({ hold: undefined as Promise<void> | undefined }));

vi.mock('./chat-image.ts', async importOriginal => ({
    ...await importOriginal<typeof import('./chat-image.ts')>(),
    shrinkImage: async (file: File) => {
        await shrink.hold;

        return file;
    },
}));

vi.setConfig({ testTimeout: 20_000 });

const ME = { id: 'me', name: 'Me' };
const OTHER = { id: 'other', name: 'Bao' };
const CHAT_X = { orderId: '48213', orderCode: 'CNL-48213' };
const CHAT_Y = { orderId: '47120', orderCode: 'CNL-47120' };
/** A message of each chat's history, on screen once the chat has loaded. */
const HISTORY: Record<string, string> = { 48213: 'Hi, how long will delivery take?', 47120: 'Thanks for shopping with us!' };
const JPEG_BYTES = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);
const RETRY_UPLOAD = new RegExp(`^${CHAT_COPY.imageRetry}`);

function photo(name: string) {
    return new File([JPEG_BYTES], name, { type: 'image/jpeg' });
}

function uploaded(id: string, name: string, url = `https://cdn.test/${id}`): ChatAttachment {
    return { id, url, name, size: 10, mimeType: 'image/jpeg' };
}

/** An upload the test settles by hand. */
interface PendingUpload {
    file: File;
    signal: AbortSignal | undefined;
    progress: (percent: number) => void;
    /** Finishes the upload as attachment `id`. */
    finish: (id: string) => Promise<void>;
    fail: (error: unknown) => Promise<void>;
}

/** A send the test settles by hand. */
interface PendingSend {
    draft: ChatMessageDraft;
    /** The server saves the message and its answer arrives. No live event comes with it. */
    confirm: (change?: Partial<ChatMessage>) => Promise<void>;
    fail: (error: unknown) => Promise<void>;
}

const composer = () => screen.getByRole('textbox', { name: CHAT_COPY.messageInput }) as HTMLTextAreaElement;
const sendButton = () => screen.getByRole('button', { name: CHAT_COPY.send }) as HTMLButtonElement;
const tray = () => screen.queryAllByTestId('chat-image-draft');
const trayStates = () => tray().map(item => item.dataset['status']);
const log = () => within(screen.getByRole('log'));
const alerts = () => screen.queryAllByRole('alert').map(item => item.textContent);
const type = (text: string) => fireEvent.change(composer(), { target: { value: text } });
const pick = (...files: File[]) => fireEvent.change(screen.getByTestId('chat-file-input'), { target: { files } });
const pressSend = () => fireEvent.click(sendButton());
const pressEnter = () => fireEvent.keyDown(composer(), { key: 'Enter' });

/** The message box can't be written in, and every other control of the message is off. */
function expectLocked() {
    const box = composer();

    expect(box.readOnly || box.disabled).toBe(true);
    expect(sendButton().disabled).toBe(true);
    expect(within(sendButton()).queryByRole('img', { name: 'loading' })).toBeTruthy();
    expect((screen.getByRole('button', { name: CHAT_COPY.attachPhoto }) as HTMLButtonElement).disabled).toBe(true);
    for (const remove of screen.getAllByRole('button', { name: CHAT_COPY.imageRemove }) as HTMLButtonElement[]) {
        expect(remove.disabled).toBe(true);
    }
}

function stubBrowser() {
    let nextUrl = 0;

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
    URL.createObjectURL = vi.fn(() => `blob:local-${(nextUrl += 1)}`);
    URL.revokeObjectURL = vi.fn();
}

/** An app whose `ChatProvider` stays mounted while chats are opened and left. */
function mountApp(transport: ChatTransport, me: ChatUser = ME, { strict = false } = {}) {
    const notify = { error: vi.fn(), success: vi.fn() };
    const onMessageSent = vi.fn();
    let user: ChatUser | null = me;
    let chat: ComponentProps<typeof ChatBox> | null = null;
    let retryConnection = () => {};

    function Probe() {
        retryConnection = useChat().retryConnection;

        return null;
    }

    const tree = () => {
        const app = (
            <ChatProvider transport={transport} me={user} notify={notify} onMessageSent={onMessageSent}>
                <Probe />
                {chat && <ChatBox key={chat.orderId} {...chat} />}
            </ChatProvider>
        );

        return strict ? <StrictMode>{app}</StrictMode> : app;
    };
    const view = render(tree());

    return {
        notify,
        onMessageSent,
        retryConnection: () => act(() => retryConnection()),
        /** Opens a chat without waiting for its messages. */
        startOpening(next: ComponentProps<typeof ChatBox>) {
            chat = next;
            view.rerender(tree());
        },
        async open(next: ComponentProps<typeof ChatBox> = CHAT_X) {
            this.startOpening(next);
            await screen.findByText(HISTORY[next.orderId!]!, undefined, { timeout: 10_000 });
        },
        leave() {
            chat = null;
            view.rerender(tree());
            expect(screen.queryByRole('textbox')).toBeNull();
        },
        /** Another user, or `null` to sign out. */
        signIn(next: ChatUser | null) {
            user = next;
            view.rerender(tree());
        },
    };
}

describe('the composer\'s draft', () => {
    let transport: MockChatTransport;
    let uploads: PendingUpload[];
    let sends: PendingSend[];
    /** Messages confirmed by the test: a later load of the chat has them. */
    let saved: ChatMessage[];
    let listeners: Set<ChatEventListener>;
    let me: ChatUser;

    const emit = (event: ChatEvent) => act(() => listeners.forEach(listener => listener(event)));

    function savedMessage(draft: ChatMessageDraft, change: Partial<ChatMessage> = {}): ChatMessage {
        return {
            id: `saved-${saved.length + 1}`,
            clientId: draft.clientId,
            conversationId: draft.conversationId,
            senderId: me.id,
            senderName: me.name,
            senderRole: 'customer',
            kind: draft.kind,
            text: draft.text,
            ...(draft.attachment ? { attachment: draft.attachment } : {}),
            ...(draft.attachments ? { attachments: draft.attachments } : {}),
            reactions: [],
            createdAt: new Date().toISOString(),
            delivery: 'sent',
            ...change,
        };
    }

    beforeEach(() => {
        stubBrowser();
        shrink.hold = undefined;
        uploads = [];
        sends = [];
        saved = [];
        listeners = new Set();
        me = ME;
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
        transport.capabilities = { ...CHAT_V2_CAPABILITIES, reply: true, edit: true };

        const { listMessages, subscribe, connect } = transport;

        vi.spyOn(transport, 'connect').mockImplementation((user) => {
            me = user;

            return connect(user);
        });
        vi.spyOn(transport, 'subscribe').mockImplementation((listener) => {
            const unsubscribe = subscribe(listener);

            listeners.add(listener);

            return () => {
                listeners.delete(listener);
                unsubscribe();
            };
        });
        vi.spyOn(transport, 'listMessages').mockImplementation(async (conversationId, options) => {
            const page = await listMessages(conversationId, options);

            return { ...page, messages: [...page.messages, ...saved.filter(message => message.conversationId === conversationId)] };
        });
        vi.spyOn(transport, 'discardAttachment');
        vi.spyOn(transport, 'uploadAttachment').mockImplementation((_id, file, progress, signal) => new Promise((resolve, reject) => {
            uploads.push({
                file,
                signal,
                progress: percent => act(() => progress(percent)),
                finish: id => act(async () => resolve(uploaded(id, file.name))),
                fail: error => act(async () => reject(error)),
            });
        }));
        vi.spyOn(transport, 'sendMessage').mockImplementation(draft => new Promise((resolve, reject) => {
            sends.push({
                draft,
                confirm: async (change) => {
                    const message = savedMessage(draft, change);

                    saved.push(message);
                    await act(async () => resolve(message));
                },
                fail: error => act(async () => reject(error)),
            });
        }));
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
        vi.restoreAllMocks();
    });

    /** Picks photos and waits until their uploads have started. */
    async function startUploads(...names: string[]) {
        const count = uploads.length + names.length;

        pick(...names.map(photo));
        await waitFor(() => expect(uploads).toHaveLength(count));

        return uploads.slice(-names.length);
    }

    /** Picks photos and finishes their uploads as `att-<name>`. */
    async function addUploaded(...names: string[]) {
        for (const [index, upload] of (await startUploads(...names)).entries()) {
            await upload.finish(`att-${names[index]}`);
        }
    }

    /** Opens the chat and sends `text` with photos. The answer is pending in the returned send. */
    async function sendWithPhotos(app: ReturnType<typeof mountApp>, text = 'look', names = ['a.jpg']) {
        await app.open();
        await addUploaded(...names);
        type(text);
        pressSend();
        await waitFor(() => expect(sends).toHaveLength(1));

        return sends[0]!;
    }

    describe('leaving and opening the chat again', () => {
        it('D1 keeps the text', async () => {
            const app = mountApp(transport);

            await app.open();
            type('half a thought');
            app.leave();
            await app.open();

            expect(composer().value).toBe('half a thought');
        });

        it('D2 never shows one chat\'s text in another', async () => {
            const app = mountApp(transport);

            await app.open(CHAT_X);
            type('for X only');
            app.leave();
            await app.open(CHAT_Y);

            expect(composer().value).toBe('');
        });

        it('D3 keeps a photo whose upload finishes while away', async () => {
            const app = mountApp(transport);

            await app.open();
            const [upload] = await startUploads('a.jpg');

            upload!.progress(40);
            app.leave();
            expect(upload!.signal?.aborted).toBe(false);
            await upload!.finish('att-1');
            await app.open();

            expect(trayStates()).toEqual(['uploaded']);
            expect(transport.discardAttachment).not.toHaveBeenCalled();
            expect(uploads).toHaveLength(1);
        });

        it('D4 shows the progress of an upload still running, with Send off until it ends', async () => {
            const app = mountApp(transport);

            await app.open();
            const [upload] = await startUploads('a.jpg');

            type('look');
            upload!.progress(40);
            app.leave();
            await app.open();

            expect(trayStates()).toEqual(['uploading']);
            expect(within(tray()[0]!).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40');
            expect(sendButton().disabled).toBe(true);

            await upload!.finish('att-1');
            expect(trayStates()).toEqual(['uploaded']);
            expect(sendButton().disabled).toBe(false);
        });

        it('D5 sends the kept text and photo as one message', async () => {
            const app = mountApp(transport);

            await app.open();
            await addUploaded('a.jpg');
            type('look');
            app.leave();
            await app.open();
            pressSend();

            await waitFor(() => expect(sends).toHaveLength(1));
            expect(sends[0]!.draft).toMatchObject({ kind: 'image', text: 'look', attachment: { id: 'att-a.jpg' }, attachments: [{ id: 'att-a.jpg' }] });
        });

        it('D6 shows an upload that failed while away, and Retry uploads it again', async () => {
            const app = mountApp(transport);

            await app.open();
            const [upload] = await startUploads('a.jpg');

            type('look');
            app.leave();
            await upload!.fail(new ChatTransportError('temporary'));
            await app.open();

            expect(trayStates()).toEqual(['failed']);
            expect(screen.getByRole('button', { name: CHAT_COPY.imageRemove })).toBeTruthy();
            expect(sendButton().disabled).toBe(true);

            fireEvent.click(screen.getByRole('button', { name: `${CHAT_COPY.imageRetry}: ${CHAT_COPY.failureTemporary}` }));
            await waitFor(() => expect(uploads).toHaveLength(2));
            await uploads[1]!.finish('att-2');
            expect(trayStates()).toEqual(['uploaded']);
            expect(sendButton().disabled).toBe(false);
        });

        it('D6 does not toast an old failure again', async () => {
            const app = mountApp(transport);

            await app.open();
            const [upload] = await startUploads('a.jpg');

            await upload!.fail(new ChatTransportError('temporary'));
            expect(app.notify.error).toHaveBeenCalledTimes(1);
            app.leave();
            await app.open();

            expect(trayStates()).toEqual(['failed']);
            expect(app.notify.error).toHaveBeenCalledTimes(1);
        });

        it('D7 keeps a photo refused after it was prepared, with Remove and no Retry', async () => {
            const app = mountApp(transport);

            await app.open();
            pick(new File(['%PDF-1.7 1 0 obj'], 'invoice.jpg', { type: 'image/jpeg' }));
            await waitFor(() => expect(trayStates()).toEqual(['failed']));
            app.leave();
            await app.open();

            expect(trayStates()).toEqual(['failed']);
            expect(screen.queryByRole('button', { name: RETRY_UPLOAD })).toBeNull();
            fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.imageRemove }));
            expect(tray()).toEqual([]);
            expect(uploads).toEqual([]);
        });

        it('D8 keeps the quote, and sends it', async () => {
            const app = mountApp(transport);

            await app.open();
            fireEvent.click(screen.getAllByRole('button', { name: CHAT_COPY.actionReply })[1]!);
            expect(screen.getByText('Replying to Mai')).toBeTruthy();
            type('thanks');
            app.leave();
            await app.open();

            expect(screen.getByText('Replying to Mai')).toBeTruthy();
            pressSend();
            await waitFor(() => expect(sends).toHaveLength(1));
            expect(sends[0]!.draft.replyToId).toBeTruthy();
        });

        it('D8 keeps a cancelled quote cancelled', async () => {
            const app = mountApp(transport);

            await app.open();
            fireEvent.click(screen.getAllByRole('button', { name: CHAT_COPY.actionReply })[1]!);
            fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.cancel }));
            app.leave();
            await app.open();

            expect(screen.queryByText('Replying to Mai')).toBeNull();
        });

        it('D11 still counts the kept photos against the limit of one message', async () => {
            const app = mountApp(transport);

            await app.open();
            await addUploaded('a.jpg', 'b.jpg', 'c.jpg');
            app.leave();
            await app.open();
            pick(photo('d.jpg'));

            expect(app.notify.error).toHaveBeenCalledWith('d.jpg: You can send up to 3 photos in one message.');
            expect(tray()).toHaveLength(3);
        });

        it('D12 keeps the longest text whole', async () => {
            const longest = 'x'.repeat(CHAT_MAX_TEXT_LENGTH);
            const app = mountApp(transport);

            await app.open();
            type(longest);
            app.leave();
            await app.open();

            expect(composer().value).toHaveLength(CHAT_MAX_TEXT_LENGTH);
            expect(composer().value).toBe(longest);
        });

        it('D13 keeps a photo that was still being prepared, then uploads it', async () => {
            const preparing = deferred();
            const app = mountApp(transport);

            shrink.hold = preparing.promise;
            await app.open();
            pick(photo('a.jpg'));
            expect(trayStates()).toEqual(['preparing']);
            app.leave();
            await app.open();

            expect(trayStates()).toEqual(['preparing']);
            await act(async () => preparing.resolve());
            await waitFor(() => expect(uploads).toHaveLength(1));
            await uploads[0]!.finish('att-1');
            expect(trayStates()).toEqual(['uploaded']);
        });

        it.each([0, 100])('D14 keeps an upload at %i percent as uploading', async (percent) => {
            const app = mountApp(transport);

            await app.open();
            const [upload] = await startUploads('a.jpg');

            upload!.progress(percent);
            app.leave();
            await app.open();

            expect(trayStates()).toEqual(['uploading']);
            expect(within(tray()[0]!).getByRole('progressbar').getAttribute('aria-valuenow')).toBe(String(percent));
        });
    });

    describe('in the open chat', () => {
        it.each([
            ['a.gif', 'image/gif', 'This file type can\'t be sent here.'],
            ['b.heic', 'image/heic', 'This file type can\'t be sent here.'],
        ])('D7 refuses %s when it is picked, without a tray entry', async (name, mimeType, reason) => {
            const app = mountApp(transport);

            await app.open();
            pick(new File(['bytes'], name, { type: mimeType }));

            expect(app.notify.error).toHaveBeenCalledWith(`${name}: ${reason}`);
            expect(tray()).toEqual([]);
        });

        it('D7 refuses a photo over the limit when it is picked, without a tray entry', async () => {
            const app = mountApp(transport);

            await app.open();
            pick(...['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'].map(photo));

            expect(app.notify.error).toHaveBeenCalledWith('d.jpg: You can send up to 3 photos in one message.');
            expect(tray()).toHaveLength(3);
        });

        it('D9 aborts an upload that is cancelled', async () => {
            const app = mountApp(transport);

            await app.open();
            const [upload] = await startUploads('a.jpg');

            fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.imageCancel }));

            expect(upload!.signal?.aborted).toBe(true);
            expect(tray()).toEqual([]);
        });

        it('D9 discards an uploaded photo that is removed', async () => {
            const app = mountApp(transport);

            await app.open();
            await addUploaded('a.jpg');
            fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.imageRemove }));

            expect(transport.discardAttachment).toHaveBeenCalledWith('ORDER-48213', 'att-a.jpg');
            expect(tray()).toEqual([]);
        });

        it('D10 does not send blank text without photos', async () => {
            const app = mountApp(transport);

            await app.open();
            type('  \n ');
            expect(sendButton().disabled).toBe(true);
            pressEnter();

            expect(sends).toEqual([]);
        });

        it.each(['', '   '])('D15 sends a photo with the caption %j as empty text', async (caption) => {
            const app = mountApp(transport);

            await app.open();
            await addUploaded('a.jpg');
            type(caption);
            pressSend();

            await waitFor(() => expect(sends).toHaveLength(1));
            expect(sends[0]!.draft).toMatchObject({ kind: 'image', text: '', attachments: [{ id: 'att-a.jpg' }] });
        });

        it('D16 keeps Send off with one photo uploaded and one failed', async () => {
            const app = mountApp(transport);

            await app.open();
            const [first, second] = await startUploads('a.jpg', 'b.jpg');

            type('look');
            await first!.finish('att-1');
            await second!.fail(new ChatTransportError('temporary'));

            expect(trayStates()).toEqual(['uploaded', 'failed']);
            expect(sendButton().disabled).toBe(true);
        });

        it('D17 brings the draft\'s text back when an edit is cancelled', async () => {
            const app = mountApp(transport);

            await app.open();
            type('half a thought');
            fireEvent.click(screen.getAllByRole('button', { name: CHAT_COPY.actionMore })[0]!);
            fireEvent.click(await screen.findByText(CHAT_COPY.actionEdit));
            expect(composer().value).toBe(HISTORY['48213']);
            fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.cancel }));

            expect(composer().value).toBe('half a thought');
        });
    });

    describe('sending a message with photos', () => {
        it('S1 keeps text and photo in the composer, all locked, with no bubble until the server confirms', async () => {
            const app = mountApp(transport);

            await sendWithPhotos(app);

            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['uploaded']);
            expectLocked();
            expect(log().queryByText('look')).toBeNull();

            // A photo pasted or dropped now isn't added either.
            pick(photo('late.jpg'));
            expect(tray()).toHaveLength(1);
        });

        it('S2 empties the composer and shows the message once when the server confirms', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);

            await send.confirm();

            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(log().getAllByText('look')).toHaveLength(1);
            expect(log().getAllByRole('img', { name: 'a.jpg' })).toHaveLength(1);
            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
            expect(app.onMessageSent).toHaveBeenCalledWith(expect.objectContaining({ id: 'ORDER-48213' }), expect.objectContaining({ id: 'saved-1' }));
        });

        it('S3 keeps everything when the photos expired, and sends with new uploads and a new key', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app, 'look', ['a.jpg', 'b.jpg']);

            await send.fail(new ChatTransportError('attachmentExpired'));

            const retries = () => screen.queryAllByRole('button', { name: `${CHAT_COPY.imageRetry}: ${CHAT_COPY.failureAttachmentExpired}` });

            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['failed', 'failed']);
            expect(retries()).toHaveLength(2);
            expect(screen.getAllByRole('button', { name: CHAT_COPY.imageRemove })).toHaveLength(2);
            expect(sendButton().disabled).toBe(true);

            fireEvent.click(retries()[0]!);
            await waitFor(() => expect(uploads).toHaveLength(3));
            await uploads[2]!.finish('new-a');
            expect(sendButton().disabled).toBe(true);
            fireEvent.click(retries()[0]!);
            await waitFor(() => expect(uploads).toHaveLength(4));
            await uploads[3]!.finish('new-b');
            // The photos already prepared go up again.
            expect(uploads.slice(2).map(upload => upload.file)).toEqual(uploads.slice(0, 2).map(upload => upload.file));
            expect(sendButton().disabled).toBe(false);

            pressSend();
            await waitFor(() => expect(sends).toHaveLength(2));
            expect(sends[1]!.draft).toMatchObject({ text: 'look', attachments: [{ id: 'new-a' }, { id: 'new-b' }] });
            expect(sends[1]!.draft.clientId).not.toBe(send.draft.clientId);
        });

        it.each([
            ['a lost connection', new ChatTransportError('temporary'), CHAT_COPY.failureTemporary],
            ['an unknown error', new Error('boom'), CHAT_COPY.failureTemporary],
            ['a rate limit', new ChatTransportError('rateLimited'), CHAT_COPY.failureRateLimited],
        ])('S4 keeps everything after %s, says why, and sends again with the same key', async (_name, error, reason) => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);

            await send.fail(error);

            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['uploaded']);
            expect(alerts()).toContainEqual(expect.stringContaining(reason));
            expect(log().queryByText('look')).toBeNull();
            expect(sendButton().disabled).toBe(false);

            pressSend();
            await waitFor(() => expect(sends).toHaveLength(2));
            expect(sends[1]!.draft).toEqual(send.draft);

            await sends[1]!.confirm();
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(log().getAllByText('look')).toHaveLength(1);
            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
        });

        it.each<[string, () => unknown, Partial<ChatMessageDraft>]>([
            ['the text was edited', () => type('look here'), { text: 'look here' }],
            ['a photo was removed', () => fireEvent.click(screen.getAllByRole('button', { name: CHAT_COPY.imageRemove })[0]!), { attachments: [expect.objectContaining({ id: 'att-b.jpg' })] }],
            ['a photo was added', () => addUploaded('c.jpg'), { attachments: ['a', 'b', 'c'].map(name => expect.objectContaining({ id: `att-${name}.jpg` })) }],
            ['the quote was changed', () => fireEvent.click(screen.getAllByRole('button', { name: CHAT_COPY.actionReply })[1]!), { replyToId: expect.any(String) }],
        ])('S5 sends with a new key when %s after a failed send', async (_name, change, expected) => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app, 'look', ['a.jpg', 'b.jpg']);

            await send.fail(new ChatTransportError('temporary'));
            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['uploaded', 'uploaded']);
            await change();
            pressSend();

            await waitFor(() => expect(sends).toHaveLength(2));
            expect(sends[1]!.draft).toMatchObject(expected);
            expect(sends[1]!.draft.clientId).not.toBe(send.draft.clientId);
        });

        it('D18 keeps the key when the text is edited and changed back after a failed send', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);

            await send.fail(new ChatTransportError('temporary'));
            expect(composer().value).toBe('look');
            type('look here');
            type('look');
            pressSend();

            await waitFor(() => expect(sends).toHaveLength(2));
            expect(sends[1]!.draft).toEqual(send.draft);
        });

        it('S6 shows an empty composer and the message once when it was confirmed while away', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);

            app.leave();
            await send.confirm();
            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
            await app.open();

            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(log().getAllByText('look')).toHaveLength(1);
        });

        it('S7 is still sending when the chat is opened again, then shows the message there', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);

            app.leave();
            await app.open();
            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['uploaded']);
            expectLocked();

            await send.confirm();
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(log().getAllByText('look')).toHaveLength(1);
            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
        });

        it('S8 shows photos that expired while away', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);

            app.leave();
            await send.fail(new ChatTransportError('attachmentExpired'));
            await app.open();

            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['failed']);
            expect(screen.getByRole('button', { name: `${CHAT_COPY.imageRetry}: ${CHAT_COPY.failureAttachmentExpired}` })).toBeTruthy();
            expect(sendButton().disabled).toBe(true);
        });

        it('S8 shows a send that failed while away, and sends again with the same key', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);

            app.leave();
            await send.fail(new ChatTransportError('temporary'));
            await app.open();

            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['uploaded']);
            expect(alerts()).toContainEqual(expect.stringContaining(CHAT_COPY.failureTemporary));
            pressSend();
            await waitFor(() => expect(sends).toHaveLength(2));
            expect(sends[1]!.draft).toEqual(send.draft);
        });

        it('S9 sends once when Send and Enter are pressed again meanwhile', async () => {
            const app = mountApp(transport);

            await app.open();
            await addUploaded('a.jpg');
            type('look');
            pressSend();
            pressSend();
            pressEnter();
            await act(flush);

            expect(sends).toHaveLength(1);
        });

        it('S10 shows one bubble when a refetch brings the message before the send answers', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);
            const { clientId: _clientId, ...fetched } = savedMessage(send.draft);

            emit({ type: 'message:new', message: fetched });
            expect(log().getAllByText('look')).toHaveLength(1);
            expect(trayStates()).toEqual(['uploaded']);

            await send.confirm({ createdAt: fetched.createdAt });
            expect(log().getAllByText('look')).toHaveLength(1);
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
        });

        /** The answer to a send got lost, but the server had saved the message. */
        async function loseAnswer(names = ['a.jpg']) {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app, 'look', names);
            const { clientId: _clientId, ...message } = savedMessage(send.draft);

            return { app, send, message };
        }

        it('S17 empties the composer when the message shows in the chat after its answer was lost', async () => {
            const { app, send, message } = await loseAnswer();

            await send.fail(new ChatTransportError('temporary'));
            expect(trayStates()).toEqual(['uploaded']);
            emit({ type: 'message:new', message });

            expect(log().getAllByText('look')).toHaveLength(1);
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(alerts()).toEqual([]);
            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
            expect(transport.discardAttachment).not.toHaveBeenCalled();
        });

        it('S17 does so when the message came before the send failed', async () => {
            const { app, send, message } = await loseAnswer();

            emit({ type: 'message:new', message });
            expectLocked();
            await send.fail(new ChatTransportError('temporary'));

            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(alerts()).toEqual([]);
            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
        });

        it('S17 does so when the chat is opened again after the send failed', async () => {
            const { app, send, message } = await loseAnswer();

            app.leave();
            await send.fail(new ChatTransportError('temporary'));
            saved.push(message as ChatMessage);
            await app.open();

            await waitFor(() => expect(tray()).toEqual([]));
            expect(composer().value).toBe('');
            expect(log().getAllByText('look')).toHaveLength(1);
        });

        it('S18 keeps what was changed after the failed send, without the photos already sent', async () => {
            const { send, message } = await loseAnswer();

            await send.fail(new ChatTransportError('temporary'));
            type('look here');
            await addUploaded('b.jpg');
            emit({ type: 'message:new', message });

            expect(composer().value).toBe('look here');
            expect(tray()).toHaveLength(1);
            pressSend();
            await waitFor(() => expect(sends).toHaveLength(2));
            expect(sends[1]!.draft.attachments).toEqual([expect.objectContaining({ id: 'att-b.jpg' })]);
            expect(sends[1]!.draft.clientId).not.toBe(send.draft.clientId);
        });

        it('S21 keeps a new message with the same text when an earlier one turns out to be saved', async () => {
            const { app, send, message } = await loseAnswer();

            await send.fail(new ChatTransportError('temporary'));
            fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.imageRemove }));
            type('');
            await addUploaded('b.jpg');
            type('look');
            emit({ type: 'message:new', message });

            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['uploaded']);
        });

        it('S22 sends a photo picked again as a new message when the server gives no photo id', async () => {
            const app = mountApp(transport);

            vi.mocked(transport.uploadAttachment).mockImplementation(async (_id, file) => ({ url: 'https://cdn.test/same.jpg', name: file.name, size: 10, mimeType: 'image/jpeg' }));
            await app.open();
            for (const count of [1, 2]) {
                pick(photo('a.jpg'));
                await waitFor(() => expect(trayStates()).toEqual(['uploaded']));
                type('same');
                pressSend();
                await waitFor(() => expect(sends).toHaveLength(count));
                await sends[count - 1]!.fail(new ChatTransportError('temporary'));
                fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.imageRemove }));
            }

            expect(sends[1]!.draft.clientId).not.toBe(sends[0]!.draft.clientId);
        });

        it('S19 keeps a failed message when another one with the same text arrives', async () => {
            const { send, message } = await loseAnswer();

            await send.fail(new ChatTransportError('temporary'));
            emit({ type: 'message:new', message: { ...message, attachment: uploaded('att-x', 'x.jpg'), attachments: [uploaded('att-x', 'x.jpg')] } });

            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['uploaded']);
        });

        describe('a message saved although its answer got lost', () => {
            const TEMPORARY = new ChatTransportError('temporary');
            const RATE_LIMITED = new ChatTransportError('rateLimited');
            const EXPIRED = new ChatTransportError('attachmentExpired');
            const reply = () => fireEvent.click(screen.getAllByRole('button', { name: CHAT_COPY.actionReply })[1]!);
            const arrive = (message: Partial<ChatMessage>) => emit({ type: 'message:new', message: { ...message, id: 'lost-1' } as ChatMessage });

            /** Sends what is in the composer again: the answer is pending. */
            async function sendAgain() {
                const count = sends.length + 1;

                pressSend();
                await waitFor(() => expect(sends).toHaveLength(count));

                return sends[count - 1]!;
            }

            it('F2 keeps a caption edited since, also when that was sent and refused', async () => {
                const { send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                type('unsaved new caption');
                const second = await sendAgain();

                arrive(message);
                await second.fail(RATE_LIMITED);

                expect(log().getAllByText('look')).toHaveLength(1);
                expect(tray()).toEqual([]);
                expect(composer().value).toBe('unsaved new caption');
            });

            it('F2 keeps a quote chosen since, also when that was sent and refused', async () => {
                const { send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                reply();
                const second = await sendAgain();

                arrive(message);
                await second.fail(RATE_LIMITED);

                expect(tray()).toEqual([]);
                expect(screen.getByText('Replying to Mai')).toBeTruthy();
            });

            it('F2 empties a caption that is again the saved one, whatever was tried last', async () => {
                const { send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                type('look here');
                await (await sendAgain()).fail(RATE_LIMITED);
                type('look');
                arrive(message);

                expect(tray()).toEqual([]);
                expect(composer().value).toBe('');
            });

            it('F2 empties the text and quote of the saved message', async () => {
                const app = mountApp(transport);

                await app.open();
                reply();
                await addUploaded('a.jpg');
                type('look');
                const send = await sendAgain();
                const { clientId: _clientId, ...message } = savedMessage(send.draft, {
                    replyTo: { messageId: send.draft.replyToId!, senderName: 'Mai', kind: 'text', text: 'quoted' },
                });

                await send.fail(TEMPORARY);
                arrive(message);

                expect(tray()).toEqual([]);
                expect(composer().value).toBe('');
                expect(screen.queryByText('Replying to Mai')).toBeNull();
            });

            it('F4 is reported once when its photo was removed before it showed up', async () => {
                const { app, send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.imageRemove }));
                arrive(message);
                arrive(message);

                expect(app.onMessageSent).toHaveBeenCalledTimes(1);
                expect(app.onMessageSent).toHaveBeenCalledWith(expect.objectContaining({ id: 'ORDER-48213' }), expect.objectContaining({ id: 'lost-1' }));
            });

            it('F4 is reported once, and its photo leaves the tray, when a later send marked that photo expired', async () => {
                const { app, send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                type('look here');
                const second = await sendAgain();

                arrive(message);
                await second.fail(EXPIRED);

                expect(app.onMessageSent).toHaveBeenCalledTimes(1);
                expect(app.onMessageSent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'lost-1' }));
                expect(tray()).toEqual([]);
                expect(composer().value).toBe('look here');
            });

            it('F4 is reported once when another message was sent before it showed up', async () => {
                const { app, send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.imageRemove }));
                await addUploaded('b.jpg');
                type('another one');
                await (await sendAgain()).confirm();
                arrive(message);
                arrive(message);

                expect(app.onMessageSent.mock.calls.map(([, reported]) => (reported as ChatMessage).id)).toEqual(['saved-1', 'lost-1']);
            });

            it('F4 takes out its photo when that was uploaded again, and discards the second upload', async () => {
                const { app, send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                await (await sendAgain()).fail(EXPIRED);
                fireEvent.click(screen.getByRole('button', { name: RETRY_UPLOAD }));
                await waitFor(() => expect(uploads).toHaveLength(2));
                await uploads[1]!.finish('att-again');
                expect(trayStates()).toEqual(['uploaded']);
                arrive(message);

                expect(tray()).toEqual([]);
                expect(transport.discardAttachment).toHaveBeenCalledWith('ORDER-48213', 'att-again');
                expect(app.onMessageSent).toHaveBeenCalledTimes(1);
            });

            it.each([['its answer gets lost too', TEMPORARY], ['the server refuses it', RATE_LIMITED]])('E1 is reported once when it showed while sent again, the chat was left, and %s', async (_name, reason) => {
                const { app, send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                const second = await sendAgain();

                arrive(message);
                app.leave();
                expect(app.onMessageSent).not.toHaveBeenCalled();
                await second.fail(reason);

                expect(app.onMessageSent).toHaveBeenCalledTimes(1);
                expect(app.onMessageSent).toHaveBeenCalledWith(expect.objectContaining({ title: CHAT_X.orderCode }), expect.objectContaining({ id: 'lost-1' }));
                // Not in the chat's history here, so only the draft itself can have been emptied.
                await app.open();
                expect(composer().value).toBe('');
                expect(tray()).toEqual([]);
                expect(alerts()).toEqual([]);
                expect(app.onMessageSent).toHaveBeenCalledTimes(1);
            });

            it('E2 is reported once when it showed while sent again, the chat was left, and that send succeeds', async () => {
                const { app, send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                const second = await sendAgain();

                arrive(message);
                app.leave();
                await second.confirm({ id: 'lost-1' });
                expect(app.onMessageSent).toHaveBeenCalledTimes(1);

                await app.open();
                expect(log().getAllByText('look')).toHaveLength(1);
                expect(composer().value).toBe('');
                expect(tray()).toEqual([]);
                expect(app.onMessageSent).toHaveBeenCalledTimes(1);
            });

            it('E3 stays not sent when the chat was left and no saved message had shown', async () => {
                const { app, send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                const second = await sendAgain();

                // Reads the same, but has another photo.
                arrive({ ...message, attachment: uploaded('att-x', 'x.jpg'), attachments: [uploaded('att-x', 'x.jpg')] });
                app.leave();
                await second.fail(TEMPORARY);
                await app.open();

                expect(composer().value).toBe('look');
                expect(trayStates()).toEqual(['uploaded']);
                expect(alerts()).toHaveLength(1);
                expect(app.onMessageSent).not.toHaveBeenCalled();
            });

            it('F4 is forgotten when the user signs out', async () => {
                const { app, send, message } = await loseAnswer();

                await send.fail(TEMPORARY);
                fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.imageRemove }));
                app.signIn(null);
                app.signIn(ME);
                await app.open();
                arrive(message);

                expect(log().getAllByText('look')).toHaveLength(1);
                expect(app.onMessageSent).not.toHaveBeenCalled();
            });

            it.each([
                ['arrives in the open chat', false],
                ['is loaded when the chat is opened again', true],
            ])('F8 keeps the local preview when it %s without a photo URL', async (_name, isReopened) => {
                const { app, send, message } = await loseAnswer();
                const attachment = uploaded('att-a.jpg', 'a.jpg', '');
                const withoutUrl = { ...message, attachment, attachments: [attachment] };

                if (isReopened) {
                    app.leave();
                }
                await send.fail(TEMPORARY);
                if (isReopened) {
                    saved.push({ ...withoutUrl, id: 'lost-1' } as ChatMessage);
                    await app.open();
                }
                else {
                    arrive(withoutUrl);
                }

                await waitFor(() => expect(tray()).toEqual([]));
                expect(log().queryAllByRole('img', { name: 'a.jpg' }).map(image => image.getAttribute('src'))).toEqual(['blob:local-1']);
                expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:local-1');
                app.leave();
                expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
            });
        });

        it('S11 still shows a text-only message at once, with Retry and Discard when it fails', async () => {
            const app = mountApp(transport);

            await app.open();
            type('hello');
            pressSend();
            expect(composer().value).toBe('');
            expect(log().getAllByText('hello')).toHaveLength(1);

            await waitFor(() => expect(sends).toHaveLength(1));
            await sends[0]!.fail(new ChatTransportError('temporary'));
            expect(composer().value).toBe('');
            expect(screen.getByText(`${CHAT_COPY.notSent}: ${CHAT_COPY.failureTemporary}`)).toBeTruthy();
            expect(screen.getByRole('button', { name: CHAT_COPY.discard })).toBeTruthy();

            fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.retry }));
            await waitFor(() => expect(sends).toHaveLength(2));
            expect(sends[1]!.draft.clientId).toBe(sends[0]!.draft.clientId);
            await sends[1]!.confirm();
            expect(log().getAllByText('hello')).toHaveLength(1);
        });

        it('S12 keeps showing the local preview when the server gives no image URL', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);
            const attachment = uploaded('att-a.jpg', 'a.jpg', '');

            await send.confirm({ attachment, attachments: [attachment] });

            expect(tray()).toEqual([]);
            expect(log().getByRole('img', { name: 'a.jpg' }).getAttribute('src')).toBe('blob:local-1');
            expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:local-1');
        });

        it('S13 does not send other text while the photo message is on its way', async () => {
            const app = mountApp(transport);

            await sendWithPhotos(app);
            type('something else');
            pressEnter();
            pressSend();
            await act(flush);

            expect(sends).toHaveLength(1);
            expect(composer().value).toBe('look');
        });

        it.each([
            ['has the message', true],
            ['was read before the message was saved', false],
        ])('S14 shows one bubble when the answer arrives while the reopened chat loads a page that %s', async (_name, hasMessage) => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app);
            const page = await transport.listMessages('ORDER-48213');
            const loading: Deferred<void> = deferred();

            app.leave();
            vi.mocked(transport.listMessages).mockImplementationOnce(async () => {
                await loading.promise;

                return hasMessage ? { ...page, messages: [...page.messages, ...saved] } : page;
            });

            const reads = vi.mocked(transport.listMessages).mock.calls.length;

            app.startOpening(CHAT_X);
            await waitFor(() => expect(transport.listMessages).toHaveBeenCalledTimes(reads + 1));
            await send.confirm();
            await act(async () => loading.resolve());
            await screen.findByText(HISTORY['48213']!);

            expect(log().getAllByText('look')).toHaveLength(1);
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
        });

        it('S15 keeps only the previews of photos the server gave no URL for', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app, 'look', ['a.jpg', 'b.jpg']);
            const attachments = [uploaded('att-a.jpg', 'a.jpg'), uploaded('att-b.jpg', 'b.jpg', '')];

            await send.confirm({ attachment: attachments[0]!, attachments });

            expect(log().getByRole('img', { name: 'a.jpg' }).getAttribute('src')).toBe('https://cdn.test/att-a.jpg');
            expect(log().getByRole('img', { name: 'b.jpg' }).getAttribute('src')).toBe('blob:local-2');
            expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
            expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:local-2');
        });

        it('S16 shows nothing as failed when the host app\'s callback throws', async () => {
            const app = mountApp(transport);

            app.onMessageSent.mockImplementation(() => {
                throw new Error('host app');
            });

            const send = await sendWithPhotos(app);

            await send.confirm();

            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(alerts()).toEqual([]);
            expect(screen.queryByText(new RegExp(CHAT_COPY.notSent))).toBeNull();
            expect(log().getAllByText('look')).toHaveLength(1);
        });
    });

    describe('the record of a photo message that was sent', () => {
        let drafts: ChatDraftStore;
        let onSaved: ReturnType<typeof vi.fn<(message: ChatMessage) => void>>;

        const records = () => (drafts as unknown as { attempts: Map<string, unknown[]> }).attempts.get('chat')?.length ?? 0;
        const remove = (index = 0) => drafts.cancelImage('chat', drafts.get('chat').images[index]!.key);

        async function add(name: string, id?: string) {
            const count = uploads.length;

            drafts.addImages('chat', [photo(name)], transport.capabilities);
            await waitFor(() => expect(uploads).toHaveLength(count + 1));
            await uploads[count]!.finish(id ?? `att-${name}`);
        }

        function send() {
            expect(drafts.sendWithImages('chat', 'look', null, onSaved)).toBe(true);

            return sends.at(-1)!;
        }

        beforeEach(() => {
            drafts = new ChatDraftStore(transport);
            onSaved = vi.fn();
        });

        it('is gone once the last photo of a refused message is removed', async () => {
            await add('a.jpg');
            await add('b.jpg');
            await send().fail(new ChatTransportError('rateLimited'));
            remove();
            expect(records()).toBe(1);
            remove();

            expect(records()).toBe(0);
        });

        it('is gone without photo ids, as nothing could find it, also after a lost answer or another send', async () => {
            vi.mocked(transport.uploadAttachment).mockImplementation(async (_id, file) => ({ url: `https://cdn.test/${file.name}`, name: file.name, size: 10, mimeType: 'image/jpeg' }));
            const addWithoutId = async (name: string) => {
                drafts.addImages('chat', [photo(name)], transport.capabilities);
                await waitFor(() => expect(drafts.get('chat').images.at(-1)?.status).toBe('uploaded'));
            };

            await addWithoutId('a.jpg');
            await send().fail(new ChatTransportError('temporary'));
            await addWithoutId('b.jpg');
            await send().confirm();
            expect(records()).toBe(0);

            await addWithoutId('c.jpg');
            await send().fail(new ChatTransportError('temporary'));
            remove();
            expect(records()).toBe(0);
        });

        it('stays while the message may be saved, also when a later try was refused, and is reported once', async () => {
            await add('a.jpg');
            await send().fail(new ChatTransportError('temporary'));

            const last = send();

            await last.fail(new ChatTransportError('rateLimited'));
            remove();
            expect(records()).toBe(1);
            const message = savedMessage(last.draft);

            drafts.settleSent('chat', [message]);
            drafts.settleSent('chat', [message]);
            expect(onSaved).toHaveBeenCalledTimes(1);
            expect(records()).toBe(0);
        });

        it('E4 settles nothing for the next account when the drafts are cleared while a send runs', async () => {
            await add('a.jpg');
            await send().fail(new ChatTransportError('temporary'));

            const last = send();

            drafts.settleSent('chat', [savedMessage(last.draft)]);
            drafts.clear();
            // The next account's own message, on its way when the former one's send fails.
            await add('b.jpg');
            drafts.setText('chat', 'look');
            const next = send();

            await last.fail(new ChatTransportError('temporary'));
            expect(drafts.get('chat').isSending).toBe(true);
            await next.fail(new ChatTransportError('temporary'));

            expect(onSaved).not.toHaveBeenCalled();
            expect(drafts.get('chat')).toMatchObject({ text: 'look', isSending: false, sendFailure: 'temporary', images: [{ name: 'b.jpg', status: 'uploaded' }] });
        });
    });

    describe('the record of a photo message after what Chat v2 answers (L1-L4)', () => {
        const lost = () => {
            throw new TypeError('Failed to fetch');
        };
        const busy = () => graphqlError('RETRYABLE_DEPENDENCY', 'busy');
        const notUnderstood = () => graphqlError('GRAPHQL_VALIDATION_FAILED', 'Unknown.');

        it.each([
            ['L1 is gone when the server says that it is busy', [busy], 0],
            ['L1 is gone when the server does not understand the message', [notUnderstood], 0],
            ['L2 stays when the answer is lost', [lost], 1],
            ['L2 stays when a proxy answers for the server', [() => graphqlError('503', 'Service Unavailable')], 1],
            ['L3 stays when the server is busy after an answer was lost', [lost, busy], 1],
            ['L4 stays when the server can\'t tell whether it saved the message', [() => graphqlError('INDETERMINATE_COMMIT', 'The save outcome is unknown.')], 1],
        ])('%s, once its photo is removed', async (_name, answers, records) => {
            const backend = new FakeBackend();
            const chatV2 = new ChatV2Transport({
                graphqlUrl: `${API}/graphql`, graphqlWsUrl: 'ws://api.test/graphql', apiOrigin: API, fetch: backend.fetch, createWsClient: new FakeWs().create, sleep: async () => undefined,
            });
            const attempts = (store: ChatDraftStore) => (store as unknown as { attempts: Map<string, unknown[]> }).attempts.get('GENERAL-me')?.length ?? 0;

            vi.spyOn(chatV2, 'uploadAttachment').mockResolvedValue(uploaded('att-1', 'a.jpg'));
            await chatV2.connect(ME);
            const drafts = new ChatDraftStore(chatV2);
            const draft = () => drafts.get('GENERAL-me');

            drafts.addImages('GENERAL-me', [photo('a.jpg')], chatV2.capabilities);
            await waitFor(() => expect(draft().images[0]?.status).toBe('uploaded'));
            for (const answer of answers) {
                backend.on('SendChatV2Message', answer);
                drafts.sendWithImages('GENERAL-me', 'look', null, vi.fn());
                await waitFor(() => expect(draft()).toMatchObject({ isSending: false, sendFailure: 'temporary' }));
            }
            expect(attempts(drafts)).toBe(1);
            drafts.cancelImage('GENERAL-me', draft().images[0]!.key);

            expect(attempts(drafts)).toBe(records);
            chatV2.disconnect();
        });
    });

    it('S20 changes nothing in a draft whose message is on its way', async () => {
        const drafts = new ChatDraftStore(transport);

        drafts.addImages('chat', [photo('a.jpg')], transport.capabilities);
        await waitFor(() => expect(uploads).toHaveLength(1));
        await uploads[0]!.finish('att-a.jpg');
        drafts.setText('chat', 'look');
        expect(drafts.sendWithImages('chat', 'look', null, vi.fn())).toBe(true);

        const sending = drafts.get('chat');

        drafts.setText('chat', 'other');
        drafts.setReplyTo('chat', { id: 'quoted' } as ChatMessage);
        drafts.cancelImage('chat', sending.images[0]!.key);
        drafts.addImages('chat', [photo('b.jpg')], transport.capabilities);
        expect(drafts.get('chat')).toBe(sending);
    });

    it.each([
        ['pasted', (files: File[]) => fireEvent.paste(composer(), { clipboardData: { files } })],
        ['dropped', (files: File[]) => fireEvent.drop(composer().closest('section')!, { dataTransfer: { files, types: ['Files'] } })],
    ])('F6 sends a file %s during an edit without the draft\'s quote, which stays', async (_name, give) => {
        transport.capabilities = { ...transport.capabilities, files: true };

        const app = mountApp(transport);

        await app.open();
        fireEvent.click(screen.getAllByRole('button', { name: CHAT_COPY.actionReply })[1]!);
        type('half a thought');
        fireEvent.click(screen.getAllByRole('button', { name: CHAT_COPY.actionMore })[0]!);
        fireEvent.click(await screen.findByText(CHAT_COPY.actionEdit));
        expect(composer().value).toBe(HISTORY['48213']);
        give([new File(['notes'], 'x.txt', { type: 'text/plain' })]);
        await waitFor(() => expect(uploads).toHaveLength(1));
        await uploads[0]!.finish('att-x');

        await waitFor(() => expect(sends).toHaveLength(1));
        expect(sends[0]!.draft).toMatchObject({ kind: 'file', attachment: { id: 'att-x' } });
        expect(sends[0]!.draft.replyToId).toBeUndefined();

        fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.cancel }));
        expect(composer().value).toBe('half a thought');
        expect(screen.getByText('Replying to Mai')).toBeTruthy();
    });

    it('S23 reports nothing of a message still being sent at sign-out (mock transport)', async () => {
        const mock = createMockChatTransport({ latencyMs: 20, typingMs: 0, autoReply: true });
        const events: ChatEvent[] = [];

        await mock.connect(ME);
        const { id } = await mock.openConversation(CHAT_X);

        mock.subscribe(event => events.push(event));
        void mock.sendMessage({ clientId: 'c1', conversationId: id, kind: 'text', text: 'late' });
        mock.disconnect();
        events.length = 0;
        await new Promise(resolve => setTimeout(resolve, 120));

        expect(events).toEqual([]);
    });

    describe('when the account changes', () => {
        /** A's text send with the chat open. The answer is pending. */
        async function sendText(app: ReturnType<typeof mountApp>) {
            await app.open();
            type('from A');
            pressSend();
            await waitFor(() => expect(sends).toHaveLength(1));

            return sends[0]!;
        }

        /** B signs in directly, with the chat still open. */
        async function switchToOther(app: ReturnType<typeof mountApp>) {
            app.signIn(OTHER);
            await waitFor(() => expect(transport.connect).toHaveBeenLastCalledWith(OTHER));
            await act(flush);
            await screen.findAllByText(HISTORY['48213']!);
        }

        function expectNothingOfA(app: ReturnType<typeof mountApp>) {
            expect(log().queryByText('from A')).toBeNull();
            expect(screen.queryByRole('button', { name: CHAT_COPY.retry })).toBeNull();
            expect(screen.queryByRole('button', { name: CHAT_COPY.discard })).toBeNull();
            expect(sends).toHaveLength(1);
            expect(app.onMessageSent).not.toHaveBeenCalled();
        }

        it('F1 shows the next user no failed text, and no way to send it', async () => {
            const app = mountApp(transport);

            await (await sendText(app)).fail(new ChatTransportError('temporary'));
            expect(screen.getByRole('button', { name: CHAT_COPY.retry })).toBeTruthy();
            await switchToOther(app);

            expectNothingOfA(app);
        });

        it.each<[string, (send: PendingSend) => Promise<void>]>([
            ['is refused', send => send.fail(new ChatTransportError('temporary'))],
            ['is saved', send => send.confirm({ senderId: ME.id })],
        ])('F1 shows and reports nothing to the next user when a text still on its way %s', async (_name, answer) => {
            const app = mountApp(transport);
            const send = await sendText(app);

            await switchToOther(app);
            expect(log().queryByText('from A')).toBeNull();
            await answer(send);
            await act(flush);

            expectNothingOfA(app);
        });

        it('F1 reports nothing to the host app when a text is saved after another user signed in', async () => {
            const app = mountApp(transport);
            const send = await sendText(app);

            await switchToOther(app);
            await send.confirm({ senderId: ME.id });

            expect(app.onMessageSent).not.toHaveBeenCalled();
        });

        it('F1 keeps the open window and a failed text when the same user reconnects', async () => {
            const app = mountApp(transport);

            await (await sendText(app)).fail(new ChatTransportError('temporary'));

            const box = composer();

            app.retryConnection();
            await waitFor(() => expect(transport.connect).toHaveBeenCalledTimes(2));
            await act(flush);

            expect(composer()).toBe(box);
            expect(log().getAllByText('from A')).toHaveLength(1);
            fireEvent.click(screen.getByRole('button', { name: CHAT_COPY.retry }));
            await waitFor(() => expect(sends).toHaveLength(2));
            expect(sends[1]!.draft).toEqual(sends[0]!.draft);
        });

        it('P1 drops the drafts of a chat that was left, and what they hold', async () => {
            const app = mountApp(transport);

            await app.open();
            await addUploaded('a.jpg');
            const [running] = await startUploads('b.jpg');

            type('from A');
            app.leave();
            // Leaving alone keeps them.
            expect(running!.signal?.aborted).toBe(false);
            app.signIn(OTHER);

            expect(running!.signal?.aborted).toBe(true);
            expect(transport.discardAttachment).toHaveBeenCalledWith('ORDER-48213', 'att-a.jpg');
            expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
            expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-2');
            await app.open();
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
        });

        it('P1 shows none of the draft to the next user of a chat that stays open', async () => {
            const app = mountApp(transport);

            await app.open();
            await addUploaded('a.jpg');
            type('from A');
            await switchToOther(app);

            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
        });

        it('P2 shows and reports nothing to the next user when an earlier user\'s send is confirmed', async () => {
            const app = mountApp(transport);
            const send = await sendWithPhotos(app, 'from A');

            await switchToOther(app);
            await send.confirm({ senderId: ME.id });
            await act(flush);

            expect(app.onMessageSent).not.toHaveBeenCalled();
            expect(app.notify.error).not.toHaveBeenCalled();
            expect(log().queryByText('from A')).toBeNull();
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(alerts()).toEqual([]);
        });

        it('P3 starts empty after signing out and in again as the same user', async () => {
            const app = mountApp(transport);

            await app.open();
            await addUploaded('a.jpg');
            type('from A');
            app.leave();
            await app.open();
            expect(composer().value).toBe('from A');

            app.leave();
            app.signIn(null);
            app.signIn(ME);
            await app.open();

            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
        });

        it('P4 keeps drafts when the same user reconnects', async () => {
            const app = mountApp(transport);

            await app.open();
            const [upload] = await startUploads('a.jpg');

            type('still mine');
            app.leave();
            app.retryConnection();
            await waitFor(() => expect(transport.connect).toHaveBeenCalledTimes(2));
            await upload!.finish('att-1');
            await app.open();

            expect(composer().value).toBe('still mine');
            expect(trayStates()).toEqual(['uploaded']);
        });

        it('P5 keeps and sends drafts in StrictMode', async () => {
            const app = mountApp(transport, ME, { strict: true });

            await app.open();
            await addUploaded('a.jpg');
            type('look');
            app.leave();
            await app.open();
            expect(composer().value).toBe('look');
            expect(trayStates()).toEqual(['uploaded']);

            pressSend();
            await waitFor(() => expect(sends).toHaveLength(1));
            await sends[0]!.confirm();
            expect(composer().value).toBe('');
            expect(tray()).toEqual([]);
            expect(log().getAllByText('look')).toHaveLength(1);
            expect(app.onMessageSent).toHaveBeenCalledTimes(1);
        });

        it('P7 brings no photo back that was being prepared at sign-out', async () => {
            const preparing = deferred();
            const app = mountApp(transport);

            shrink.hold = preparing.promise;
            await app.open();
            pick(photo('a.jpg'));
            expect(trayStates()).toEqual(['preparing']);
            app.signIn(null);
            await act(async () => preparing.resolve());
            await act(flush);
            app.signIn(ME);
            await app.open();

            expect(uploads).toEqual([]);
            expect(tray()).toEqual([]);
        });

        it('P7 discards an upload that ignores its signal and finishes after sign-out', async () => {
            const app = mountApp(transport);

            await app.open();
            const [upload] = await startUploads('a.jpg');

            app.signIn(null);
            await upload!.finish('att-late');
            expect(transport.discardAttachment).toHaveBeenCalledWith('ORDER-48213', 'att-late');
            app.signIn(ME);
            await app.open();

            expect(tray()).toEqual([]);
        });
    });
});

describe('the mock transport', () => {
    it('F7 finishes, or fails with Retry, an upload that runs when the same user reconnects', async () => {
        stubBrowser();
        shrink.hold = undefined;

        const transport = createMockChatTransport({ latencyMs: 60, typingMs: 0, autoReply: false });

        try {
            const app = mountApp(transport);

            await app.open();
            pick(photo('a.jpg'));
            await waitFor(() => expect(trayStates()).toEqual(['uploading']));
            app.leave();
            app.retryConnection();
            await app.open();

            await waitFor(() => expect(trayStates()).not.toEqual(['uploading']), { timeout: 3000 });
            if (trayStates()[0] === 'failed') {
                expect(screen.getByRole('button', { name: RETRY_UPLOAD })).toBeTruthy();
            }
            else {
                expect(trayStates()).toEqual(['uploaded']);
                expect(sendButton().disabled).toBe(false);
            }
        }
        finally {
            cleanup();
            transport.disconnect();
        }
    });
});

describe('Done after a photo message was confirmed in a chat opened again (Chat v2)', () => {
    const AGENT = { id: 'agent-7', name: 'An' };
    const CHAT = 'ORDER-48213';
    let backend: FakeBackend;
    let transport: ChatV2Transport;
    let stored: ReturnType<typeof remoteMessage>[];
    let foreign: ReturnType<typeof remoteMessage>[];
    let ws: FakeWs;

    const pressDone = async () => {
        let outcome: string | undefined;

        await act(async () => {
            outcome = await transport.markDone(CHAT).then(() => 'done', getFailureReason);
        });

        return outcome;
    };

    beforeEach(() => {
        stubBrowser();
        backend = new FakeBackend();
        ws = new FakeWs();
        stored = [remoteMessage('m-1', 'seq-1', { kind: 'CUSTOMER', authorId: 'cust-1', body: HISTORY['48213'] })];
        foreign = [];

        const remote = () => conversation({ id: 'conv-1', channel: 'ORDER', orderId: '48213', latestMessageSequence: stored.at(-1)!.sequence });

        backend.on('GetChatV2Conversations', () => ok('chatV2Conversations', { items: [remote()], nextCursor: null }));
        backend.on('GetChatV2Conversation', () => ok('chatV2Conversation', remote()));
        backend.on('GetChatV2StaffConversation', () => ok('chatV2StaffConversation', remote()));
        backend.on('GetChatV2Messages', () => ok('chatV2Messages', { items: [...stored], nextCursor: null }));
        backend.on('SendChatV2Message', () => {
            stored.push(...foreign, remoteMessage('m-9', 'seq-9', {
                authorId: AGENT.id,
                body: 'look',
                sentAt: '2026-11-27T03:05:00.000Z',
                attachments: [{ id: 'att-1', originalUrl: '/chat/att-1', format: 'JPEG', mime: 'image/jpeg', byteSize: 10 }],
            }));

            return ok('sendChatV2Message', { kind: 'CREATED', messageId: 'm-9', conversationId: 'conv-1', sequence: 'seq-9', sentAt: '2026-11-27T03:05:00.000Z' });
        });
        backend.on('MarkChatV2Done', ({ variables }) => (variables.input?.['expectedLatestMessageSequence'] === stored.at(-1)!.sequence
            ? ok('markChatV2Done', { kind: 'COMPLETED', changed: true, done: true, doneRevision: 1 })
            : graphqlError('STALE_STATE', 'A newer message arrived.')));
        transport = new ChatV2Transport({
            audience: 'STAFF',
            graphqlUrl: `${API}/graphql`,
            graphqlWsUrl: 'ws://api.test/graphql',
            apiOrigin: API,
            fetch: backend.fetch,
            createWsClient: ws.create,
            sleep: async () => undefined,
        });
        vi.spyOn(transport, 'uploadAttachment').mockResolvedValue(uploaded('att-1', 'a.jpg'));
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
        vi.restoreAllMocks();
    });

    /** Sends text with a photo and leaves the chat while the answer is pending. */
    async function sendAndLeave() {
        const app = mountApp(transport, AGENT);

        await app.open();
        pick(photo('a.jpg'));
        await waitFor(() => expect(trayStates()).toEqual(['uploaded']));
        type('look');

        const send = holdNext(backend, 'SendChatV2Message', { late: true });

        pressSend();
        await act(() => send.arrived);
        app.leave();

        return { app, send };
    }

    it('S6 works once everything saved meanwhile was displayed', async () => {
        foreign = [remoteMessage('m-8', 'seq-8', { kind: 'CUSTOMER', authorId: 'cust-1', body: 'one more thing', sentAt: '2026-11-27T03:04:00.000Z' })];

        const { app, send } = await sendAndLeave();

        send.release();
        await act(flush);
        await app.open();
        await act(flush);

        expect(composer().value).toBe('');
        expect(tray()).toEqual([]);
        expect(log().getAllByText('look')).toHaveLength(1);
        expect(log().getAllByText('one more thing')).toHaveLength(1);
        expect(await pressDone()).toBe('done');
    });

    it('S6b shows the photo before the refetch ends, and Done works after it', async () => {
        const { app, send } = await sendAndLeave();

        await app.open();
        await act(flush);

        const refetch = holdNext(backend, 'GetChatV2Messages');

        send.release();
        await act(() => refetch.arrived);
        await act(flush);
        expect(log().getAllByText('look')).toHaveLength(1);
        // It may refuse until the refetch is done, but not after.
        expect(['staleState', 'done']).toContain(await pressDone());

        refetch.release();
        await act(flush);
        expect(await pressDone()).toBe('done');
        expect(log().getAllByText('look')).toHaveLength(1);
    });

    it('S6b displays a customer message saved before the photo before Done works', async () => {
        foreign = [remoteMessage('m-8', 'seq-8', { kind: 'CUSTOMER', authorId: 'cust-1', body: 'one more thing', sentAt: '2026-11-27T03:04:00.000Z' })];

        const { app, send } = await sendAndLeave();

        await app.open();
        await act(flush);

        const refetch = holdNext(backend, 'GetChatV2Messages');

        send.release();
        await act(() => refetch.arrived);
        await act(flush);
        expect(log().getAllByText('look')).toHaveLength(1);
        expect(log().queryByText('one more thing')).toBeNull();
        expect(await pressDone()).toBe('staleState');
        expect(backend.count('MarkChatV2Done')).toBe(0);

        refetch.release();
        await act(flush);
        expect(log().getAllByText('one more thing')).toHaveLength(1);
        expect(await pressDone()).toBe('done');
    });

    it('shows a text once, as sent, when its answer got lost and the refetch brings it first', async () => {
        const app = mountApp(transport, AGENT);
        const answer = backend.handlers.get('SendChatV2Message')!;

        await app.open();
        await act(flush);
        backend.on('SendChatV2Message', (call) => {
            if (backend.count('SendChatV2Message') === 1) {
                answer(call);
                throw new TypeError('Failed to fetch');
            }

            return ok('sendChatV2Message', { kind: 'REPLAYED', messageId: 'm-9', conversationId: 'conv-1', sequence: 'seq-9', sentAt: '2026-11-27T03:05:00.000Z' });
        });
        type('look');
        pressSend();
        await act(async () => {
            ws.active.find(({ payload }) => payload.variables?.['input'])!.sink.next({ data: { chatV2Updates: { kind: 'MESSAGE', conversationId: 'conv-1', sequence: 'seq-9' } } });
            await flush();
        });

        expect(log().getAllByText('look')).toHaveLength(1);
        expect(screen.queryByText(new RegExp(CHAT_COPY.notSent))).toBeNull();
        expect(app.onMessageSent).toHaveBeenCalledTimes(1);
        expect(backend.count('SendChatV2Message')).toBe(2);
    });

    it.each([
        ['both answers are lost', () => { throw new TypeError('Failed to fetch'); }],
        ['the answer comes after it', undefined],
    ])('C8 a photo message read with its send key settles once when %s', async (_name, lose) => {
        backend.setLevel('sendKeyOnly');
        for (const [name, older] of [['GetChatV2ConversationsWithReceipts', 'GetChatV2Conversations'], ['GetChatV2ConversationWithReceipts', 'GetChatV2Conversation'], ['GetChatV2MessagesWithReactions', 'GetChatV2Messages']] as const) {
            backend.on(name, backend.handlers.get(older)!);
        }
        const app = mountApp(transport, AGENT);
        const answer = backend.handlers.get('SendChatV2Message')!;
        const gate = deferred();

        await app.open();
        await act(flush);
        pick(photo('a.jpg'));
        await waitFor(() => expect(trayStates()).toEqual(['uploaded']));
        type('look');
        backend.on('SendChatV2Message', async (call) => {
            if (backend.count('SendChatV2Message') === 1) {
                const saved = answer(call);

                Object.assign(stored.at(-1)!, { sendKey: call.variables.input?.['sendKey'] });
                await (lose ? undefined : gate.promise);

                return lose?.() ?? saved;
            }

            return lose!();
        });
        pressSend();
        await act(flush);
        await act(async () => {
            ws.active.find(({ payload }) => payload.variables?.['input'])!.sink.next({ data: { chatV2Updates: { kind: 'MESSAGE', conversationId: 'conv-1', sequence: 'seq-9' } } });
            await flush();
        });
        gate.resolve();
        await act(flush);
        await act(flush);

        expect(backend.last('GetChatV2MessagesWithReactions').query).toContain('sendKey');
        expect(log().getAllByText('look')).toHaveLength(1);
        expect(tray()).toEqual([]);
        expect(composer().value).toBe('');
        expect(alerts()).toEqual([]);
        expect(app.onMessageSent).toHaveBeenCalledTimes(1);
    });

    describe('another agent signs in with the chat open', () => {
        const OTHER_AGENT = { id: 'agent-9', name: 'Bao' };

        async function switchAgent() {
            const app = mountApp(transport, AGENT);
            /** Who the transport was connected as at each read of the chat's messages. */
            const readers: Array<string | undefined> = [];
            let connected: string | undefined;
            const { connect, listMessages } = transport;

            await app.open();
            await act(flush);
            vi.spyOn(transport, 'connect').mockImplementation(async (user) => {
                connected = undefined;
                await connect.call(transport, user);
                connected = user.id;
            });
            vi.spyOn(transport, 'listMessages').mockImplementation((...args) => {
                readers.push(connected);

                return listMessages.apply(transport, args);
            });
            connected = AGENT.id;
            app.signIn(OTHER_AGENT);
            await waitFor(() => expect(connected).toBe(OTHER_AGENT.id));
            await act(flush);
            await screen.findByText(HISTORY['48213']!);

            return readers;
        }

        it('F1 loads the messages from the session connected as that agent', async () => {
            const readers = await switchAgent();

            expect(readers.length).toBeGreaterThan(0);
            expect(new Set(readers)).toEqual(new Set([OTHER_AGENT.id]));
        });

        it('F1 keeps showing that agent new messages, and lets them press Done', async () => {
            await switchAgent();
            stored.push(remoteMessage('m-2', 'seq-2', { kind: 'CUSTOMER', authorId: 'cust-1', body: 'are you there?', sentAt: '2026-11-27T03:04:00.000Z' }));

            const live = ws.active.find(({ payload }) => payload.variables?.['input']);

            expect(live).toBeTruthy();
            await act(async () => {
                live!.sink.next({ data: { chatV2Updates: { kind: 'MESSAGE', conversationId: 'conv-1', sequence: 'seq-2' } } });
                await flush();
            });

            expect(log().getAllByText('are you there?')).toHaveLength(1);
            expect(await pressDone()).toBe('done');
        });
    });
});
