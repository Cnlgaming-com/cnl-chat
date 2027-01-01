import type { ChatV2Conversation, ChatV2Signal, ChatV2StaffReader } from './chat-v2.operations.ts';

import { isAfter } from './chat.util.ts';

/**
 * Merge rules for a staff inbox row, on a backend with `capabilities.staffAlerts`. A row is made of
 * groups that change on their own, each ordered by its own version, so it doesn't matter in which
 * order signals, list pages, single reads and snapshots arrive:
 *
 * - the conversation (last message, done, alert, followers): `revision`
 * - whether this agent follows it: `followVersion`
 * - the read marks: the higher sequence
 * - this agent's unread number: `agentUnreadVersion`, kept in `StaffAlertState` for loaded and
 *   unloaded chats alike, so rows and badge can't disagree
 */

function revisionOf(row: Pick<ChatV2Conversation, 'revision'>): number {
    return row.revision ?? -1;
}

function followOf(row: ChatV2Conversation): Pick<ChatV2Conversation, 'following' | 'followVersion'> {
    return {
        ...(row.following === undefined ? {} : { following: row.following }),
        ...(row.followVersion === undefined ? {} : { followVersion: row.followVersion }),
    };
}

/** `next` is a full copy the backend answered. On equal versions it wins: it has fields a signal leaves out. */
export function mergeStaffRow(known: ChatV2Conversation | null | undefined, next: ChatV2Conversation): ChatV2Conversation {
    if (!known) {
        return next;
    }

    const base = revisionOf(next) >= revisionOf(known) ? next : known;
    const follow = (next.followVersion ?? -1) >= (known.followVersion ?? -1) ? next : known;
    const peerRead = isAfter(known.peerLastReadSequence, next.peerLastReadSequence) ? known.peerLastReadSequence : next.peerLastReadSequence;

    return {
        ...base,
        ...followOf(follow),
        lastReadSequence: isAfter(known.lastReadSequence, next.lastReadSequence) ? known.lastReadSequence : next.lastReadSequence,
        ...(peerRead === undefined ? {} : { peerLastReadSequence: peerRead }),
    };
}

/** Read marks only move forward, so an older answer that comes late takes nothing back. Newest mark first. */
export function mergeStaffReaders(known: ChatV2StaffReader[] | undefined, next: ChatV2StaffReader[]): ChatV2StaffReader[] {
    const readers = new Map((known ?? []).map(reader => [reader.agentId, reader]));

    for (const reader of next) {
        const before = readers.get(reader.agentId);

        readers.set(reader.agentId, before && isAfter(before.lastReadSequence, reader.lastReadSequence) ? { ...reader, lastReadSequence: before.lastReadSequence } : reader);
    }

    return [...readers.values()].sort((a, b) => (isAfter(a.lastReadSequence, b.lastReadSequence) ? -1 : isAfter(b.lastReadSequence, a.lastReadSequence) ? 1 : 0));
}

/** The row after an `INBOX` signal, or `null` when the signal says nothing new (or can't fill a new row). */
export function applyInboxSignal(known: ChatV2Conversation | null | undefined, signal: ChatV2Signal, canReply = true): ChatV2Conversation | null {
    const { conversationId, revision, lastMessage } = signal;
    const channel = signal.channel ?? known?.channel;

    if (!conversationId || revision == null || !channel || (known && revision <= revisionOf(known)) || (!known && !lastMessage)) {
        return null;
    }

    const done = signal.done ?? false;
    const orderId = signal.orderId ?? known?.orderId;
    const orderCode = signal.orderCode ?? known?.orderCode;
    const customerName = signal.customerName ?? known?.customerName;
    const isNowDone = done && !known?.done;

    return {
        ...(known ?? { doneRevision: 0, lastReadSequence: '', unreadCount: 0, unreadCountCapped: false, latestMessageSequence: '' }),
        id: conversationId,
        channel,
        ...(orderId ? { orderId } : {}),
        ...(orderCode ? { orderCode } : {}),
        ...(customerName ? { customerName } : {}),
        revision,
        done,
        // Done closes the open work; the next message opens it again, an agent's included (`done` then stays true).
        markDoneAvailable: canReply && (signal.hasOpenWork ?? !done),
        ...(isNowDone && !signal.hasOpenWork && lastMessage ? { doneThroughSequence: lastMessage.sequence } : {}),
        doneAt: signal.doneAt ?? null,
        alert: signal.alert ?? null,
        ...(lastMessage ? { lastMessage, latestMessageSequence: lastMessage.sequence, lastMessageAt: lastMessage.sentAt } : {}),
    };
}

/** The row after a `FOLLOW` signal, or `null` when the signal says nothing new. */
export function applyFollowSignal(known: ChatV2Conversation, { following, followVersion }: ChatV2Signal): ChatV2Conversation | null {
    return followVersion == null || following == null || followVersion <= (known.followVersion ?? -1)
        ? null
        : { ...known, following, followVersion };
}

/** Chats remembered at most. A snapshot corrects a row whose signal had to go. */
const BUFFER_MAX = 500;

/**
 * What arrives about chats while no row can take it: during a read whose answer may be older, or a
 * follow before the message that brings the row. Rows made later get it, each group by its own version.
 */
export class StaffRowBuffer {
    /** Kept until pushed out: no read brings them for a row that a signal makes. */
    private readonly follows = new Map<string, ChatV2Signal>();
    /** Kept while a read runs. One that starts later has them. */
    private readonly conversations = new Map<string, { row?: ChatV2Conversation | undefined; signal?: ChatV2Signal | undefined }>();
    private readonly reads = new Set<object>();

    /** Call when a conversation read starts, and the result once its answer is applied. */
    beginRead(): () => void {
        const read = {};

        this.reads.add(read);

        return () => {
            if (this.reads.delete(read) && this.reads.size === 0) {
                this.conversations.clear();
            }
        };
    }

    /** An `INBOX` or `FOLLOW` signal. */
    keepSignal(signal: ChatV2Signal): void {
        const { conversationId: id } = signal;

        if (!id) {
            return;
        }
        if (signal.kind === 'FOLLOW') {
            if ((signal.followVersion ?? -1) > (this.follows.get(id)?.followVersion ?? -1)) {
                this.keep(this.follows, id, signal);
            }
        }
        else if (this.reads.size > 0) {
            const known = this.conversations.get(id);

            if (revisionOf(signal) > revisionOf(known?.signal ?? {})) {
                this.keep(this.conversations, id, { ...known, signal });
            }
        }
    }

    /** A full row that a snapshot told. */
    keepRow(row: ChatV2Conversation): void {
        if (this.reads.size > 0) {
            const known = this.conversations.get(row.id);

            this.keep(this.conversations, row.id, { ...known, row: mergeStaffRow(known?.row, row) });
        }
    }

    /** `row` with everything newer that is remembered about it. */
    apply(row: ChatV2Conversation): ChatV2Conversation {
        const known = this.conversations.get(row.id);
        const follow = this.follows.get(row.id);
        let next = known?.row ? mergeStaffRow(row, known.row) : row;

        next = (known?.signal && applyInboxSignal(next, known.signal)) ?? next;

        return (follow && applyFollowSignal(next, follow)) ?? next;
    }

    /** The chats that changed during the running reads, as far as a row can be made of them. */
    rows(): ChatV2Conversation[] {
        return [...this.conversations.values()].flatMap(({ row, signal }) => {
            const made = (signal && applyInboxSignal(row, signal)) ?? row;

            return made ? [this.apply(made)] : [];
        });
    }

    clear(): void {
        this.follows.clear();
        this.conversations.clear();
        this.reads.clear();
    }

    private keep<T>(map: Map<string, T>, id: string, value: T): void {
        map.delete(id);
        map.set(id, value);
        if (map.size > BUFFER_MAX) {
            map.delete(map.keys().next().value!);
        }
    }
}

/** Where a row sits in the backend's order: newest message first, then the greater id. */
export interface StaffRowPlace {
    at: number;
    id: string;
}

export function placeOf(row: Pick<ChatV2Conversation, 'id' | 'lastMessageAt'>): StaffRowPlace {
    return { at: row.lastMessageAt ? Date.parse(row.lastMessageAt) : 0, id: row.id };
}

/** One loaded list. `bottom` is where the next page starts, `null` when everything is loaded. */
export interface StaffList {
    bottom: StaffRowPlace | null;
}

/**
 * Whether a chat that isn't loaded belongs among the loaded rows. One below the bottom doesn't: the
 * next page brings it. `bottom` stays where the page ended even when that row moves up since.
 */
export function isWithinList(list: StaffList, place: StaffRowPlace): boolean {
    const { bottom } = list;

    return !bottom || place.at > bottom.at || (place.at === bottom.at && place.id > bottom.id);
}
