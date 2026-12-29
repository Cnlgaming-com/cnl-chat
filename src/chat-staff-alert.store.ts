import type { ChatV2Alert, ChatV2Channel, ChatV2Conversation, ChatV2Signal, ChatV2UnreadChat, ChatV2WaitingChat } from './chat-v2.operations.ts';
import type { ChatConversationKind, StaffAlertArrival, StaffAlertSnapshot, StaffUnreadChat, StaffWaitingChat } from './chat.type.ts';

import { isAfter } from './chat.util.ts';

/**
 * Who waits for an answer and what this agent has not read, over every chat, loaded in the inbox or
 * not. No requests or timers here: signals, rows and snapshots are applied as they arrive, in any
 * order, and the higher version wins.
 */

/** A chat a snapshot cleared without telling its version: a signal this soon after may be a late old one. */
export const STAFF_ALERT_DOUBT_MS = 10_000;

/** Every page of `chatV2StaffAlerts` put together. */
export interface CompleteStaffAlerts {
    waiting: ChatV2WaitingChat[];
    unread: ChatV2UnreadChat[];
    changed: ChatV2Conversation[];
    clockOffsetMs?: number | undefined;
}

interface AlertChat {
    kind: ChatConversationKind | null;
    orderId?: string;
    orderCode?: string;
    customerName?: string;
    /** Orders `wait`. */
    revision: number;
    wait: { since: number; isNewSession: boolean } | null;
    /** `mark` when `wait` last took a newer version outside a snapshot. */
    waitMark: number;
    waitClearedAt?: number;
    /** Orders `unread`. */
    unreadVersion: number;
    unread: number;
    unreadMark: number;
    unreadClearedAt?: number;
    /** `unreadVersion` when a reply or Done last cleared it. */
    answeredVersion?: number;
    /** The newest messages announced, or known when the store started. Kept after the chat is read. */
    announced?: string | undefined;
    announcedAudible?: string | undefined;
    /** This agent's read mark, where a row or their own `READ_STATE` told it. */
    readThrough?: string | undefined;
}

type ChatLabel = Pick<StaffWaitingChat, 'conversationId' | 'kind' | 'orderId' | 'orderCode' | 'customerName'>;
type ChatFacts = { channel?: ChatV2Channel | null; orderId?: string | null; orderCode?: string | null; customerName?: string | null };

const NO_WAITING: ReadonlyMap<string, StaffWaitingChat> = new Map();
const NO_UNREAD_CHATS: ReadonlyMap<string, StaffUnreadChat> = new Map();
const NO_UNREAD: StaffAlertSnapshot['unread'] = { order: 0, general: 0, total: 0 };

export function toKind(channel: ChatV2Channel): ChatConversationKind {
    return channel === 'ORDER' ? 'order' : 'general';
}

function latest(a: string | undefined, b: string | null | undefined): string | undefined {
    return isAfter(b, a) ? b ?? undefined : a;
}

function isSameLabel(a: ChatLabel, b: ChatLabel): boolean {
    return a.kind === b.kind && a.orderId === b.orderId && a.orderCode === b.orderCode && a.customerName === b.customerName;
}

function isSameWait(a: StaffWaitingChat, b: StaffWaitingChat): boolean {
    return isSameLabel(a, b) && a.waitingSince === b.waitingSince && a.isNewSession === b.isNewSession && a.revision === b.revision;
}

/** The entries in this order, or the previous map when nothing in it changed. */
function toMap<T extends { conversationId: string }>(entries: T[], previous: ReadonlyMap<string, T>): ReadonlyMap<string, T> {
    const keys = [...previous.keys()];

    return entries.length === previous.size && entries.every((entry, index) => previous.get(entry.conversationId) === entry && keys[index] === entry.conversationId)
        ? previous
        : new Map(entries.map(entry => [entry.conversationId, entry]));
}

/** One listener's error must not stop the others, nor the update that called it. */
function callAll<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
    [...listeners].forEach((listener) => {
        try {
            listener(value);
        }
        catch (error) {
            queueMicrotask(() => {
                throw error;
            });
        }
    });
}

export interface StaffAlertStateHooks {
    /** The unread number of these chats changed: their rows show it too. */
    onUnread: (conversationIds: string[]) => void;
    /** Something was applied that only the server can confirm. Ask again `STAFF_ALERT_DOUBT_MS` from now. */
    onDoubt: () => void;
}

export class StaffAlertState {
    private readonly hooks: StaffAlertStateHooks;
    private readonly chats = new Map<string, AlertChat>();
    private readonly listeners = new Set<(value: void) => void>();
    private readonly arrivalListeners = new Set<(arrivals: readonly StaffAlertArrival[]) => void>();
    /** Goes up with every newer version applied outside a snapshot. */
    private mark = 0;
    /** The first complete snapshot was applied, so what comes after it is new. */
    private hasBaseline = false;
    private changedUnread = new Set<string>();
    private isDoubtful = false;
    private snapshot: StaffAlertSnapshot = { status: 'loading', waiting: NO_WAITING, unread: NO_UNREAD, unreadChats: NO_UNREAD_CHATS, clockOffsetMs: 0 };

    constructor(hooks: StaffAlertStateHooks) {
        this.hooks = hooks;
    }

    getSnapshot(): StaffAlertSnapshot {
        return this.snapshot;
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);

        return () => {
            this.listeners.delete(listener);
        };
    }

    onArrival(listener: (arrivals: readonly StaffAlertArrival[]) => void): () => void {
        this.arrivalListeners.add(listener);

        return () => {
            this.arrivalListeners.delete(listener);
        };
    }

    /** Forgets every chat: another user, a new session, signed out, or a backend without the capability. */
    reset(status: StaffAlertSnapshot['status']): void {
        this.chats.clear();
        this.hasBaseline = false;
        this.changedUnread.clear();
        this.isDoubtful = false;
        this.publish(status);
    }

    unreadOf(conversationId: string): number {
        return this.chats.get(conversationId)?.unread ?? 0;
    }

    /** Take before asking for a snapshot, and give back with its answer. */
    getMark(): number {
        return this.mark;
    }

    /** Conversations read on their own or in a list page. */
    applyRows(rows: ChatV2Conversation[]): void {
        rows.forEach(row => this.takeRow(row, true));
        this.settle();
    }

    applyInbox(signal: ChatV2Signal): void {
        if (!signal.conversationId || signal.revision == null) {
            return;
        }
        this.takeWait(this.chatOf(signal.conversationId, signal), signal.revision, signal.alert, true);
        this.settle();
    }

    /**
     * `NEW_NOTICE`, or the notice's `READ_STATE`. `false` when it doesn't carry its values (an old
     * worker), so only a snapshot can tell.
     */
    applyNotice(signal: ChatV2Signal): boolean {
        const { conversationId, unreadCount, unreadVersion } = signal;
        const arrival = signal.kind === 'NEW_NOTICE' ? signal.arrival : undefined;

        if (!conversationId || unreadCount == null || unreadVersion == null || (signal.kind === 'NEW_NOTICE' && !arrival)) {
            return false;
        }

        const chat = this.chatOf(conversationId, signal);

        // Read by this agent. A reply or Done that cleared the notice says no sequence.
        if (signal.kind === 'READ_STATE') {
            chat.readThrough = latest(chat.readThrough, signal.sequence);
            if (!signal.sequence && unreadCount === 0) {
                chat.answeredVersion = Math.max(chat.answeredVersion ?? 0, unreadVersion);
            }
        }
        this.takeUnread(conversationId, chat, unreadCount, unreadVersion, true);
        // The badge counts per kind, which only a snapshot can tell now.
        this.isDoubtful ||= !chat.kind && chat.unread > 0;

        // News also when it was read or cleared first: an open chat reads by itself, with the agent away.
        const news = arrival ? this.takeArrival(chat, arrival.sequence, arrival.audibleSequence) : undefined;

        this.settle();
        if (news) {
            this.announce([{ conversationId, chat, preview: arrival?.preview, isRead: !!chat.readThrough && !isAfter(arrival?.sequence, chat.readThrough), ...news }]);
        }

        return true;
    }

    /**
     * Every waiting and unread chat on the server. A known chat that is missing was handled, unless a
     * newer version of it came after the request started (`startedMark`).
     */
    applySnapshot({ waiting, unread, changed, clockOffsetMs }: CompleteStaffAlerts, startedMark: number, now = Date.now()): void {
        const isFirst = !this.hasBaseline;
        const waitTold = new Set<string>();
        const unreadTold = new Set<string>();
        const previews = new Map<string, { sequence: string; preview: string }>();
        const news: Array<{ conversationId: string; chat: AlertChat; preview?: string | undefined; toast: boolean; chime: boolean }> = [];

        // First, since these carry the exact version of a chat that a reply or Done cleared.
        changed.forEach((row) => {
            this.takeRow(row, false);
            if (row.revision != null) {
                waitTold.add(row.id);
            }
            if (row.agentUnreadVersion != null) {
                unreadTold.add(row.id);
            }
            if (row.lastMessage?.kind === 'CUSTOMER' && row.lastMessage.preview) {
                previews.set(row.id, { sequence: row.lastMessage.sequence, preview: row.lastMessage.preview });
            }
        });
        waiting.forEach((entry) => {
            waitTold.add(entry.conversationId);
            this.takeWait(this.chatOf(entry.conversationId, entry), entry.revision, entry, false);
        });
        unread.forEach((entry) => {
            const { conversationId } = entry;
            const chat = this.chatOf(conversationId, entry);

            unreadTold.add(conversationId);
            this.takeUnread(conversationId, chat, entry.count, entry.version, false);

            // Asked before a reply or Done: handled by now, so its late notice is no news either.
            const isAnswered = entry.version < (chat.answeredVersion ?? 0);

            // Read by this agent meanwhile, with its notice still to come: that one announces it (see `applyNotice`).
            if (!isFirst && !isAnswered && !isAfter(entry.lastSequence, chat.readThrough)) {
                return;
            }

            const found = this.takeArrival(chat, entry.lastSequence, entry.audibleSequence, chat.readThrough);
            const preview = previews.get(conversationId);

            if (found && !isAnswered) {
                news.push({ conversationId, chat, preview: preview?.sequence === entry.lastSequence ? preview.preview : undefined, ...found });
            }
        });
        this.chats.forEach((chat, conversationId) => {
            if (chat.wait && !waitTold.has(conversationId) && chat.waitMark <= startedMark) {
                chat.wait = null;
                chat.waitClearedAt = now;
            }
            if (chat.unread > 0 && !unreadTold.has(conversationId) && chat.unreadMark <= startedMark) {
                chat.unread = 0;
                chat.unreadClearedAt = now;
                this.changedUnread.add(conversationId);
            }
        });
        this.hasBaseline = true;
        this.settle('ready', clockOffsetMs);
        if (!isFirst) {
            this.announce(news);
        }
    }

    private chatOf(conversationId: string, facts: ChatFacts): AlertChat {
        let chat = this.chats.get(conversationId);

        if (!chat) {
            chat = { kind: null, revision: -1, wait: null, waitMark: 0, unreadVersion: -1, unread: 0, unreadMark: 0 };
            this.chats.set(conversationId, chat);
        }
        if (facts.channel) {
            chat.kind = toKind(facts.channel);
        }
        if (facts.orderId) {
            chat.orderId = facts.orderId;
        }
        if (facts.orderCode) {
            chat.orderCode = facts.orderCode;
        }
        if (facts.customerName?.trim()) {
            chat.customerName = facts.customerName.trim();
        }

        return chat;
    }

    private takeRow(row: ChatV2Conversation, isLive: boolean): void {
        const chat = this.chatOf(row.id, row);

        if (isAfter(row.lastReadSequence, chat.readThrough)) {
            chat.readThrough = row.lastReadSequence;
        }
        if (row.revision != null) {
            this.takeWait(chat, row.revision, row.alert, isLive);
        }
        if (row.agentUnreadVersion != null) {
            this.takeUnread(row.id, chat, row.agentUnreadCount ?? 0, row.agentUnreadVersion, isLive);
        }
    }

    /**
     * `isLive`: from a signal or a row. Those only count when newer. A snapshot also counts on the same
     * version, since an earlier snapshot may have cleared the chat without telling one.
     */
    private takeWait(chat: AlertChat, revision: number, alert: ChatV2Alert | null | undefined, isLive: boolean): void {
        if (revision < chat.revision || (isLive && revision === chat.revision)) {
            return;
        }
        chat.revision = revision;
        chat.wait = alert ? { since: Date.parse(alert.waitingSince), isNewSession: alert.isNewSession } : null;
        if (isLive) {
            this.mark += 1;
            chat.waitMark = this.mark;
            this.isDoubtful ||= !!chat.wait && this.isJustCleared(chat.waitClearedAt);
        }
    }

    private takeUnread(conversationId: string, chat: AlertChat, count: number, version: number, isLive: boolean): void {
        if (version < chat.unreadVersion || (isLive && version === chat.unreadVersion)) {
            return;
        }
        if (chat.unread !== count) {
            this.changedUnread.add(conversationId);
        }
        chat.unreadVersion = version;
        chat.unread = count;
        if (isLive) {
            this.mark += 1;
            chat.unreadMark = this.mark;
            this.isDoubtful ||= count > 0 && this.isJustCleared(chat.unreadClearedAt);
        }
    }

    private isJustCleared(clearedAt: number | undefined): boolean {
        return clearedAt !== undefined && Date.now() - clearedAt < STAFF_ALERT_DOUBT_MS;
    }

    /** What of an arrival is new, by the newest message and the newest audible one. Remembers both. */
    private takeArrival(chat: AlertChat, sequence: string, audibleSequence: string | null | undefined, readThrough?: string): { toast: boolean; chime: boolean } | undefined {
        const toast = isAfter(sequence, chat.announced) && isAfter(sequence, readThrough);
        const chime = isAfter(audibleSequence, chat.announcedAudible) && isAfter(audibleSequence, readThrough);

        chat.announced = latest(chat.announced, sequence);
        chat.announcedAudible = latest(chat.announcedAudible, audibleSequence);

        return toast || chime ? { toast, chime } : undefined;
    }

    private announce(news: Array<{ conversationId: string; chat: AlertChat; preview?: string | null | undefined; isRead?: boolean; toast: boolean; chime: boolean }>): void {
        if (news.length === 0) {
            return;
        }
        // One per chat: only the app knows which chats the agent is active in, and leaves those out first.
        callAll(this.arrivalListeners, news.map(({ conversationId, chat, preview, isRead, toast, chime }) => ({
            kind: chat.kind,
            conversationId,
            ...(chat.customerName ? { customerName: chat.customerName } : {}),
            ...(preview ? { preview } : {}),
            unreadCount: chat.unread,
            ...(isRead ? { isRead: true as const } : {}),
            toast,
            chime,
        })));
    }

    /** After everything of one answer or signal is applied. */
    private settle(status = this.snapshot.status, clockOffsetMs = this.snapshot.clockOffsetMs): void {
        const changed = [...this.changedUnread];
        const isDoubtful = this.isDoubtful;

        this.changedUnread.clear();
        this.isDoubtful = false;
        this.publish(status, clockOffsetMs);
        if (changed.length > 0) {
            this.hooks.onUnread(changed);
        }
        if (isDoubtful) {
            this.hooks.onDoubt();
        }
    }

    private publish(status: StaffAlertSnapshot['status'], clockOffsetMs = this.snapshot.clockOffsetMs): void {
        const previous = this.snapshot;
        const waiting = this.collectWaiting(previous.waiting);
        const unreadChats = this.collectUnread(previous.unreadChats);
        const counts = { order: 0, general: 0, total: 0 };

        this.chats.forEach(({ kind, unread }) => {
            counts.total += unread;
            if (kind) {
                counts[kind] += unread;
            }
        });

        const isSameUnread = counts.order === previous.unread.order && counts.general === previous.unread.general && counts.total === previous.unread.total;

        if (status === previous.status && waiting === previous.waiting && unreadChats === previous.unreadChats && isSameUnread && clockOffsetMs === previous.clockOffsetMs) {
            return;
        }
        this.snapshot = { status, waiting, unread: isSameUnread ? previous.unread : counts, unreadChats, clockOffsetMs };
        callAll(this.listeners, undefined);
    }

    /** Longest wait first. The previous map when nothing in it changed. */
    private collectWaiting(previous: ReadonlyMap<string, StaffWaitingChat>): ReadonlyMap<string, StaffWaitingChat> {
        const waiting: StaffWaitingChat[] = [];

        this.chats.forEach((chat, conversationId) => {
            if (!chat.wait) {
                return;
            }

            const entry: StaffWaitingChat = {
                ...this.labelOf(conversationId, chat),
                waitingSince: chat.wait.since,
                isNewSession: chat.wait.isNewSession,
                revision: chat.revision,
            };
            const known = previous.get(conversationId);

            waiting.push(known && isSameWait(known, entry) ? known : entry);
        });
        waiting.sort((a, b) => a.waitingSince - b.waitingSince || (a.conversationId < b.conversationId ? -1 : 1));

        return toMap(waiting, previous);
    }

    /** Newest message first. The previous map when nothing in it changed. */
    private collectUnread(previous: ReadonlyMap<string, StaffUnreadChat>): ReadonlyMap<string, StaffUnreadChat> {
        const chats = [...this.chats].filter(([, chat]) => chat.unread > 0);

        chats.sort(([idA, a], [idB, b]) => (isAfter(a.announced, b.announced) ? -1 : isAfter(b.announced, a.announced) ? 1 : idA < idB ? -1 : 1));

        return toMap(chats.map(([conversationId, chat]) => {
            const entry: StaffUnreadChat = { ...this.labelOf(conversationId, chat), count: chat.unread };
            const known = previous.get(conversationId);

            return known && known.count === entry.count && isSameLabel(known, entry) ? known : entry;
        }), previous);
    }

    private labelOf(conversationId: string, chat: AlertChat): ChatLabel {
        return {
            conversationId,
            kind: chat.kind ?? 'general',
            ...(chat.orderId ? { orderId: chat.orderId } : {}),
            ...(chat.orderCode ? { orderCode: chat.orderCode } : {}),
            ...(chat.customerName ? { customerName: chat.customerName } : {}),
        };
    }
}
