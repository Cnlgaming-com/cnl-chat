# Changelog

## 0.3.0 - 2026-12-05

- `appearance="classic"` on `ChatProvider`: the light TalkJS-style look (teal header and own
  bubbles, initials avatars, bordered welcome lines, "Say something..." composer). `dark` stays the
  default.
- `ChatInbox` in the classic look: a "Browser notifications" switch on top, rows with the customer's
  name, date and last message.
- Staff inbox rows show each chat's newest message and the customer's name, read again only when the
  conversation changes. Staff see a general chat titled by the customer's name.
- Reads that fail with `RETRYABLE_DEPENDENCY` or a lost request are tried again (3 tries, with
  backoff), as the backend guide asks, instead of showing "Chat failed to load". Sends aren't.
- Desktop notifications follow the user's choice even when the host plays its own sounds
  (`alerts={false}`).

## 0.2.0 - 2026-12-02

- Staff (admin) support:
  - Open an Order chat by Order: the transport finds its conversation in the inbox, since staff can't
    look one up by Order. With none yet, `ChatBox` says the customer hasn't started the chat.
  - `transport.markDone(id)` marks the conversation's current work done. It reads the conversation
    first, so a message that arrived since fails with `staleState` and isn't marked done unseen.
  - `transport.fetchConversationState(id)` and `transport.fetchMessagePage(id)` read the backend
    state, for app rules such as the admin app's alert rules.
  - Conversations now carry their backend id (`remoteId`), `orderId`, `done` and
    `markDoneAvailable`.
- `ChatInbox` gains:
  - `kind`, which shows only Order or only general chats.
  - `focusConversationId`, which opens a conversation from a link.
  - `selectFirst`, which opens the newest conversation.
  - `onConversationSelected` and `onSelectConversation`.
- `ChatProvider` gains:
  - `alerts={false}`, for apps that play their own sounds.
  - `onMessageSent`.
- Works with AntD 5.27 as well as 6.

## 0.1.0 - 2026-12-01

- First release, moved out of `cnlgaming-fe` (`src/shared/component/chat`).
- Chat UI: box, inbox, floating launcher, message list, composer, protected images, failure reasons.
- Chat v2 transport for `CUSTOMER` and `STAFF`. Staff mode loads and listens to the shared inbox
  and opens conversations by id.
- App-neutral: translations, locale, notifications and the login prompt come from `ChatProvider`
  props; GraphQL documents are bundled, so the host app's generated schema isn't needed.
- Fixes from review: one subscription per conversation after an error, no reconnect loop on an
  Origin refusal, no stuck "Reconnecting…", no missing messages after a long gap or while a thread
  loads, history paging from a saved message, local preview kept when the server gives no image
  URL, discarded previews freed.
