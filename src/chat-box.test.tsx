import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatAttachment, ChatConversation, ChatEventListener, ChatMessage } from './chat.type.ts';

import { ChatBox } from './chat-box.tsx';
import { ChatMessageContent } from './chat-message-content.tsx';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider, shouldAlert } from './chat-provider.tsx';
import { ChatTransportError } from './chat-transport.error.ts';
import { CHAT_V2_CAPABILITIES } from './chat-v2.transport.ts';

const ME = { id: 'me', name: 'Me' };

/** The first bytes of a real JPEG: the composer reads them to check the file is an image. */
const JPEG_BYTES = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);

describe('ChatBox', () => {
    let transport: MockChatTransport;

    beforeEach(() => {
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
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
    });

    function renderBox(me: typeof ME | null = ME, props: React.ComponentProps<typeof ChatBox> = { orderId: '48213', orderCode: 'CNL-48213' }) {
        return render(
            <ChatProvider transport={transport} me={me}>
                <ChatBox {...props} />
            </ChatProvider>,
        );
    }

    async function waitForComposer() {
        return screen.findByRole('textbox', { name: 'Type a message…' });
    }

    it('opens an unread chat at the latest message and marks it read', async () => {
        const scrollTops = new WeakMap<Element, number>();
        const restore = [
            vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000),
            vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300),
            vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
                return scrollTops.get(this) ?? 0;
            }),
            vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, value: number) {
                scrollTops.set(this, value);
            }),
        ];
        const markRead = vi.spyOn(transport, 'markRead');

        try {
            renderBox();

            await screen.findByText('Your order is delivered. Here is the receipt.');
            await waitFor(() => expect(markRead).toHaveBeenCalledWith('ORDER-48213', expect.anything()));
        }
        finally {
            restore.forEach(spy => spy.mockRestore());
        }
    });

    it('stays at the latest message when a photo loads, and lets the reader scroll up', async () => {
        let height = 1000;
        const scrollTops = new WeakMap<Element, number>();
        const restore = [
            vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height),
            vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300),
            vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
                return scrollTops.get(this) ?? 0;
            }),
            // Like a browser: no further than the bottom.
            vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, value: number) {
                scrollTops.set(this, Math.max(0, Math.min(value, height - 300)));
            }),
        ];

        try {
            renderBox();
            await screen.findByText('Your order is delivered. Here is the receipt.');
            const log = screen.getByRole('log');

            expect(log.scrollTop).toBe(700);

            // The photo loads: the browser reports the scroll before the resize.
            height = 1256;
            fireEvent.scroll(log);
            expect(log.scrollTop).toBe(956);
            expect(screen.queryByRole('button', { name: 'Go to latest messages' })).toBeNull();

            // Nothing changed size, so this is the reader.
            log.scrollTop = 400;
            fireEvent.scroll(log);
            expect(log.scrollTop).toBe(400);
            expect(screen.getByRole('button', { name: 'Go to latest messages' })).toBeTruthy();

            // A photo loading while they read must not pull them down.
            height = 1512;
            fireEvent.scroll(log);
            expect(log.scrollTop).toBe(400);
        }
        finally {
            restore.forEach(spy => spy.mockRestore());
        }
    });

    it('leaves keeping the reader\'s place to the list, not to the browser too', async () => {
        renderBox();

        await screen.findByText('Your order is delivered. Here is the receipt.');
        // Both at once move the view twice when older messages load (jsdom has no layout to show it).
        expect(screen.getByRole('log').className).toContain('[overflow-anchor:none]');
    });

    it('shows which teammate message a quote points to', async () => {
        const list = transport.listMessages;
        const base = { conversationId: 'ORDER-48213', kind: 'text' as const, reactions: [], createdAt: new Date().toISOString(), delivery: 'sent' as const };

        vi.stubGlobal('CSS', { escape: (value: string) => value });
        transport.listMessages = async (conversationId, params) => {
            const page = await list(conversationId, params);

            return {
                ...page,
                messages: [
                    ...page.messages,
                    { ...base, id: 'teammate-1', senderId: 'agent-9', senderName: 'Bao', fromMySide: true, text: 'Please log in', sequence: '01Y' },
                    { ...base, id: 'quoting-1', senderId: 'cust-1', senderName: 'Phong', text: 'Done', sequence: '01Z', replyTo: { messageId: 'teammate-1', senderName: 'Bao', kind: 'text' as const, text: 'Please log in' } },
                ],
            };
        };

        try {
            renderBox();
            await screen.findByText('Done');
            fireEvent.click(document.querySelector('[data-message-id="quoting-1"] button.text-left')!);

            await waitFor(() => expect(document.querySelector('[data-message-id="teammate-1"] .group')!.className).toContain('ring-offset-2'));
        }
        finally {
            vi.unstubAllGlobals();
        }
    });

    it('wraps a long sender name inside the bubble and cuts a long quoted name to one line', async () => {
        const name = 'Wolfeschlegelsteinhausenberger'.repeat(2);
        const list = transport.listMessages;

        transport.listMessages = async (conversationId, params) => ({
            ...await list(conversationId, params),
            messages: [{
                id: 'long-1',
                conversationId,
                senderId: 'cust-1',
                senderName: name,
                kind: 'text' as const,
                text: 'Done',
                reactions: [],
                createdAt: new Date().toISOString(),
                delivery: 'sent' as const,
                replyTo: { messageId: 'gone', senderName: name, kind: 'text' as const, text: 'Please log in' },
            }],
        });
        renderBox();
        await screen.findByText('Done');

        const [sender, quoted] = [...document.querySelectorAll('[data-message-id="long-1"] .group .font-semibold')];

        expect(sender!.textContent).toBe(name);
        expect(sender!.classList.contains('wrap-anywhere')).toBe(true);
        expect(quoted!.textContent).toBe(name);
        expect(quoted!.classList.contains('truncate')).toBe(true);
    });

    it('asks a logged-out visitor to log in', () => {
        renderBox(null);

        expect(screen.getByText('Log in to chat with our support team.')).toBeTruthy();
    });

    it('shows the host app\'s login prompt when it gives one', () => {
        render(
            <ChatProvider transport={transport} me={null} loginPrompt={<div>host login</div>}>
                <ChatBox />
            </ChatProvider>,
        );

        expect(screen.getByText('host login')).toBeTruthy();
    });

    it('uses the host app\'s translation, and English where it has none', async () => {
        render(
            <ChatProvider transport={transport} me={ME} translate={key => (key === 'messageInput' ? 'Nhập tin nhắn' : undefined)}>
                <ChatBox />
            </ChatProvider>,
        );

        // The file's first full chat render, so it pays the cold import cost when the suite runs in parallel.
        expect(await screen.findByRole('textbox', { name: 'Nhập tin nhắn' }, { timeout: 10_000 })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Add emoji' })).toBeTruthy();
    }, 15_000);

    it('shows retry when the connection fails, and recovers', async () => {
        transport.setFailConnect(true);
        renderBox();

        const retry = await screen.findByRole('button', { name: 'Retry' });

        transport.setFailConnect(false);
        fireEvent.click(retry);

        expect(await waitForComposer()).toBeTruthy();
    });

    it('shows retry when the conversation can\'t open', async () => {
        const open = vi.spyOn(transport, 'openConversation').mockRejectedValueOnce(new Error('boom'));

        renderBox();
        fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

        expect(await waitForComposer()).toBeTruthy();
        expect(open).toHaveBeenCalledTimes(2);
    });

    it('says when the customer hasn\'t started the chat yet', async () => {
        vi.spyOn(transport, 'openConversation').mockRejectedValue(new ChatTransportError('notStarted'));

        renderBox();

        expect(await screen.findByText('The customer hasn\'t started this chat yet.')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    });

    it('hides its own alert settings when the app alerts by itself, and reports sent messages', async () => {
        const sent = vi.fn();

        render(
            <ChatProvider transport={transport} me={ME} alerts={false} onMessageSent={sent}>
                <ChatBox orderId="48213" orderCode="CNL-48213" />
            </ChatProvider>,
        );

        const input = await waitForComposer();

        expect(screen.queryByRole('button', { name: 'Notification settings' })).toBeNull();
        fireEvent.change(input, { target: { value: 'On it' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        await waitFor(() => expect(sent).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'ORDER-48213' }),
            expect.objectContaining({ text: 'On it', delivery: 'sent' }),
        ));
    });

    it('passes the order through when opening the conversation', async () => {
        const open = vi.spyOn(transport, 'openConversation');

        renderBox(ME, { orderId: '48213', orderCode: 'CNL-48213', skipUpdateOrder: true });
        await waitForComposer();

        expect(open).toHaveBeenCalledWith({ orderId: '48213', orderCode: 'CNL-48213', skipUpdateOrder: true });
    });

    it('passes customerName through when opening the conversation, and omits it when empty', async () => {
        const open = vi.spyOn(transport, 'openConversation');

        const { rerender } = renderBox(ME, { orderId: '48213', orderCode: 'ORDER-20260910-0001', customerName: 'LeKy' });
        await waitForComposer();

        expect(open).toHaveBeenCalledWith({ orderId: '48213', orderCode: 'ORDER-20260910-0001', customerName: 'LeKy' });

        rerender(
            <ChatProvider transport={transport} me={ME}>
                <ChatBox orderId="48213" orderCode="ORDER-20260910-0001" customerName="" />
            </ChatProvider>,
        );
        await waitFor(() => expect(open).toHaveBeenCalledWith({ orderId: '48213', orderCode: 'ORDER-20260910-0001' }));
    });

    it('updates the header when the transport sends a newer copy of the open conversation', async () => {
        const staffTransport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false, isStaff: true });
        const listeners: ChatEventListener[] = [];
        const subscribe = staffTransport.subscribe.bind(staffTransport);
        vi.spyOn(staffTransport, 'subscribe').mockImplementation((listener) => {
            listeners.push(listener);
            return subscribe(listener);
        });
        let opened: ChatConversation | undefined;
        const open = staffTransport.openConversation.bind(staffTransport);
        vi.spyOn(staffTransport, 'openConversation').mockImplementation(async (params) => {
            const conversation = await open(params);
            opened = { ...conversation, participants: [ME, { id: 'peer', name: 'Customer' }] };
            return opened;
        });

        render(
            <ChatProvider transport={staffTransport} me={ME}>
                <ChatBox orderId="48213" orderCode="ORDER-20260910-0001" />
            </ChatProvider>,
        );
        await waitForComposer();
        expect(screen.getAllByText('Customer').length).toBeGreaterThan(0);

        act(() => {
            for (const listener of listeners) {
                listener({ type: 'conversation', conversation: { ...opened!, participants: [ME, { id: 'peer', name: 'Cara' }] } });
            }
        });
        expect((await screen.findAllByText('Cara')).length).toBeGreaterThan(0);

        act(() => {
            for (const listener of listeners) {
                listener({ type: 'conversation', conversation: { ...opened!, id: 'ORDER-other', participants: [ME, { id: 'peer', name: 'Someone Else' }] } });
            }
        });
        expect(screen.queryByText('Someone Else')).toBeNull();
        staffTransport.disconnect();
    });

    it('renders history with the welcome copy and an order header', async () => {
        renderBox();

        expect(await screen.findByText('Hi, how long will delivery take?')).toBeTruthy();
        expect(screen.getByText('Your order was created: CNL-48213.')).toBeTruthy();
        expect(screen.getByText('Unread messages')).toBeTruthy();
    });

    it('sends on Enter and clears the box', async () => {
        renderBox();

        const input = await waitForComposer();

        await screen.findByText('Hi, how long will delivery take?');
        fireEvent.change(input, { target: { value: 'hello there' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(await screen.findByText('hello there')).toBeTruthy();
        expect((input as HTMLTextAreaElement).value).toBe('');
    });

    it('shows Sent under my message, then Read once the other side has read it', async () => {
        const emit = new Set<Parameters<MockChatTransport['subscribe']>[0]>();
        const subscribe = transport.subscribe;
        const send = transport.sendMessage;

        transport.subscribe = (listener) => {
            emit.add(listener);

            return subscribe(listener);
        };
        transport.sendMessage = async draft => ({ ...await send(draft), sequence: '01C' });
        renderBox();

        const input = await waitForComposer();

        await screen.findByText('Hi, how long will delivery take?');
        fireEvent.change(input, { target: { value: 'receipt please' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await screen.findByText('Sent');

        act(() => emit.forEach(listener => listener({ type: 'read', conversationId: 'ORDER-48213', userId: 'peer', sequence: '01B' })));
        expect(screen.getByText('Sent')).toBeTruthy();
        act(() => emit.forEach(listener => listener({ type: 'read', conversationId: 'ORDER-48213', userId: 'peer', sequence: '01C' })));
        await waitFor(() => expect(screen.queryByText('Sent')).toBeNull());
        expect(screen.getAllByText('Read').length).toBeGreaterThan(0);
    });

    it('shows a teammate\'s message under their name, with Read once the customer has read it', async () => {
        const emit = new Set<Parameters<MockChatTransport['subscribe']>[0]>();
        const subscribe = transport.subscribe;
        const list = transport.listMessages;

        transport.subscribe = (listener) => {
            emit.add(listener);

            return subscribe(listener);
        };
        transport.listMessages = async (conversationId, params) => {
            const page = await list(conversationId, params);
            const teammate = {
                id: 'teammate-1',
                conversationId,
                senderId: 'agent-9',
                senderName: 'Bao',
                fromMySide: true,
                kind: 'text' as const,
                text: 'Please log in to character X',
                reactions: [],
                sequence: '01Z',
                createdAt: new Date().toISOString(),
                delivery: 'sent' as const,
            };

            return { ...page, messages: [...page.messages, teammate] };
        };
        renderBox();

        expect(await screen.findByText('Please log in to character X')).toBeTruthy();
        expect(screen.getByText('Bao')).toBeTruthy();
        expect(document.querySelector('[data-message-id="teammate-1"]')!.className).toContain('justify-end');
        expect(screen.getByText('Sent')).toBeTruthy();
        act(() => emit.forEach(listener => listener({ type: 'read', conversationId: 'ORDER-48213', userId: 'peer', sequence: '01Z' })));
        await waitFor(() => expect(screen.queryByText('Sent')).toBeNull());
        expect(screen.getAllByText('Read').length).toBeGreaterThan(0);
    });

    it('spaces out messages sent in a row and widens bubbles on phones only (classic look)', async () => {
        const list = transport.listMessages;

        transport.listMessages = async (conversationId, params) => {
            const page = await list(conversationId, params);
            const row = (id: string) => ({
                id,
                conversationId,
                senderId: ME.id,
                senderName: ME.name,
                kind: 'text' as const,
                text: id,
                reactions: [],
                createdAt: new Date().toISOString(),
                delivery: 'sent' as const,
            });

            return { ...page, messages: [row('first'), row('second')] };
        };
        render(
            <ChatProvider transport={transport} me={ME} appearance="classic">
                <ChatBox orderId="48213" />
            </ChatProvider>,
        );
        await screen.findByText('second');

        const first = document.querySelector('[data-message-id="first"]')!;
        const second = document.querySelector('[data-message-id="second"]')!;

        expect(first.classList.contains('mt-3')).toBe(true);
        expect(second.classList.contains('mt-2.5')).toBe(true);
        expect([...second.classList]).toEqual(expect.arrayContaining(['px-2', 'sm:px-4']));
        expect([...second.querySelector('.group')!.parentElement!.classList]).toEqual(expect.arrayContaining(['max-w-[85%]', 'sm:max-w-[78%]']));
    });

    it('keeps a new line on Shift+Enter', async () => {
        const send = vi.spyOn(transport, 'sendMessage');

        renderBox();

        const input = await waitForComposer();

        await screen.findByText('Hi, how long will delivery take?');
        fireEvent.change(input, { target: { value: 'line one' } });
        fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });

        expect(send).not.toHaveBeenCalled();
    });

    it('doesn\'t send a blank message', async () => {
        const send = vi.spyOn(transport, 'sendMessage');

        renderBox();

        const input = await waitForComposer();

        await screen.findByText('Hi, how long will delivery take?');
        fireEvent.change(input, { target: { value: '   ' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(send).not.toHaveBeenCalled();
    });

    it('shows Not sent with retry and discard when a send fails', async () => {
        renderBox();

        const input = await waitForComposer();

        await screen.findByText('Hi, how long will delivery take?');
        transport.setFailSends(true);
        fireEvent.change(input, { target: { value: 'will fail' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(await screen.findByText('Not sent')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
        await waitFor(() => expect(screen.queryByText('will fail')).toBeNull());
    });

    it('announces when support is typing, then shows the reply', async () => {
        renderBox();
        await screen.findByText('Hi, how long will delivery take?');

        act(() => transport.simulateIncoming('ORDER-48213', 'on it'));

        expect(screen.getByText('Cnlgaming Support is typing…')).toBeTruthy();
        expect(await screen.findByText('on it')).toBeTruthy();
        expect(screen.queryByText('Cnlgaming Support is typing…')).toBeNull();
    });

    it('keeps the Order header showing order code and supportTeamName even when multiple agents write', async () => {
        renderBox();
        await screen.findByText('Hi, how long will delivery take?');

        act(() => transport.simulateIncoming('ORDER-48213', 'I can help too', { id: 'agent-mai', name: 'Mai' }));

        expect(await screen.findByText('I can help too')).toBeTruthy();
        expect(screen.queryByLabelText(/^In this chat/)).toBeNull();
        const header = document.querySelector('header')!;
        expect(header.textContent).toContain('CNL-48213');
        expect(header.textContent).toContain('Cnlgaming Support');
    });

    it('shows the reconnecting banner on a lost connection', async () => {
        renderBox();
        await screen.findByText('Hi, how long will delivery take?');

        act(() => transport.setConnection('reconnecting'));

        expect(screen.getByText('Connection lost. Reconnecting…')).toBeTruthy();
    });
});

describe('ChatBox with a Phase 1 backend', () => {
    let transport: MockChatTransport;

    beforeEach(() => {
        globalThis.ResizeObserver ??= class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
        transport.capabilities = { ...CHAT_V2_CAPABILITIES, reply: false, reactions: false };
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
    });

    async function renderPhaseOne() {
        render(
            <ChatProvider transport={transport} me={ME}>
                <ChatBox orderId="48213" orderCode="CNL-48213" />
            </ChatProvider>,
        );
        await screen.findByText('Hi, how long will delivery take?');
    }

    it('hides search, voice, reactions, reply and presence', async () => {
        await renderPhaseOne();

        expect(screen.queryByRole('button', { name: 'Search in conversation' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Record a voice message' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Add reaction' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();
        expect(screen.queryByText('Online')).toBeNull();
        expect(screen.queryByText('👍')).toBeNull();
    });

    it('offers photos only, accepting the backend image types', async () => {
        await renderPhaseOne();

        expect(screen.getByRole('button', { name: 'Photo' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Attach' })).toBeNull();
        expect(screen.getByTestId('chat-file-input').getAttribute('accept')).toBe('image/jpeg,image/png,image/webp');
    });

    it('keeps copy but drops edit and delete from the message menu', async () => {
        await renderPhaseOne();

        fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[0]!);

        expect(await screen.findByText('Copy text')).toBeTruthy();
        expect(screen.queryByText('Edit')).toBeNull();
        expect(screen.queryByText('Delete')).toBeNull();
    });

    it('says why a send failed', async () => {
        vi.spyOn(transport, 'sendMessage').mockRejectedValueOnce(new ChatTransportError('orderUnpaid'));
        await renderPhaseOne();

        const input = screen.getByRole('textbox', { name: 'Type a message…' });

        fireEvent.change(input, { target: { value: 'hello' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(await screen.findByText('Not sent: Order chat starts after payment.')).toBeTruthy();
    });

    it('keeps Send off until the photo is uploaded, and cancel takes it out', async () => {
        const uploads: Array<{ signal?: AbortSignal | undefined; resolve: (attachment: ChatAttachment) => void }> = [];

        URL.createObjectURL = vi.fn(() => 'blob:local');
        URL.revokeObjectURL = vi.fn();
        vi.spyOn(transport, 'uploadAttachment').mockImplementation((_id, _file, _progress, signal) => new Promise((resolve) => {
            uploads.push({ signal, resolve });
        }));
        await renderPhaseOne();

        const send = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;

        fireEvent.change(screen.getByTestId('chat-file-input'), { target: { files: [new File([JPEG_BYTES], 'a.jpg', { type: 'image/jpeg' })] } });
        expect(await screen.findByRole('status', { name: 'Uploading a.jpg' })).toBeTruthy();
        fireEvent.change(screen.getByRole('textbox', { name: 'Type a message…' }), { target: { value: 'look' } });
        expect(send().disabled).toBe(true);

        await waitFor(() => expect(uploads).toHaveLength(1));
        act(() => uploads[0]!.resolve({ id: 'att-1', url: 'https://cdn.test/a.jpg', name: 'a.jpg', size: 1, mimeType: 'image/jpeg' }));
        await waitFor(() => expect(send().disabled).toBe(false));

        // A second photo: Send is off again while it uploads, and cancelling it aborts the upload.
        fireEvent.change(screen.getByTestId('chat-file-input'), { target: { files: [new File([JPEG_BYTES], 'b.jpg', { type: 'image/jpeg' })] } });
        await waitFor(() => expect(uploads).toHaveLength(2));
        expect(send().disabled).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'Cancel upload' }));
        expect(uploads[1]!.signal?.aborted).toBe(true);
        expect(screen.getAllByTestId('chat-image-draft')).toHaveLength(1);
        expect(send().disabled).toBe(false);
    });

    it('shows a failed photo with a retry button', async () => {
        URL.createObjectURL = vi.fn(() => 'blob:local');
        URL.revokeObjectURL = vi.fn();
        vi.spyOn(transport, 'uploadAttachment')
            .mockRejectedValueOnce(new ChatTransportError('temporary'))
            .mockResolvedValueOnce({ id: 'att-1', url: 'https://cdn.test/a.jpg', name: 'a.jpg', size: 1, mimeType: 'image/jpeg' });
        await renderPhaseOne();

        fireEvent.change(screen.getByTestId('chat-file-input'), { target: { files: [new File([JPEG_BYTES], 'a.jpg', { type: 'image/jpeg' })] } });

        const retry = await screen.findByRole('button', { name: 'Retry upload: Couldn\'t reach chat. Retry in a moment.' });

        expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(retry);
        await waitFor(() => expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false));
    });

    describe('a photo that fails', () => {
        const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj');

        function renderWithNotify() {
            const notify = { error: vi.fn(), success: vi.fn() };

            URL.createObjectURL = vi.fn(() => 'blob:local');
            URL.revokeObjectURL = vi.fn();
            render(
                <ChatProvider transport={transport} me={ME} notify={notify}>
                    <ChatBox orderId="48213" orderCode="CNL-48213" />
                </ChatProvider>,
            );

            return notify;
        }

        const UNSUPPORTED = 'This file type isn\'t supported. Send a JPG, PNG, or WebP photo.';

        it('says the file type is not supported, in a toast and on hover, for a PDF renamed .jpg', async () => {
            const upload = vi.spyOn(transport, 'uploadAttachment');
            const notify = renderWithNotify();

            await screen.findByText('Hi, how long will delivery take?');
            fireEvent.change(screen.getByTestId('chat-file-input'), { target: { files: [new File([PDF_BYTES], 'invoice.jpg', { type: 'image/jpeg' })] } });

            const failed = await screen.findByRole('alert', { name: UNSUPPORTED });

            expect(upload).not.toHaveBeenCalled();
            expect(notify.error).toHaveBeenCalledTimes(1);
            expect(notify.error).toHaveBeenCalledWith(`invoice.jpg: ${UNSUPPORTED}`);

            // Hover shows the same reason, not the generic "can't be sent".
            fireEvent.mouseEnter(failed);
            expect((await screen.findAllByText(UNSUPPORTED)).length).toBeGreaterThan(0);
            expect(screen.queryByText('This message can\'t be sent.')).toBeNull();

            // Re-rendering the composer (typing) doesn't toast it again.
            fireEvent.change(screen.getByRole('textbox', { name: 'Type a message…' }), { target: { value: 'hello' } });
            expect(notify.error).toHaveBeenCalledTimes(1);
        });

        it('toasts a failed upload once, and again when the retry fails again', async () => {
            vi.spyOn(transport, 'uploadAttachment')
                .mockRejectedValueOnce(new ChatTransportError('temporary'))
                .mockRejectedValueOnce(new ChatTransportError('rateLimited'));

            const notify = renderWithNotify();

            await screen.findByText('Hi, how long will delivery take?');
            fireEvent.change(screen.getByTestId('chat-file-input'), { target: { files: [new File([JPEG_BYTES], 'a.jpg', { type: 'image/jpeg' })] } });

            fireEvent.click(await screen.findByRole('button', { name: 'Retry upload: Couldn\'t reach chat. Retry in a moment.' }));
            await waitFor(() => expect(notify.error).toHaveBeenCalledTimes(2));
            expect(notify.error).toHaveBeenNthCalledWith(1, 'a.jpg: Couldn\'t reach chat. Retry in a moment.');
            expect(notify.error).toHaveBeenNthCalledWith(2, 'a.jpg: You\'re sending too fast. Wait a moment, then retry.');
        });

        it('lists only the types the server takes', async () => {
            transport.capabilities = { ...CHAT_V2_CAPABILITIES, imageMimeTypes: ['image/jpeg', 'image/png'] };

            const notify = renderWithNotify();

            await screen.findByText('Hi, how long will delivery take?');
            fireEvent.change(screen.getByTestId('chat-file-input'), { target: { files: [new File([PDF_BYTES], 'x.jpg', { type: 'image/jpeg' })] } });
            await waitFor(() => expect(notify.error).toHaveBeenCalledWith('x.jpg: This file type isn\'t supported. Send a JPG or PNG photo.'));
        });
    });

    it('shows chat as unavailable when the backend has it off', async () => {
        vi.spyOn(transport, 'connect').mockRejectedValueOnce(new ChatTransportError('chatUnavailable'));
        render(
            <ChatProvider transport={transport} me={ME}>
                <ChatBox />
            </ChatProvider>,
        );

        expect(await screen.findByText('Chat is unavailable right now.')).toBeTruthy();
    });

    it('shows migrating copy and retries when connect fails with migrating', async () => {
        vi.spyOn(transport, 'connect')
            .mockRejectedValueOnce(new ChatTransportError('migrating'))
            .mockResolvedValueOnce(undefined);
        render(
            <ChatProvider transport={transport} me={ME}>
                <ChatBox orderId="48213" orderCode="CNL-48213" />
            </ChatProvider>,
        );

        expect(await screen.findByText('Chat is moving, back in a few minutes.')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByRole('textbox', { name: 'Type a message…' })).toBeTruthy();
    });

    it('shows migrating copy and retries when openConversation fails with migrating', async () => {
        const open = transport.openConversation.bind(transport);

        vi.spyOn(transport, 'openConversation')
            .mockRejectedValueOnce(new ChatTransportError('migrating'))
            .mockImplementationOnce(open);
        render(
            <ChatProvider transport={transport} me={ME}>
                <ChatBox orderId="48213" orderCode="CNL-48213" />
            </ChatProvider>,
        );

        expect(await screen.findByText('Chat is moving, back in a few minutes.')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByRole('textbox', { name: 'Type a message…' })).toBeTruthy();
    });

    it('shows migrating copy when sendMessage fails with migrating', async () => {
        vi.spyOn(transport, 'sendMessage').mockRejectedValueOnce(new ChatTransportError('migrating'));
        await renderPhaseOne();

        const input = screen.getByRole('textbox', { name: 'Type a message…' });

        fireEvent.change(input, { target: { value: 'hello' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(await screen.findByText('Not sent: Chat is moving, back in a few minutes.')).toBeTruthy();
    });

    it('shows migrating copy and retries when ChatWindow listMessages fails with migrating', async () => {
        const originalList = transport.listMessages.bind(transport);

        vi.spyOn(transport, 'listMessages')
            .mockRejectedValueOnce(new ChatTransportError('migrating'))
            .mockImplementationOnce(originalList);

        render(
            <ChatProvider transport={transport} me={ME}>
                <ChatBox orderId="48213" orderCode="CNL-48213" />
            </ChatProvider>,
        );

        expect(await screen.findByText('Chat is moving, back in a few minutes.')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByText('Hi, how long will delivery take?')).toBeTruthy();
    });
});

describe('ChatMessageContent legacy files', () => {
    let transport: MockChatTransport;

    beforeEach(() => {
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
    });

    afterEach(() => {
        cleanup();
        transport.disconnect();
    });

    function renderContent(message: ChatMessage) {
        return render(
            <ChatProvider transport={transport} me={ME}>
                <ChatMessageContent message={message} />
            </ChatProvider>,
        );
    }

    const baseMessage: Omit<ChatMessage, 'kind'> = {
        id: 'm1',
        conversationId: 'ORDER-1',
        senderId: 'support',
        senderName: 'Support',
        text: '',
        reactions: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        delivery: 'sent',
    };

    it('renders available LEGACY_FILE chip as a download link with no inline img', () => {
        const { container } = renderContent({
            ...baseMessage,
            kind: 'file',
            attachments: [{
                id: 'f1',
                kind: 'file',
                url: 'https://api.test/rest/chat-v2/files/f1?audience=CUSTOMER',
                name: 'receipt.pdf',
                size: 2048,
                mimeType: 'application/pdf',
                available: true,
            }],
        });

        const link = screen.getByRole('link', { name: 'Download receipt.pdf' });

        expect(link.getAttribute('href')).toBe('https://api.test/rest/chat-v2/files/f1?audience=CUSTOMER');
        expect(link.getAttribute('download')).toBe('receipt.pdf');
        expect(link.getAttribute('rel')).toContain('noopener');
        expect(screen.getByText('2.0 KB')).toBeTruthy();
        expect(container.querySelector('img')).toBeNull();
    });

    it('renders unavailable LEGACY_FILE chip as non-link "File no longer available" with fileName', () => {
        renderContent({
            ...baseMessage,
            kind: 'file',
            attachments: [{
                id: 'f2',
                kind: 'file',
                url: '',
                name: 'old.zip',
                size: 1024,
                mimeType: 'application/zip',
                available: false,
            }],
        });

        expect(screen.queryByRole('link')).toBeNull();
        expect(screen.getByText('old.zip')).toBeTruthy();
        expect(screen.getByText(/File no longer available/)).toBeTruthy();
    });

    it('renders mixed image and LEGACY_FILE attachments together without rendering legacy file as img', () => {
        const { container } = renderContent({
            ...baseMessage,
            kind: 'image',
            attachments: [
                {
                    id: 'img-1',
                    url: 'https://api.test/rest/chat-v2/images/img-1?audience=CUSTOMER',
                    name: 'photo.png',
                    size: 500,
                    mimeType: 'image/png',
                },
                {
                    id: 'f3',
                    kind: 'file',
                    url: 'https://api.test/rest/chat-v2/files/f3?audience=CUSTOMER',
                    name: 'guide.txt',
                    size: 128,
                    mimeType: 'text/plain',
                    available: true,
                },
            ],
        });

        expect(container.querySelectorAll('img')).toHaveLength(1);
        expect(screen.getByRole('link', { name: 'Download guide.txt' })).toBeTruthy();
    });

    it('leaves a gap between an image or a file and the text sent with it, and none without one', () => {
        const image = { id: 'img-1', url: 'https://api.test/rest/chat-v2/images/img-1?audience=CUSTOMER', name: 'photo.png', size: 500, mimeType: 'image/png' };
        const file = { id: 'f1', kind: 'file' as const, url: 'https://api.test/rest/chat-v2/files/f1?audience=CUSTOMER', name: 'guide.txt', size: 128, mimeType: 'text/plain', available: true };

        renderContent({ ...baseMessage, kind: 'image', text: 'With a photo', attachments: [image] });
        renderContent({ ...baseMessage, kind: 'file', text: 'With a file', attachments: [file] });
        renderContent({ ...baseMessage, kind: 'text', text: 'On its own' });

        expect(screen.getByText('With a photo').closest('.mt-3')).not.toBeNull();
        expect(screen.getByText('With a file').closest('.mt-3')).not.toBeNull();
        expect(screen.getByText('On its own').closest('.mt-3')).toBeNull();
        expect(screen.getByText('On its own').closest('.leading-relaxed')).not.toBeNull();
    });
});

describe('shouldAlert', () => {
    const message = { senderId: 'them', kind: 'text' } as Parameters<typeof shouldAlert>[0];

    it('alerts for a conversation that isn\'t on screen', () => {
        expect(shouldAlert(message, 'me', false, false)).toBe(true);
    });

    it('stays quiet when the conversation is on screen in a visible tab', () => {
        expect(shouldAlert(message, 'me', true, false)).toBe(false);
    });

    it('alerts when the conversation is open but the tab is hidden', () => {
        expect(shouldAlert(message, 'me', true, true)).toBe(true);
    });

    it('never alerts for my own or system messages', () => {
        expect(shouldAlert({ ...message, senderId: 'me' }, 'me', false, true)).toBe(false);
        expect(shouldAlert({ ...message, kind: 'system' }, 'me', false, true)).toBe(false);
    });

    it('never alerts for a teammate\'s message', () => {
        expect(shouldAlert({ ...message, fromMySide: true }, 'me', false, true)).toBe(false);
    });
});

describe('Order and General chat display', () => {
    const ULID_1 = '01J00000000000000000000001';
    const ULID_2 = '01J00000000000000000000002';
    const ULID_3 = '01J00000000000000000000003';
    const ULID_4 = '01J00000000000000000000004';
    const ULID_5 = '01J00000000000000000000005';
    const ULID_6 = '01J00000000000000000000006';

    beforeEach(() => {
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
    });

    afterEach(() => {
        cleanup();
    });

    function makeMessage(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
        return {
            id,
            conversationId: 'GENERAL-me',
            senderId: 'agent-1',
            senderName: 'Alice',
            senderRole: 'staff',
            kind: 'text',
            text: `msg-${id}`,
            reactions: [],
            createdAt: '2026-12-18T00:00:00.000Z',
            delivery: 'sent',
            ...extra,
        };
    }

    function setupTransport(options: {
        isStaff?: boolean;
        supportTeamName?: string;
        presence?: boolean;
        conversation: ChatConversation;
        messages: ChatMessage[];
    }) {
        const t = createMockChatTransport({
            latencyMs: 0,
            typingMs: 0,
            autoReply: false,
            ...(options.isStaff ? { isStaff: true } : {}),
            ...(options.supportTeamName ? { supportTeamName: options.supportTeamName } : {}),
        });
        t.capabilities = { ...t.capabilities, presence: options.presence ?? false };
        vi.spyOn(t, 'openConversation').mockResolvedValue(options.conversation);
        vi.spyOn(t, 'listMessages').mockResolvedValue({ messages: options.messages, hasMore: false });
        vi.spyOn(t, 'markRead').mockResolvedValue(undefined);

        return t;
    }

    it('shows the backend welcome lines (the customer\'s language) instead of its own, and its own text without them', async () => {
        const orderConv: ChatConversation = {
            id: 'ORDER-1',
            kind: 'order',
            title: 'CNL-100',
            orderCode: 'CNL-100',
            participants: [ME, { id: 'cust-1', name: 'Customer Jane' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };
        const message = makeMessage('m-1', { conversationId: 'ORDER-1', text: 'Hello' });
        const withLines = setupTransport({
            isStaff: true,
            conversation: { ...orderConv, welcomeLines: ['Заказ создан: CNL-100.', 'Мы получили ваш заказ.'] },
            messages: [message],
        });
        const { unmount } = render(
            <ChatProvider transport={withLines} me={ME} appearance="classic">
                <ChatBox orderId="1" orderCode="CNL-100" />
            </ChatProvider>,
        );

        expect(await screen.findByText('Заказ создан: CNL-100.')).toBeTruthy();
        expect(screen.getByText('Мы получили ваш заказ.')).toBeTruthy();
        expect(screen.queryByText('Your order was created: CNL-100.')).toBeNull();
        unmount();
        withLines.disconnect();

        const without = setupTransport({ isStaff: true, conversation: orderConv, messages: [message] });
        render(
            <ChatProvider transport={without} me={ME} appearance="classic">
                <ChatBox orderId="1" orderCode="CNL-100" />
            </ChatProvider>,
        );

        expect(await screen.findByText('Your order was created: CNL-100.')).toBeTruthy();
        without.disconnect();
    });

    it('renders team avatar ("CS", ignoring own avatar URL) with real name for staff messages in Order chats on both sides, while customer messages and optimistic messages follow role rules', async () => {
        const orderConv: ChatConversation = {
            id: 'ORDER-1',
            kind: 'order',
            title: 'CNL-100',
            orderCode: 'CNL-100',
            participants: [ME, { id: 'cust-1', name: 'Customer Jane' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };
        const staffMsg = makeMessage('m-staff', {
            conversationId: 'ORDER-1',
            senderId: 'agent-mai',
            senderName: 'Mai',
            senderAvatarUrl: 'https://cdn.test/mai.png',
            senderRole: 'staff',
            text: 'Working on your order',
        });
        const customerMsg = makeMessage('m-cust', {
            conversationId: 'ORDER-1',
            senderId: 'cust-1',
            senderName: 'Customer Jane',
            senderAvatarUrl: 'https://cdn.test/jane.png',
            senderRole: 'customer',
            text: 'Thanks!',
        });
        const optimisticWithoutRole = makeMessage('m-opt', {
            conversationId: 'ORDER-1',
            senderId: ME.id,
            senderName: ME.name,
            senderAvatarUrl: 'https://cdn.test/me.png',
            text: 'Optimistic message',
        });
        delete optimisticWithoutRole.senderRole;

        // Customer side (classic shows avatars for both sides)
        const customerTransport = setupTransport({
            isStaff: false,
            conversation: { ...orderConv, participants: [ME, { id: 'support', name: 'Cnlgaming Support' }] },
            messages: [staffMsg, customerMsg, optimisticWithoutRole],
        });
        const { unmount } = render(
            <ChatProvider transport={customerTransport} me={ME} appearance="classic">
                <ChatBox orderId="1" orderCode="CNL-100" />
            </ChatProvider>,
        );
        await screen.findByText('Working on your order');

        const staffBubble = document.querySelector('[data-message-id="m-staff"]')!;
        expect(staffBubble.textContent).toContain('Mai');
        expect(staffBubble.textContent).toContain('CS');
        expect(staffBubble.querySelector('img[src="https://cdn.test/mai.png"]')).toBeNull();

        const custBubble = document.querySelector('[data-message-id="m-cust"]')!;
        expect(custBubble.querySelector('img[src="https://cdn.test/jane.png"]')).toBeTruthy();

        const optCustomerBubble = document.querySelector('[data-message-id="m-opt"]')!;
        expect(optCustomerBubble.querySelector('img[src="https://cdn.test/me.png"]')).toBeTruthy();

        unmount();
        customerTransport.disconnect();

        // Staff side (classic shows avatars for both sides; optimistic message from staff uses team avatar)
        const staffTransport = setupTransport({
            isStaff: true,
            conversation: orderConv,
            messages: [staffMsg, customerMsg, optimisticWithoutRole],
        });
        render(
            <ChatProvider transport={staffTransport} me={ME} appearance="classic">
                <ChatBox orderId="1" orderCode="CNL-100" />
            </ChatProvider>,
        );
        await screen.findByText('Working on your order');

        const staffSideAgentBubble = document.querySelector('[data-message-id="m-staff"]')!;
        expect(staffSideAgentBubble.textContent).toContain('Mai');
        expect(staffSideAgentBubble.textContent).toContain('CS');
        expect(staffSideAgentBubble.querySelector('img[src="https://cdn.test/mai.png"]')).toBeNull();

        const staffSideCustBubble = document.querySelector('[data-message-id="m-cust"]')!;
        expect(staffSideCustBubble.querySelector('img[src="https://cdn.test/jane.png"]')).toBeTruthy();

        const optStaffBubble = document.querySelector('[data-message-id="m-opt"]')!;
        expect(optStaffBubble.textContent).toContain('CS');
        expect(optStaffBubble.querySelector('img[src="https://cdn.test/me.png"]')).toBeNull();

        staffTransport.disconnect();
    });

    it('keeps each agent\'s own avatar and name in General chats', async () => {
        const generalConv: ChatConversation = {
            id: 'GENERAL-me',
            kind: 'general',
            title: 'Cnlgaming Support',
            participants: [ME, { id: 'support', name: 'Cnlgaming Support' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };
        const t = setupTransport({
            isStaff: false,
            conversation: generalConv,
            messages: [
                makeMessage('m-1', {
                    senderId: 'agent-mai',
                    senderName: 'Mai',
                    senderAvatarUrl: 'https://cdn.test/mai.png',
                    senderRole: 'staff',
                    sequence: ULID_1,
                    text: 'Hello from general',
                }),
            ],
        });

        render(
            <ChatProvider transport={t} me={ME} appearance="classic">
                <ChatBox />
            </ChatProvider>,
        );
        await screen.findByText('Hello from general');

        const bubble = document.querySelector('[data-message-id="m-1"]')!;
        expect(bubble.textContent).toContain('Mai');
        expect(bubble.querySelector('img[src="https://cdn.test/mai.png"]')).toBeTruthy();
        t.disconnect();
    });

    it.each(['dark', 'classic'] as const)('renders Order header for customer (order code + supportTeamName) and staff (order code + customer name only) in %s', async (appearance) => {
        const orderConv: ChatConversation = {
            id: 'ORDER-2',
            kind: 'order',
            title: 'CNL-200',
            orderCode: 'CNL-200',
            participants: [ME, { id: 'cust-1', name: 'Jane Doe' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };
        const messages = [
            makeMessage('m1', { conversationId: 'ORDER-2', senderId: 'cust-1', senderName: 'Jane Doe', senderRole: 'customer', text: 'Hi' }),
            makeMessage('m2', { conversationId: 'ORDER-2', senderId: 'agent-1', senderName: 'Alice', senderRole: 'staff', text: 'Hello' }),
            makeMessage('m3', { conversationId: 'ORDER-2', senderId: 'agent-2', senderName: 'Bob', senderRole: 'staff', text: 'Helping too' }),
        ];

        const customerTransport = setupTransport({ isStaff: false, conversation: orderConv, messages });
        const { unmount } = render(
            <ChatProvider transport={customerTransport} me={ME} appearance={appearance}>
                <ChatBox orderId="2" orderCode="CNL-200" />
            </ChatProvider>,
        );
        await screen.findByText('Helping too');
        let header = document.querySelector('header')!;
        expect(header.textContent).toContain('CNL-200');
        expect(header.textContent).toContain('Cnlgaming Support');
        expect(header.textContent).not.toContain('Jane Doe');
        unmount();
        customerTransport.disconnect();

        const staffTransport = setupTransport({ isStaff: true, conversation: orderConv, messages });
        render(
            <ChatProvider transport={staffTransport} me={ME} appearance={appearance}>
                <ChatBox orderId="2" orderCode="CNL-200" />
            </ChatProvider>,
        );
        await screen.findByText('Helping too');
        header = document.querySelector('header')!;
        expect(header.textContent).toContain('CNL-200');
        expect(header.textContent).toContain('Jane Doe');
        expect(header.textContent).not.toContain('Alice');
        expect(header.textContent).not.toContain('Bob');
        staffTransport.disconnect();
    });

    it('renders General customer header for 0, 1, 3, and 4 staff since Done', async () => {
        const baseConv: ChatConversation = {
            id: 'GENERAL-me',
            kind: 'general',
            title: 'Cnlgaming Support',
            participants: [ME, { id: 'support', name: 'Cnlgaming Support' }],
            doneThroughSequence: ULID_1,
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };

        // 0 staff since Done (only before Done)
        let t = setupTransport({
            isStaff: false,
            conversation: baseConv,
            messages: [
                makeMessage('before', { senderId: 'agent-old', senderName: 'Old Agent', sequence: ULID_1, text: 'Old reply' }),
            ],
        });
        let view = render(<ChatProvider transport={t} me={ME}><ChatBox /></ChatProvider>);
        await screen.findByText('Old reply');
        let header = document.querySelector('header')!;
        expect(header.textContent).toContain('CS');
        expect(header.textContent).toContain('Our support team will reply here');
        expect(header.textContent).not.toContain('Old Agent');
        view.unmount();
        t.disconnect();

        // 1 staff since Done
        t = setupTransport({
            isStaff: false,
            conversation: baseConv,
            messages: [
                makeMessage('a1', { senderId: 'agent-1', senderName: 'Alice', sequence: ULID_2, text: 'Hi 1' }),
            ],
        });
        view = render(<ChatProvider transport={t} me={ME}><ChatBox /></ChatProvider>);
        await screen.findByText('Hi 1');
        header = document.querySelector('header')!;
        expect(header.textContent).toContain('AL');
        expect(header.textContent).toContain('Alice');
        expect(header.textContent).not.toContain('Cnlgaming Support');
        view.unmount();
        t.disconnect();

        // 3 staff since Done
        t = setupTransport({
            isStaff: false,
            conversation: baseConv,
            messages: [
                makeMessage('a1', { senderId: 'agent-1', senderName: 'Alice', sequence: ULID_2, text: 'Hi 1' }),
                makeMessage('a2', { senderId: 'agent-2', senderName: 'Bob', sequence: ULID_3, text: 'Hi 2' }),
                makeMessage('a3', { senderId: 'agent-3', senderName: 'Cara', sequence: ULID_4, text: 'Hi 3' }),
            ],
        });
        view = render(<ChatProvider transport={t} me={ME}><ChatBox /></ChatProvider>);
        await screen.findByText('Hi 3');
        header = document.querySelector('header')!;
        expect(header.textContent).toContain('Alice, Bob, Cara');
        expect(header.textContent).not.toContain('+1');
        view.unmount();
        t.disconnect();

        // 4 staff since Done
        t = setupTransport({
            isStaff: false,
            conversation: baseConv,
            messages: [
                makeMessage('a1', { senderId: 'agent-1', senderName: 'Alice', sequence: ULID_2, text: 'Hi 1' }),
                makeMessage('a2', { senderId: 'agent-2', senderName: 'Bob', sequence: ULID_3, text: 'Hi 2' }),
                makeMessage('a3', { senderId: 'agent-3', senderName: 'Cara', sequence: ULID_4, text: 'Hi 3' }),
                makeMessage('a4', { senderId: 'agent-4', senderName: 'Dan', sequence: ULID_5, text: 'Hi 4' }),
            ],
        });
        view = render(<ChatProvider transport={t} me={ME}><ChatBox /></ChatProvider>);
        await screen.findByText('Hi 4');
        header = document.querySelector('header')!;
        expect(header.textContent).toContain('Alice, Bob, Cara, Dan');
        expect(header.querySelectorAll('.ant-avatar')).toHaveLength(2); // a cluster of two, the rest in the badge
        expect(screen.getByTestId('chat-participant-count').textContent).toBe('5');
        expect(screen.getByLabelText('Alice, Bob, Cara, Dan')).toBeTruthy();
        view.unmount();
        t.disconnect();
    });

    it('handles absent doneThroughSequence, imported agentless support messages, and duplicate replies in General customer header', async () => {
        const convNoDone: ChatConversation = {
            id: 'GENERAL-me',
            kind: 'general',
            title: 'Cnlgaming Support',
            participants: [ME, { id: 'support', name: 'Cnlgaming Support' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };
        const t = setupTransport({
            isStaff: false,
            conversation: convNoDone,
            messages: [
                makeMessage('imp', { senderId: 'legacy-bot', senderName: 'Cnlgaming Support', sequence: ULID_1, text: 'Imported' }),
                makeMessage('m1', { senderId: 'agent-1', senderName: 'Alice', sequence: ULID_2, text: 'First' }),
                makeMessage('m2', { senderId: 'agent-1', senderName: 'Alice', sequence: ULID_3, text: 'Second' }),
                makeMessage('m3', { senderId: 'agent-2', senderName: 'Bob', sequence: ULID_4, text: 'Third' }),
                makeMessage('m4', { senderId: 'agent-3', senderName: 'Cara', text: 'No seq yet' }),
            ],
        });

        render(<ChatProvider transport={t} me={ME}><ChatBox /></ChatProvider>);
        await screen.findByText('No seq yet');

        const header = document.querySelector('header')!;
        expect(header.textContent).toContain('Alice, Bob, Cara');
        expect(header.textContent).not.toContain('Cnlgaming Support');
        expect(screen.getByLabelText('Alice, Bob, Cara')).toBeTruthy();
        t.disconnect();
    });

    it.each(['dark', 'classic'] as const)('renders General customer header from followerNames ([], ["B", "A"], 4 names) (%s)', async (appearance) => {
        const makeGeneralCustomer = (followerNames: string[]): ChatConversation => ({
            id: 'GENERAL-me',
            kind: 'general',
            title: 'Cnlgaming Support',
            participants: [ME, { id: 'support', name: 'Cnlgaming Support' }],
            doneThroughSequence: ULID_1,
            followerNames,
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        });

        // followerNames [] with post-Done staff messages loaded -> team avatar + team line
        let t = setupTransport({
            isStaff: false,
            conversation: makeGeneralCustomer([]),
            messages: [
                makeMessage('a1', { senderId: 'agent-1', senderName: 'Alice', sequence: ULID_2, text: 'After Done' }),
            ],
        });
        let view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        await screen.findByText('After Done');
        let header = document.querySelector('header')!;
        expect(header.textContent).toContain('CS');
        expect(header.textContent).toContain('Our support team will reply here');
        expect(header.textContent).not.toContain('Alice');
        view.unmount();
        t.disconnect();

        // ["B", "A"] -> B then A (avatars and names in order)
        t = setupTransport({
            isStaff: false,
            conversation: makeGeneralCustomer(['B', 'A']),
            messages: [],
        });
        view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        expect((await screen.findByLabelText('B, A')).textContent).toBe('B, A');
        header = document.querySelector('header')!;
        expect(Array.from(header.querySelectorAll('.ant-avatar')).map(el => el.textContent)).toEqual(['B', 'A']);
        expect(screen.getByTestId('chat-participant-count').textContent).toBe('3');
        view.unmount();
        t.disconnect();

        // 4 names -> 3 avatars + "+1" chip, full list in aria-label
        t = setupTransport({
            isStaff: false,
            conversation: makeGeneralCustomer(['Alice', 'Bob', 'Cara', 'Dan']),
            messages: [],
        });
        view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        expect((await screen.findByLabelText('Alice, Bob, Cara, Dan')).textContent).toBe('Alice, Bob, Cara, Dan');
        header = document.querySelector('header')!;
        expect(header.querySelectorAll('.ant-avatar')).toHaveLength(2); // a cluster of two, the rest in the badge
        expect(screen.getByTestId('chat-participant-count').textContent).toBe('5');
        view.unmount();
        t.disconnect();
    });

    it.each(['dark', 'classic'] as const)('renders General staff header as one names row, customer first, two-avatar cluster with participant count badge, and caseStaff fallback (%s)', async (appearance) => {
        const makeGeneralStaff = (options: { followerNames?: string[]; following?: boolean; doneThroughSequence?: string } = {}): ChatConversation => ({
            id: 'GENERAL-cust-1',
            kind: 'general',
            title: 'Jane',
            participants: [ME, { id: 'cust-1', name: 'Jane' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
            ...(options.followerNames !== undefined ? { followerNames: options.followerNames } : {}),
            ...(options.following !== undefined ? { following: options.following } : {}),
            ...(options.doneThroughSequence !== undefined ? { doneThroughSequence: options.doneThroughSequence } : {}),
        });

        // followerNames ["A"], following true -> "Jane" then "A", badge 3, no "Following:", no presence dot
        let t = setupTransport({ isStaff: true, presence: false, conversation: makeGeneralStaff({ followerNames: ['A'], following: true }), messages: [] });
        let view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        let namesEl = await screen.findByLabelText('Jane, A');
        let header = document.querySelector('header')!;
        expect(namesEl.textContent).toBe('Jane, A');
        expect(screen.getByTestId('chat-participant-count').textContent).toBe('3');
        expect(header.querySelectorAll('.ant-avatar')).toHaveLength(2);
        expect(header.textContent).not.toContain('Following:');
        expect(screen.queryByTestId('chat-presence-dot')).toBeNull();
        view.unmount();
        t.disconnect();

        // followerNames ["A"], following false -> "Jane" then "A", badge 2
        t = setupTransport({ isStaff: true, presence: false, conversation: makeGeneralStaff({ followerNames: ['A'], following: false }), messages: [] });
        view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        namesEl = await screen.findByLabelText('Jane, A');
        header = document.querySelector('header')!;
        expect(namesEl.textContent).toBe('Jane, A');
        expect(screen.getByTestId('chat-participant-count').textContent).toBe('2');
        expect(header.querySelectorAll('.ant-avatar')).toHaveLength(2);
        expect(header.textContent).not.toContain('Following:');
        view.unmount();
        t.disconnect();

        // followerNames [], following true -> no agent names, badge 2
        t = setupTransport({ isStaff: true, presence: false, conversation: makeGeneralStaff({ followerNames: [], following: true }), messages: [] });
        view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        namesEl = (await screen.findByText('Jane', { selector: 'header span' })).parentElement!;
        header = document.querySelector('header')!;
        expect(namesEl.textContent).toBe('Jane');
        expect(screen.getByTestId('chat-participant-count').textContent).toBe('2');
        expect(header.querySelectorAll('.ant-avatar')).toHaveLength(1);
        expect(header.textContent).not.toContain('Following:');
        view.unmount();
        t.disconnect();

        // followerNames [], following false -> single customer avatar, no badge, no agent names
        t = setupTransport({ isStaff: true, presence: false, conversation: makeGeneralStaff({ followerNames: [], following: false }), messages: [] });
        view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        namesEl = (await screen.findByText('Jane', { selector: 'header span' })).parentElement!;
        header = document.querySelector('header')!;
        expect(namesEl.textContent).toBe('Jane');
        expect(screen.queryByTestId('chat-participant-count')).toBeNull();
        expect(header.querySelectorAll('.ant-avatar')).toHaveLength(1);
        expect(header.textContent).not.toContain('Following:');
        view.unmount();
        t.disconnect();

        // 4 followers + following -> 3 avatars + badge 6, agent names joined with " · "
        t = setupTransport({ isStaff: true, presence: false, conversation: makeGeneralStaff({ followerNames: ['A', 'B', 'C', 'D'], following: true }), messages: [] });
        view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        namesEl = await screen.findByLabelText('Jane, A, B, C, D');
        header = document.querySelector('header')!;
        expect(namesEl.textContent).toBe('Jane, A, B, C, D');
        expect(header.querySelectorAll('.ant-avatar')).toHaveLength(2);
        expect(screen.getByTestId('chat-participant-count').textContent).toBe('6');
        expect(header.textContent).not.toContain('Following:');
        view.unmount();
        t.disconnect();

        // undefined followerNames -> caseStaff minus viewer, viewer counted if in caseStaff
        t = setupTransport({
            isStaff: true,
            presence: false,
            conversation: makeGeneralStaff({ doneThroughSequence: ULID_1 }),
            messages: [
                makeMessage('before', { senderId: 'agent-old', senderName: 'Old', sequence: ULID_1, text: 'Before' }),
                makeMessage('a1', { senderId: 'agent-1', senderName: 'Alice', sequence: ULID_2, text: 'Hi from Alice' }),
                makeMessage('me1', { senderId: ME.id, senderName: ME.name, sequence: ULID_3, text: 'Hi from Me' }),
            ],
        });
        view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox /></ChatProvider>);
        await screen.findByText('Hi from Me');
        namesEl = screen.getByLabelText('Jane, Alice');
        header = document.querySelector('header')!;
        expect(namesEl.textContent).toBe('Jane, Alice');
        expect(screen.getByTestId('chat-participant-count').textContent).toBe('3');
        expect(header.querySelectorAll('.ant-avatar')).toHaveLength(2);
        expect(header.textContent).not.toContain('Following:');
        view.unmount();
        t.disconnect();
    });

    it('uses custom supportTeamName "Acme Help" initials "AH" on Order staff messages and empty General header', async () => {
        const orderConv: ChatConversation = {
            id: 'ORDER-3',
            kind: 'order',
            title: 'CNL-300',
            orderCode: 'CNL-300',
            participants: [ME, { id: 'support', name: 'Support' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };
        let t = setupTransport({
            isStaff: false,
            supportTeamName: 'Acme Help',
            conversation: orderConv,
            messages: [
                makeMessage('m1', { conversationId: 'ORDER-3', senderId: 'agent-1', senderName: 'Alice', senderRole: 'staff', text: 'Order update' }),
            ],
        });
        let view = render(<ChatProvider transport={t} me={ME}><ChatBox orderId="3" orderCode="CNL-300" /></ChatProvider>);
        await screen.findByText('Order update');
        const bubble = document.querySelector('[data-message-id="m1"]')!;
        expect(bubble.textContent).toContain('AH');
        expect(bubble.textContent).toContain('Alice');
        expect(document.querySelector('header')!.textContent).toContain('Acme Help');
        view.unmount();
        t.disconnect();

        const generalConv: ChatConversation = {
            id: 'GENERAL-me',
            kind: 'general',
            title: 'Acme Help',
            participants: [ME, { id: 'support', name: 'Acme Help' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };
        t = setupTransport({ isStaff: false, supportTeamName: 'Acme Help', conversation: generalConv, messages: [] });
        view = render(<ChatProvider transport={t} me={ME}><ChatBox /></ChatProvider>);
        await screen.findByText('Our support team will reply here');
        expect(document.querySelector('header')!.textContent).toContain('AH');
        view.unmount();
        t.disconnect();
    });

    it.each(['dark', 'classic'] as const)('renders presence dot only when capabilities.presence is true (%s)', async (appearance) => {
        const orderConv: ChatConversation = {
            id: 'ORDER-4',
            kind: 'order',
            title: 'CNL-400',
            orderCode: 'CNL-400',
            participants: [ME, { id: 'support', name: 'Cnlgaming Support' }],
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };

        let t = setupTransport({ isStaff: false, presence: false, conversation: orderConv, messages: [] });
        let view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox orderId="4" orderCode="CNL-400" /></ChatProvider>);
        await screen.findByText('CNL-400');
        expect(screen.queryByTestId('chat-presence-dot')).toBeNull();
        view.unmount();
        t.disconnect();

        t = setupTransport({ isStaff: false, presence: true, conversation: orderConv, messages: [] });
        view = render(<ChatProvider transport={t} me={ME} appearance={appearance}><ChatBox orderId="4" orderCode="CNL-400" /></ChatProvider>);
        await screen.findByText('CNL-400');
        expect(screen.getByTestId('chat-presence-dot').getAttribute('aria-label')).toBe('Offline');
        view.unmount();
        t.disconnect();
    });

    it('keeps ULID_6 unused-free by verifying string comparison order in General header', async () => {
        const generalConv: ChatConversation = {
            id: 'GENERAL-me',
            kind: 'general',
            title: 'Cnlgaming Support',
            participants: [ME],
            doneThroughSequence: ULID_5,
            unreadCount: 0,
            updatedAt: '2026-12-18T00:00:00.000Z',
        };
        const t = setupTransport({
            isStaff: false,
            conversation: generalConv,
            messages: [
                makeMessage('m5', { senderId: 'agent-5', senderName: 'Eve', sequence: ULID_5, text: 'At Done' }),
                makeMessage('m6', { senderId: 'agent-6', senderName: 'Fay', sequence: ULID_6, text: 'After Done' }),
            ],
        });
        render(<ChatProvider transport={t} me={ME}><ChatBox /></ChatProvider>);
        await screen.findByText('After Done');
        const header = document.querySelector('header')!;
        expect(header.textContent).toContain('Fay');
        expect(header.textContent).not.toContain('Eve');
        t.disconnect();
    });
});
