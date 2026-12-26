import type { ChatV2Conversation, ChatV2Signal } from './chat-v2.operations.ts';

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

/** The row after an `INBOX` signal, or `null` when the signal says nothing new (or can't fill a new row). */
export function applyInboxSignal(known: ChatV2Conversation | null | undefined, signal: ChatV2Signal): ChatV2Conversation | null {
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
        // Done closes the open work and covers every message so far; a customer message opens it again.
        markDoneAvailable: isNowDone ? false : !done && (!known || known.done) ? true : known?.markDoneAvailable ?? false,
        ...(isNowDone && lastMessage ? { doneThroughSequence: lastMessage.sequence } : {}),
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
