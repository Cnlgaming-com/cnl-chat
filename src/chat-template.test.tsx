import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MockChatTransport } from './chat-mock.transport.ts';
import type { ChatProviderProps } from './chat-provider.tsx';

import { ChatBox } from './chat-box.tsx';
import { createMockChatTransport } from './chat-mock.transport.ts';
import { ChatProvider } from './chat-provider.tsx';

const TEMPLATES = [
    { id: '1', shortcut: 'sell', texts: [{ language: 'en', text: 'Contact our Discord: cnl.pathofexile.' }, { language: 'br', text: 'Fale no nosso Discord: cnl.pathofexile.' }] },
    { id: '2', shortcut: 'thanks', texts: [{ language: 'en', text: 'Thank you!' }] },
    { id: '3', shortcut: 'long', texts: [{ language: 'en', text: 'x'.repeat(3999) }] },
];

describe('message templates', () => {
    let transport: MockChatTransport;

    beforeEach(() => {
        window.matchMedia ??= vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
        globalThis.ResizeObserver ??= class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false, isStaff: true });
    });

    afterEach(() => {
        vi.useRealTimers();
        cleanup();
        transport.disconnect();
    });

    async function open(props: Partial<ChatProviderProps> = {}) {
        const send = vi.spyOn(transport, 'sendMessage');

        render(
            <ChatProvider transport={transport} me={{ id: 'me', name: 'Me' }} templates={TEMPLATES} {...props}>
                <ChatBox orderId="48213" orderCode="CNL-48213" />
            </ChatProvider>,
        );

        const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Type a message…' });

        await screen.findByText('Your order is delivered. Here is the receipt.');
        box.focus();

        return { box, send };
    }

    /** Types as a browser does: the caret is after the text, or where told. */
    function type(box: HTMLTextAreaElement, value: string, caret = value.length) {
        fireEvent.change(box, { target: { value, selectionStart: caret, selectionEnd: caret } });
        box.setSelectionRange(caret, caret);
        fireEvent.select(box);
    }

    const shortcuts = () => screen.queryAllByRole('option').map(option => option.querySelector('span')?.textContent);

    it('lists every shortcut on "/", narrows it, and inserts with Enter without sending', async () => {
        const { box, send } = await open();

        type(box, '/');
        expect(shortcuts()).toEqual(['/sell', '/thanks', '/long']);
        type(box, '/se');
        expect(shortcuts()).toEqual(['/sell']);

        fireEvent.keyDown(box, { key: 'Enter' });
        await waitFor(() => expect(box.value).toBe('Contact our Discord: cnl.pathofexile.'));
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(send).not.toHaveBeenCalled();

        fireEvent.keyDown(box, { key: 'Enter' });
        await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    });

    it('replaces only the shortcut with Tab and leaves the caret after the text', async () => {
        const { box } = await open();

        type(box, 'Hi /than bye', 8);
        fireEvent.keyDown(box, { key: 'Tab' });

        await waitFor(() => expect(box.value).toBe('Hi Thank you! bye'));
        expect(box.selectionStart).toBe(13);
    });

    it('keeps text that directly follows the shortcut', async () => {
        const { box } = await open();

        type(box, '/sellfriend, how are you?', 5);
        fireEvent.keyDown(box, { key: 'Tab' });
        await waitFor(() => expect(box.value).toBe('Contact our Discord: cnl.pathofexile.friend, how are you?'));
    });

    it('does not send when Enter is held down', async () => {
        const { box, send } = await open();

        type(box, '/se');
        fireEvent.keyDown(box, { key: 'Enter' });
        await waitFor(() => expect(box.value).toBe('Contact our Discord: cnl.pathofexile.'));
        fireEvent.keyDown(box, { key: 'Enter', repeat: true });
        fireEvent.keyDown(box, { key: 'Enter', repeat: true });
        expect(send).not.toHaveBeenCalled();
        expect(box.value).toBe('Contact our Discord: cnl.pathofexile.');
    });

    it('opens for a shortcut that a Vietnamese keyboard gave an accent', async () => {
        const { box, send } = await open();

        type(box, 'Hi /thánk');
        expect(shortcuts()).toEqual(['/thanks']);
        fireEvent.keyDown(box, { key: 'Enter' });
        await waitFor(() => expect(box.value).toBe('Hi Thank you!'));
        expect(send).not.toHaveBeenCalled();
    });

    it('does not open again for a text that ends in a shortcut', async () => {
        const { box, send } = await open({ templates: [...TEMPLATES, { id: '4', shortcut: 'more', texts: [{ language: 'en', text: 'More: /sell' }] }] });

        type(box, '/more');
        fireEvent.keyDown(box, { key: 'Enter' });
        await waitFor(() => expect(box.value).toBe('More: /sell'));
        fireEvent.select(box);
        expect(screen.queryByRole('listbox')).toBeNull();
        fireEvent.keyDown(box, { key: 'Enter' });
        await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        expect(send.mock.calls[0]!.some(argument => JSON.stringify(argument).includes('More: /sell'))).toBe(true);
    });

    it('takes back a waiting pick when the agent types on', async () => {
        let answer!: (language: string) => void;
        const { box } = await open({ getTemplateLanguage: () => new Promise<string>((resolve) => {
            answer = resolve;
        }) });

        type(box, '/sel');
        await waitFor(() => expect(answer).toBeTypeOf('function'));
        fireEvent.keyDown(box, { key: 'Tab' });
        type(box, '/self');
        type(box, '/sel');
        await act(async () => answer('br'));
        expect(box.value).toBe('/sel');
    });

    it('does not send with an Enter pressed right after a late insert', async () => {
        let answer!: (language: string) => void;
        const { box, send } = await open({ getTemplateLanguage: () => new Promise<string>((resolve) => {
            answer = resolve;
        }) });

        type(box, '/sell');
        await waitFor(() => expect(answer).toBeTypeOf('function'));
        fireEvent.keyDown(box, { key: 'Enter' });
        await act(async () => answer('br'));
        await waitFor(() => expect(box.value).toBe('Fale no nosso Discord: cnl.pathofexile.'));
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

        fireEvent.keyDown(box, { key: 'Enter' });
        expect(send).not.toHaveBeenCalled();
        clock.mockReturnValue(now + 700);
        fireEvent.keyDown(box, { key: 'Enter' });
        clock.mockRestore();
        await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    });

    it('chooses with the arrow keys and with a click', async () => {
        const { box } = await open();

        type(box, '/');
        fireEvent.keyDown(box, { key: 'ArrowDown' });
        expect(screen.getByRole('option', { selected: true }).textContent).toContain('/thanks');
        expect(box.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { selected: true }).id);
        fireEvent.keyDown(box, { key: 'ArrowUp' });
        fireEvent.keyDown(box, { key: 'ArrowUp' });
        expect(screen.getByRole('option', { selected: true }).textContent).toContain('/long');

        const option = within(screen.getByRole('listbox')).getByText('/thanks');

        // The browser would move the focus, and close the list, on mouse down.
        expect(fireEvent.mouseDown(option)).toBe(false);
        fireEvent.click(option);
        await waitFor(() => expect(box.value).toBe('Thank you!'));
    });

    it('closes with Escape until another shortcut starts, and when the box loses the focus', async () => {
        const { box, send } = await open();

        type(box, '/se');
        fireEvent.keyDown(box, { key: 'Escape' });
        expect(screen.queryByRole('listbox')).toBeNull();
        type(box, '/sel');
        expect(screen.queryByRole('listbox')).toBeNull();
        type(box, '/sel /th');
        expect(shortcuts()).toEqual(['/thanks']);
        fireEvent.blur(box);
        expect(screen.queryByRole('listbox')).toBeNull();
        // Back from another window.
        fireEvent.focus(box);
        expect(shortcuts()).toEqual(['/thanks']);
        expect(send).not.toHaveBeenCalled();
    });

    it('sends as usual when no shortcut matches, and leaves an input method\'s Enter alone', async () => {
        const { box, send } = await open();

        type(box, '/sell');
        fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
        expect(box.value).toBe('/sell');
        type(box, '/nothing');
        expect(screen.queryByRole('listbox')).toBeNull();
        fireEvent.keyDown(box, { key: 'Enter' });
        await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    });

    it('inserts in the customer\'s language, waiting for it when it is slow', async () => {
        let answer!: (language: string) => void;
        const getTemplateLanguage = vi.fn(() => new Promise<string>((resolve) => {
            answer = resolve;
        }));
        const { box } = await open({ getTemplateLanguage });

        type(box, '/sell');
        await waitFor(() => expect(getTemplateLanguage).toHaveBeenCalledWith(expect.objectContaining({ id: 'ORDER-48213' })));
        fireEvent.keyDown(box, { key: 'Tab' });
        expect(box.value).toBe('/sell');

        await act(async () => answer('br'));
        await waitFor(() => expect(box.value).toBe('Fale no nosso Discord: cnl.pathofexile.'));

        // No Portuguese text: English, and the list says so.
        type(box, '/thanks');
        await waitFor(() => expect(getTemplateLanguage).toHaveBeenCalledTimes(2));
        await act(async () => answer('br'));
        expect(screen.getByRole('option').textContent).toContain('en');
        fireEvent.keyDown(box, { key: 'Tab' });
        await waitFor(() => expect(box.value).toBe('Thank you!'));
    });

    it('falls back to English when the language can\'t be had', async () => {
        const { box } = await open({ getTemplateLanguage: () => Promise.reject(new Error('down')) });

        type(box, '/sell');
        fireEvent.keyDown(box, { key: 'Tab' });
        await waitFor(() => expect(box.value).toBe('Contact our Discord: cnl.pathofexile.'));
    });

    it('waits no longer than 3 seconds for the language', async () => {
        const { box } = await open({ getTemplateLanguage: () => new Promise(() => undefined) });

        vi.useFakeTimers();
        type(box, '/sell');
        fireEvent.keyDown(box, { key: 'Tab' });
        await act(async () => vi.advanceTimersByTimeAsync(2900));
        expect(box.value).toBe('/sell');
        await act(async () => vi.advanceTimersByTimeAsync(200));
        expect(box.value).toBe('Contact our Discord: cnl.pathofexile.');
    });

    it('keeps the message when the text would make it too long', async () => {
        const error = vi.fn();
        const { box } = await open({ notify: { error, success: vi.fn() } });

        type(box, 'Hello /long');
        fireEvent.keyDown(box, { key: 'Tab' });
        await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('4000')));
        expect(box.value).toBe('Hello /long');
        expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('never opens for a customer', async () => {
        transport.disconnect();
        transport = createMockChatTransport({ latencyMs: 0, typingMs: 0, autoReply: false });
        const { box } = await open();

        type(box, '/');
        expect(screen.queryByRole('listbox')).toBeNull();
    });
});
