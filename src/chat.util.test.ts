import { describe, expect, it } from 'vitest';

import type { ChatMessage } from './chat.type.ts';

import {
    buildTimeline,
    caseStaff,
    CHAT_MAX_ATTACHMENT_BYTES,
    chatMembers,
    filterConversations,
    findFirstUnreadId,
    formatDuration,
    formatFileSize,
    isInlineImage,
    isReadByPeer,
    isSafeAttachmentUrl,
    splitByQuery,
    staffWhoSaw,
    tokenizeText,
    validateAttachment,
} from './chat.util.ts';

function message(id: string, senderId: string, createdAt: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return {
        id,
        conversationId: 'c',
        senderId,
        senderName: senderId,
        kind: 'text',
        text: id,
        reactions: [],
        createdAt,
        delivery: 'sent',
        ...extra,
    };
}

describe('chatMembers', () => {
    it('lists everyone but me once, in the order they first wrote, with their latest name', () => {
        const messages = [
            message('1', 'customer', '2026-12-15T08:00:00Z', { senderName: 'Test Customer' }),
            message('2', 'me', '2026-12-15T08:01:00Z'),
            message('3', 'agent-mai', '2026-12-15T08:02:00Z', { senderName: 'Mai' }),
            message('4', 'customer', '2026-12-15T08:03:00Z', { senderName: 'Test Customer Renamed' }),
            message('5', 'bot', '2026-12-15T08:04:00Z', { kind: 'system', senderName: 'System' }),
        ];

        expect(chatMembers(messages, 'me')).toEqual([
            { id: 'customer', name: 'Test Customer Renamed' },
            { id: 'agent-mai', name: 'Mai' },
        ]);
    });

    it('is empty when only I have written', () => {
        expect(chatMembers([message('1', 'me', '2026-12-15T08:00:00Z')], 'me')).toEqual([]);
    });
});

describe('caseStaff', () => {
    const ULID_1 = '01J00000000000000000000001';
    const ULID_2 = '01J00000000000000000000002';
    const ULID_3 = '01J00000000000000000000003';
    const ULID_4 = '01J00000000000000000000004';
    const ULID_5 = '01J00000000000000000000005';

    it('includes only staff messages strictly after doneThroughSequence, deduplicated in order of first reply after Done', () => {
        const messages = [
            message('1', 'agent-a', '2026-12-15T08:00:00Z', { senderName: 'Alice', senderRole: 'staff', sequence: ULID_1 }),
            message('2', 'agent-b', '2026-12-15T08:01:00Z', { senderName: 'Bob', senderRole: 'staff', sequence: ULID_2 }),
            message('3', 'cust-1', '2026-12-15T08:02:00Z', { senderName: 'Customer', senderRole: 'customer', sequence: ULID_3 }),
            message('4', 'agent-c', '2026-12-15T08:03:00Z', { senderName: 'Cara', senderRole: 'staff', sequence: ULID_4, senderAvatarUrl: 'https://img/c.png' }),
            message('5', 'agent-a', '2026-12-15T08:04:00Z', { senderName: 'Alice', senderRole: 'staff', sequence: ULID_5 }),
            message('6', 'agent-c', '2026-12-15T08:05:00Z', { senderName: 'Cara', senderRole: 'staff', sequence: '01J00000000000000000000006' }),
        ];

        // Done covers ULID_2: Alice (ULID_1) and Bob (ULID_2) before/at Done are excluded;
        // Cara replied first after Done, then Alice, then Cara again (deduped).
        expect(caseStaff(messages, ULID_2, 'Cnlgaming Support')).toEqual([
            { id: 'agent-c', name: 'Cara', avatarUrl: 'https://img/c.png' },
            { id: 'agent-a', name: 'Alice' },
        ]);
    });

    it('skips imported agentless support messages named with the default team name under a custom team name', () => {
        const messages = [
            message('1', 'agent-import', '2026-12-15T08:00:00Z', { senderName: 'Cnlgaming Support', senderRole: 'staff', sequence: ULID_1 }),
            message('2', 'agent-b', '2026-12-15T08:01:00Z', { senderName: 'Bob', senderRole: 'staff', sequence: ULID_2 }),
        ];

        expect(caseStaff(messages, undefined, 'Acme Help').map(staff => staff.name)).toEqual(['Bob']);
    });

    it('returns all loaded staff when doneThroughSequence is absent', () => {
        const messages = [
            message('1', 'agent-a', '2026-12-15T08:00:00Z', { senderName: 'Alice', senderRole: 'staff', sequence: ULID_1 }),
            message('2', 'agent-b', '2026-12-15T08:01:00Z', { senderName: 'Bob', senderRole: 'staff', sequence: ULID_2 }),
        ];

        expect(caseStaff(messages, undefined, 'Cnlgaming Support')).toEqual([
            { id: 'agent-a', name: 'Alice' },
            { id: 'agent-b', name: 'Bob' },
        ]);
    });

    it('counts a staff message with no sequence yet as after Done', () => {
        const messages = [
            message('1', 'agent-a', '2026-12-15T08:00:00Z', { senderName: 'Alice', senderRole: 'staff', sequence: ULID_1 }),
            message('2', 'agent-b', '2026-12-15T08:01:00Z', { senderName: 'Bob', senderRole: 'staff' }),
        ];

        expect(caseStaff(messages, ULID_5, 'Cnlgaming Support')).toEqual([
            { id: 'agent-b', name: 'Bob' },
        ]);
    });

    it('skips empty names, imported agentless support messages, customer and system messages', () => {
        const messages = [
            message('1', 'legacy-1', '2026-12-15T08:00:00Z', { senderName: 'Cnlgaming Support', senderRole: 'staff', sequence: ULID_3 }),
            message('2', 'legacy-2', '2026-12-15T08:01:00Z', { senderName: '   ', senderRole: 'staff', sequence: ULID_4 }),
            message('3', 'sys-1', '2026-12-15T08:02:00Z', { senderName: 'System', senderRole: 'system', kind: 'system', sequence: ULID_5 }),
            message('4', 'cust-1', '2026-12-15T08:03:00Z', { senderName: 'Customer', senderRole: 'customer', sequence: '01J00000000000000000000006' }),
        ];

        expect(caseStaff(messages, ULID_1, 'Cnlgaming Support')).toEqual([]);
    });
});

describe('buildTimeline', () => {
    it('adds a day separator per calendar day', () => {
        const items = buildTimeline([
            message('a', 'me', '2026-11-01T10:00:00'),
            message('b', 'me', '2026-11-02T10:00:00'),
        ]);

        expect(items.map(item => item.type)).toEqual(['day', 'message', 'day', 'message']);
    });

    it('groups close messages from one sender and splits on sender or a long gap', () => {
        const items = buildTimeline([
            message('a', 'me', '2026-11-01T10:00:00'),
            message('b', 'me', '2026-11-01T10:01:00'),
            message('c', 'them', '2026-11-01T10:02:00'),
            message('d', 'them', '2026-11-01T10:20:00'),
        ]).filter(item => item.type === 'message');

        expect(items.map(item => item.type === 'message' && [item.isGroupStart, item.isGroupEnd])).toEqual([
            [true, false],
            [false, true],
            [true, true],
            [true, true],
        ]);
    });

    it('puts the unread divider before the anchor and starts a new group there', () => {
        const items = buildTimeline([
            message('a', 'them', '2026-11-01T10:00:00'),
            message('b', 'them', '2026-11-01T10:01:00'),
        ], 'b');
        const firstBubble = items[1];
        const anchorBubble = items[3];

        expect(items.map(item => item.type)).toEqual(['day', 'message', 'unread', 'message']);
        expect(firstBubble?.type === 'message' && firstBubble.isGroupEnd).toBe(true);
        expect(anchorBubble?.type === 'message' && anchorBubble.isGroupStart).toBe(true);
    });

    it('keeps a stable key when the server id replaces the optimistic one', () => {
        const [, optimistic] = buildTimeline([message('local-1', 'me', '2026-11-01T10:00:00', { clientId: 'local-1' })]);
        const [, saved] = buildTimeline([message('server-1', 'me', '2026-11-01T10:00:00', { clientId: 'local-1' })]);

        expect(optimistic?.key).toBe(saved?.key);
    });
});

describe('findFirstUnreadId', () => {
    const messages = [
        message('old', 'them', '2026-11-01T10:00:00Z'),
        message('mine', 'me', '2026-11-01T11:00:00Z'),
        message('system', 'them', '2026-11-01T11:30:00Z', { kind: 'system' }),
        message('new', 'them', '2026-11-01T12:00:00Z'),
    ];

    it('skips my own and system messages', () => {
        expect(findFirstUnreadId(messages, 'me', '2026-11-01T10:30:00Z')).toBe('new');
    });

    it('skips a teammate\'s message too', () => {
        const withTeammate = [message('teammate', 'agent-9', '2026-11-01T10:45:00Z', { fromMySide: true }), ...messages];

        expect(findFirstUnreadId(withTeammate, 'me', '2026-11-01T10:30:00Z')).toBe('new');
    });

    it('returns nothing once everything is read', () => {
        expect(findFirstUnreadId(messages, 'me', '2026-11-01T13:00:00Z')).toBeUndefined();
    });

    it('treats a never-read conversation as all unread', () => {
        expect(findFirstUnreadId(messages, 'me')).toBe('old');
    });
});

describe('findFirstUnreadId with a backend read sequence', () => {
    const messages = [
        message('a', 'them', '2026-11-01T10:00:00Z', { sequence: '01A' }),
        message('b', 'them', '2026-11-01T09:00:00Z', { sequence: '01B' }),
    ];

    it('orders by sequence, not by clock', () => {
        expect(findFirstUnreadId(messages, 'me', '2026-11-01T11:00:00Z', '01A')).toBe('b');
    });

    it('treats an unset read mark as nothing read', () => {
        expect(findFirstUnreadId(messages, 'me', undefined, undefined)).toBe('a');
    });
});

describe('isReadByPeer', () => {
    const sent = message('a', 'me', '2026-11-01T10:00:00Z');

    it('is true only once the peer read at or after the message', () => {
        expect(isReadByPeer(sent, '2026-11-01T10:00:00Z')).toBe(true);
        expect(isReadByPeer(sent, '2026-11-01T09:59:00Z')).toBe(false);
        expect(isReadByPeer(sent)).toBe(false);
    });

    it('trusts the backend read sequence over time', () => {
        const saved = { ...sent, sequence: '01B' };

        expect(isReadByPeer(saved, undefined, '01A')).toBe(false);
        expect(isReadByPeer(saved, undefined, '01B')).toBe(true);
        expect(isReadByPeer(saved, '2026-11-01T12:00:00Z', '01A')).toBe(false);
        expect(isReadByPeer(saved, undefined, '')).toBe(false);
    });
});

describe('tokenizeText', () => {
    it('finds links and leaves trailing punctuation out of them', () => {
        expect(tokenizeText('See https://a.com/x, thanks')).toEqual([
            { type: 'text', value: 'See ' },
            { type: 'link', value: 'https://a.com/x', href: 'https://a.com/x' },
            { type: 'text', value: ', thanks' },
        ]);
    });

    it('adds https to www links', () => {
        expect(tokenizeText('www.a.com')).toEqual([{ type: 'link', value: 'www.a.com', href: 'https://www.a.com' }]);
    });

    it('never turns script or data schemes into links', () => {
        expect(tokenizeText('javascript:alert(1) data:text/html,x')).toEqual([
            { type: 'text', value: 'javascript:alert(1) data:text/html,x' },
        ]);
    });
});

describe('splitByQuery', () => {
    it('puts case-insensitive matches at odd indexes', () => {
        expect(splitByQuery('Order ORDER', 'order')).toEqual(['', 'Order', ' ', 'ORDER', '']);
    });

    it('treats regex characters literally', () => {
        expect(splitByQuery('a.b axb', 'a.b')).toEqual(['', 'a.b', ' axb']);
    });

    it('returns the text unchanged for a blank query', () => {
        expect(splitByQuery('abc', '  ')).toEqual(['abc']);
    });
});

describe('isSafeAttachmentUrl', () => {
    it.each(['https://cdn.test/a.png', 'http://cdn.test/a.png', 'blob:http://x/1', '/files/a.png'])('allows %s', (url) => {
        expect(isSafeAttachmentUrl(url)).toBe(true);
    });

    it.each(['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', '//evil.test/a.png', 'vbscript:x'])('refuses %s', (url) => {
        expect(isSafeAttachmentUrl(url)).toBe(false);
    });
});

describe('validateAttachment', () => {
    it('accepts a normal file', () => {
        expect(validateAttachment({ name: 'receipt.pdf', size: 1024, type: 'application/pdf' })).toBeUndefined();
    });

    it('refuses empty, oversized and executable files', () => {
        expect(validateAttachment({ name: 'a.pdf', size: 0, type: 'application/pdf' })).toBe('attachmentEmpty');
        expect(validateAttachment({ name: 'a.pdf', size: CHAT_MAX_ATTACHMENT_BYTES + 1, type: 'application/pdf' })).toBe('attachmentTooLarge');
        expect(validateAttachment({ name: 'a.EXE', size: 10, type: 'application/pdf' })).toBe('attachmentBlocked');
    });

    it('accepts a file at exactly the size limit', () => {
        expect(validateAttachment({ name: 'a.pdf', size: CHAT_MAX_ATTACHMENT_BYTES, type: 'application/pdf' })).toBeUndefined();
    });
});

describe('validateAttachment with backend limits', () => {
    const imagesOnly = { files: false, images: true, imageMimeTypes: ['image/png', 'image/jpeg'], maxAttachmentBytes: 5 };

    it('refuses non-images when only images are supported', () => {
        expect(validateAttachment({ name: 'a.pdf', size: 1, type: 'application/pdf' }, imagesOnly)).toBe('attachmentUnsupported');
    });

    it('refuses an image type outside the policy', () => {
        expect(validateAttachment({ name: 'a.gif', size: 1, type: 'image/gif' }, imagesOnly)).toBe('attachmentUnsupported');
    });

    it('applies the backend size limit', () => {
        expect(validateAttachment({ name: 'a.png', size: 6, type: 'image/png' }, imagesOnly)).toBe('attachmentTooLarge');
        expect(validateAttachment({ name: 'a.png', size: 5, type: 'image/png' }, imagesOnly)).toBeUndefined();
    });

    it('refuses images entirely when uploads are off', () => {
        expect(validateAttachment({ name: 'a.png', size: 1, type: 'image/png' }, { ...imagesOnly, images: false })).toBe('attachmentUnsupported');
    });
});

describe('isInlineImage', () => {
    it('shows raster images inline but sends SVG as a file', () => {
        expect(isInlineImage('image/png')).toBe(true);
        expect(isInlineImage('image/svg+xml')).toBe(false);
        expect(isInlineImage('application/pdf')).toBe(false);
    });
});

describe('formatters', () => {
    it('formats file sizes', () => {
        expect(formatFileSize(512)).toBe('512 B');
        expect(formatFileSize(2048)).toBe('2.0 KB');
        expect(formatFileSize(3 * 1024 * 1024)).toBe('3.0 MB');
    });

    it('formats durations', () => {
        expect(formatDuration(5)).toBe('0:05');
        expect(formatDuration(125.9)).toBe('2:05');
        expect(formatDuration(-1)).toBe('0:00');
    });
});

describe('filterConversations', () => {
    const base = { participants: [], unreadCount: 0, updatedAt: '2026-11-01T10:00:00Z' };
    const order = { ...base, id: 'ORDER-1', kind: 'order' as const, title: 'CNL-1', orderCode: 'CNL-1' };
    const general = { ...base, id: 'GENERAL-1', kind: 'general' as const, title: 'Support' };

    it('filters by kind and by text', () => {
        expect(filterConversations([order, general], 'order', '')).toEqual([order]);
        expect(filterConversations([order, general], 'all', 'supp')).toEqual([general]);
        expect(filterConversations([order, general], 'general', 'cnl')).toEqual([]);
    });
});

describe('staffWhoSaw', () => {
    const readers = [{ id: 'me', name: 'Me', lastReadSequence: 's9' }, { id: 'a', name: 'Minh', lastReadSequence: 's5' }, { id: 'b', name: 'Lan', lastReadSequence: 's2' }];
    const at = (sequence: string | undefined, extra: Partial<ChatMessage> = {}) => message('m', 'cust', '2026-12-01T00:00:00.000Z', { sequence, senderRole: 'customer', ...extra } as Partial<ChatMessage>);

    it('names the others whose mark has reached the message, without me', () => {
        expect(staffWhoSaw(at('s2'), readers, 'me')).toBe('Minh, Lan');
        expect(staffWhoSaw(at('s3'), readers, 'me')).toBe('Minh');
        expect(staffWhoSaw(at('s6'), readers, 'me')).toBe('');
    });

    it('leaves out the agent who wrote it, but not one who shares an id with the customer', () => {
        expect(staffWhoSaw(at('s1', { senderId: 'a', senderRole: 'staff' }), readers, 'me')).toBe('Lan');
        expect(staffWhoSaw(at('s1', { senderId: 'a' }), readers, 'me')).toBe('Minh, Lan');
    });

    it('says nothing without readers, or for a message the backend does not have yet', () => {
        expect(staffWhoSaw(at('s1'), undefined, 'me')).toBe('');
        expect(staffWhoSaw(at(undefined), readers, 'me')).toBe('');
        expect(staffWhoSaw(at('s1', { delivery: 'failed' }), readers, 'me')).toBe('');
    });
});
