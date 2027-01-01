# @cnlgaming-com/cnl-chat

The native chat that replaces TalkJS: the chat UI (React 19 + AntD 6 + Tailwind 4) and the
transport for the cnlgaming-be Chat v2 API. The storefront (`cnlgaming-fe`) uses it as a customer
and the admin app (`cnlgaming-admin`) as staff.

## Install

No token needed. Each version is a file on the repository's GitHub Releases, so install it by URL
(pin the exact version, as with any other dependency):

```sh
pnpm add "@cnlgaming-com/cnl-chat@https://github.com/Cnlgaming-com/cnl-chat/releases/download/v0.7.1/cnlgaming-com-cnl-chat-0.7.1.tgz"
```

The app's `package.json` then reads:

```json
"@cnlgaming-com/cnl-chat": "https://github.com/Cnlgaming-com/cnl-chat/releases/download/v0.7.1/cnlgaming-com-cnl-chat-0.7.1.tgz"
```

The lockfile records the file's checksum, so an install fails rather than taking a changed file. The
app needs no `.npmrc` entry for `@cnlgaming-com`.

Peer dependencies the app already has: `react` and `react-dom` 19, `antd` 5.27+ or 6,
`@ant-design/icons` 6 and `graphql` 16.

### Tailwind

The components use Tailwind classes and the apps' colour tokens (`primary-dark`, `primary-extra`,
`primary-light`, `secondary`, `secondary-light`). Tell Tailwind to scan the package, from the app's
global CSS file:

```css
/* src/shared/style/global.css */
@source "../../../node_modules/@cnlgaming-com/cnl-chat/dist";
```

## Use

Create one transport per app and wrap the chat surfaces in `ChatProvider`. Components are client
components (`'use client'` is kept in the build), so they can be rendered from server components.

### Storefront (customer)

```tsx
import { ChatBox, ChatProvider, createChatV2Transport } from '@cnlgaming-com/cnl-chat';

const transport = createChatV2Transport({
    graphqlUrl: `${API}/graphql`,
    graphqlWsUrl: `${API_WS}/graphql`,
    apiOrigin: API,
    peerName: t('chat.support'), // shown for support when the backend has no name
    locale: contentLocale, // e.g. 'ru'; call transport.setLocale(next) on a language switch
});

<ChatProvider transport={transport} me={user ? { id: user.id, name: user.fullName } : null} translate={translate} loginPrompt={<LoginForm />}>
    <ChatBox orderId={order.id} orderCode={order.code} />
</ChatProvider>
```

### Admin (staff)

```tsx
const transport = createChatV2Transport({
    audience: 'STAFF',
    graphqlUrl: `${API}/graphql`,
    graphqlWsUrl: `${API_WS}/graphql`,
    apiOrigin: API,
    peerName: 'Customer',
    conversationTitle: info => (info.orderId ? `Order ${info.orderId}` : undefined),
});

<ChatProvider transport={transport} me={{ id: admin.id, name: admin.name }} alerts={false}>
    <ChatInbox openGeneral={false} kind="order" selectFirst focusConversationId={fromLink} />
    <ChatBox orderId={order.id} orderCode={order.code} customerName={order.customerName} />
</ChatProvider>
```

On a backend with `welcomeLines`, a customer's chat saves `locale` each time it comes on
screen, after each `setLocale` while it is there, when the window gets focus, and once when it is
created while on screen (its first message; on focus if the page is in the background). So the
latest view wins, also between tabs, as with TalkJS. Staff conversations carry `welcomeLines`: the
automated lines at the top of the chat in the language the customer last saw it in, shown instead of
the staff app's own translation and updated live. Without them the chat keeps its translated text.

On a backend that also has `welcomeLinesFallback`, the customer's language is saved even with
no chat on screen: on connect, after each `setLocale` and when the window gets focus. Staff opening an
Order with no chat yet (unpaid or expired Orders have none) get its lines in the customer's last known
language, else English, which follow the customer's next switch live.

A save that fails is retried like a read. If it still fails, the next view, switch or focus tries
again, and so does a reconnect while the page is visible (a page in the background never overwrites a
later view in another tab). After `QUOTA_EXCEEDED` nothing is sent for that chat for 60 seconds.

Staff mode loads the shared inbox (`chatV2Conversations`, newest 50, or 20 with
[staff alerts](#staff-alerts)) and keeps it live with
`chatV2Inbox`. With backend release 1D, `ChatInbox` also searches every conversation (part of an
Order code or email, any letter case, from 3 characters) and pages past those, and
`ChatBox orderId` opens any paid or refunded Order's chat: if
nobody has written yet, the first message or image from staff starts it. On an older backend
`ChatBox orderId` looks through the inbox (up to 500 conversations deep) and says when the customer
hasn't started the chat.

Like a TalkJS group of the customer and every support agent, each conversation is shared by all
agents. My own messages show on my side; a teammate's show under their name with `fromMySide: true`,
so they never alert or count as unread, and still show whether the customer has read them.

Conversations loaded by search, paging or Order have `isOutsideInbox: true`. Leave them out of alerts
and unread badges, or opening an old chat looks like a new message.

### Staff alerts

On a backend with `staffAlerts` switched on, use `transport.staffAlerts` for the ring, toast and badge
instead of watching conversations. Alerts are on from the start: the first snapshot also asks for the
server's switch, and `connect` waits for it. With the switch off, or on a backend without alerts, `status` is
`off` and the inbox works without them; the transport looks again after each reconnect. With alerts the
inbox loads 20 rows, its signals change rows in place without a request, and one snapshot about every two
minutes finds what a lost signal missed.

| `StaffAlertStore` | |
| :-- | :-- |
| `getSnapshot()` | `status`, `waiting` (every chat waiting for an answer, by backend id, longest wait first), `unread` (this agent's messages: `order`, `general`, `total`) and `clockOffsetMs`. The same object until something changes |
| `subscribe(listener)` | Called after each change; fits `useSyncExternalStore` |
| `onArrival(listener)` | New customer messages, as one list per signal or snapshot (never empty) with one item per chat: `kind`, `conversationId`, `customerName`, `preview`, `unreadCount`, `toast`, `chime` |
| `refresh()` | Takes a snapshot now, unless the server asked to wait |

`status` is `off` when the backend lacks the capability, has it switched off or can't answer for it (keep the
old alerts then), `loading` until the first snapshot, and `signedOut` when the session is over: chat
requests stop until the next `connect`. When the backend was only too busy to answer, the transport asks again
by itself, up to about every two minutes, so `off` can become `ready` without a reconnect.
It is also `signedOut` when the backend answers for another agent (`viewerId`), because someone else
signed in with the same browser: check who is signed in then. `waitingSince` is server time; compare it
with `Date.now() + clockOffsetMs`. Arrivals also come for the chat the agent is looking at: leave those
out by `conversationId` first, then show one toast if any item left has `toast` and play one chime if any
has `chime`. `preview` and `customerName` are missing when the agent may not read them or they aren't
known.

After a sign-out the open chat and its unsent draft stay on screen, with a Retry, for the same agent to
sign in again. When `me` becomes another agent or `null`, `ChatProvider` clears everything (for `null`
with the transport's `forget()`), and no answer asked for the former agent comes in any more. Without
`ChatProvider`, call `forget()` on logout yourself; `disconnect()` keeps the data for the same user.
`ChatProvider` calls `forget()` for customers too when `me` is `null`.

Staff-only transport methods:

| Method | |
| :-- | :-- |
| `markDone(id)` | Marks the open chat's work done for the team. Fails with `staleState`, and loads the message, if one is saved that the chat hasn't shown yet. Also fails with `staleState`, sending nothing, if the session changed since the press |
| `fetchConversationState(id)` | The conversation as the backend sees it now (`done`, `latestMessageSequence`, the agent's own read mark and unread count) |
| `fetchMessagePage(id, { cursor })` | Saved messages as plain data, oldest first, with `nextCursor` for the page before |

Each conversation carries its backend id (`remoteId`), `orderId`, `done` and `markDoneAvailable`.

### `ChatInbox` props

| Prop | |
| :-- | :-- |
| `openGeneral` | Opens the customer's general chat first (default `true`). Staff turn it off |
| `kind` | `'order'` or `'general'`: show only that kind, without the filter |
| `focusConversationId` | Backend id to open, e.g. from a link |
| `selectFirst` | Open the newest conversation when none is open |
| `onConversationSelected` | Every change of the open conversation, including automatic ones |
| `onSelectConversation` | Only when the user picks one |

### `ChatProvider` props

| Prop | Default | |
| :-- | :-- | :-- |
| `transport` | required | `createChatV2Transport(...)`, or `createMockChatTransport()` for previews and tests |
| `me` | required | The signed-in user, or `null` to show the login prompt |
| `translate` | English | `(key, values) => string \| undefined`. Return `undefined` to keep the English text in `CHAT_COPY` |
| `locale` | `en-US` | Dates and numbers |
| `notify` | AntD `message` | `{ error, success }` for short confirmations and errors |
| `loginPrompt` | Plain "log in" text | What a logged-out visitor sees |
| `alerts` | `true` | The chat's own message sound and browser notifications. Turn off when the app alerts on its own |
| `onMessageSent` | none | Called after each message is saved |
| `templates` | none | Staff: `{ id, shortcut, texts: [{ language, text }] }[]`, see below |
| `getTemplateLanguage` | English | Staff: `(conversation) => Promise<string \| null \| undefined>`, the language to insert in that chat |

### Message templates (staff)

With `templates`, an agent who types `/` at the start of a message or after a space gets the shortcuts in a list
above the message box. Typing on narrows it, also when a Vietnamese keyboard turns `/thanks` into `/thánk`. Tab,
Enter or a click puts the template's text in place of the shortcut and keeps the rest of the message, also text
that follows without a space; the arrow keys choose and Escape closes. Nothing is sent until the agent sends it:
holding Enter down doesn't. The chat lists everything in `templates`, so leave inactive ones out.

The text is the one in the language `getTemplateLanguage` answers with, which the chat asks each time the list
opens. Without a text in that language, without an answer in 3 seconds or after an error it is the `en` text, or
else the template's first one. The list shows which language it will insert. With texts in more than one
language the list also has a button for each, the customer's marked: the agent chooses another with a click or ←
→, and it counts for that chat until the page is reloaded. The app loads and manages the templates; the
transport knows nothing about them.

### Unread badge (storefront)

`useChat().unread` is the customer's unread messages over all their chats, with the chats they are in;
`null` when the backend doesn't say. `totalUnread` uses it when present. Put `ChatUnreadOrders` above a
general chat so that a badge for an Order chat leads to that chat:

```tsx
const [order, setOrder] = useState<{ orderId: string; orderCode?: string } | null>(null);

<ChatUnreadOrders activeOrderId={order?.orderId} onSelect={setOrder} />
<ChatBox {...order} />
```

### What Chat v2 supports today

Text, private images (JPEG, PNG, WebP), read marks, unread counts and live updates, plus quoted
replies and emoji reactions (👍 ❤️ 😂 😮 😢 🙏).

**Every feature is on when a chat starts**, welcome lines included, and the transport doesn't ask first
what the backend supports. It works with an older backend too:

- When the backend rejects something it doesn't know, the transport asks `chatV2Capabilities` once. The
  answer replaces what was on, the emoji list included, and the rejected request is sent once more in a
  form the backend knows. So the first use of a missing feature costs one rejected request and one look,
  shared by all requests rejected together. On an old backend a look is a few queries, from the newest down.
- A feature the backend knows but answers `false` for is only turned off by a look. If nothing is
  rejected, there is no look and the feature stays on. Only the switch for [staff alerts](#staff-alerts) is
  read each time, with the snapshot itself. An emoji list other than the one above is also
  only learned that way.
- On a backend known to lack something, the transport looks again when a dropped connection is back or
  the same user connects again. Another user starts with everything on.
- When the look itself fails (no answer, a busy backend), what is known stays, except that messages are
  read without their send key, and a chat without `staffReaders`, when that was rejected. Only a chat that can't start without an answer goes
  on with text and images only. The transport looks again up to three times over about a minute, and on
  every reconnect, and turns the rest on then.
- During a deploy, servers of two versions can answer. Loading that is rejected again after a look is
  tried up to three times, with one look for each try at most; a change (a message, Done) is not. A live
  subscription that is still not understood goes on alone with fewer fields, and gets the rest after a
  later look or when its connection is back.

Each try of a chat request fails after 30 seconds without an answer, and loading is tried up to three
times. A message that got no answer is sent once more with the same key (10 seconds at most), so one that
was saved shows as sent. If that answer gets lost too, it shows as not sent, with Retry. On a backend with
`messageSendKey` my own messages come with their key, so the saved message takes the place of the "Not sent"
one as soon as the chat reads it. Until then Retry is safe too: it never saves the message twice.

A custom transport gets the same by setting `clientId` on a message it reads that was sent from here. When a
send fails as `temporary` but the server did nothing, set `isRefused` on the `ChatTransportError`: photos
removed from the composer are then forgotten. Without it the message is taken as one that may be saved.

- **Reply** sends `replyToMessageId`. A removed original shows "Original message unavailable"; an
  image-only one shows "Photo" (or "Photo × n").
- **Reactions** are set-style (`active: !mine`), shown at once and rolled back if refused; a busy
  backend is asked again with the same value. Reactors are shown by name (tooltip), never by id.
- **Receipts** (release 1D): my messages show Sent, then Read once the other side's read mark reaches
  them. For a customer, that is any agent.
- **Seen by, for staff only** (a backend with `staffReaders`): hovering the mark names the other agents who
  have opened the chat that far. A customer's message gets an eye mark once one has; on a message from
  staff, the tooltip of the tick then says apart whether the customer has read it and which agents have
  seen it. It follows a colleague live, comes only with a chat that is opened (not with list rows), and
  changes nobody's unread count. `ChatConversation.staffReaders` has the same names; customers never ask
  for it. It says that an agent opened the chat, not that they are answering it.
- **Group chats** as in TalkJS: one customer with the whole support team. Every agent sees and
  answers each chat under their own name. Once more than one other person has written, the header
  lists them; members come from the loaded messages, and nobody is added or removed by hand.
- **`MESSAGE_UPDATED`** reloads only the message it names (`chatV2MessagesByIds`), without paging or
  scrolling; a refetch after a lost hint also picks up changed reactions and quotes.
- **Photos** wait in the composer and go out with the next message, with its text, up to the
  server's `maxAttachments` (3) per message. Each is shrunk first (longest side 2560 px, JPEG, or
  WebP when it has transparency, at 85%; GIF and animations are sent as they are) and uploads at
  once. A photo that already fits (a JPEG or WebP within the limits and 2560 px, or such a PNG up to
  1 MB, whose bytes are that type and pass the server's container checks) is sent untouched, and is
  re-encoded and sent again once if the server still refuses it. A tall screenshot is only fitted to
  the server's `maxEdge` and `maxPixels`. Send stays off until every photo is uploaded. A busy server (503) is asked again after
  `Retry-After`, three tries in all with growing gaps; then the photo shows as failed with a retry
  button. Removing a photo aborts its upload and discards it on the server (`discardChatV2Image`).
  The message stays in the composer, locked, until the server confirms it, and only then shows in the
  chat. If it fails, the composer keeps it and says why; sending it again unchanged never duplicates it.
- **Unsent messages** (text, quote and photos) stay in the composer when a chat is left, and uploads go
  on. `ChatProvider` keeps them in memory: a page reload, a logout, another `me` or unmounting the
  provider drops them, so keep it mounted while chats open and close.

Edit, delete, search, typing, presence, voice, location and files stay hidden through
`transport.capabilities` until the backend adds them. The mock transport turns everything on.

Not built yet for staff: Follow and personal notices.

## Develop

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

The GraphQL documents and their types are written by hand in `src/chat-v2.operations.ts`. After a
backend schema change, check them against a running backend:

```sh
pnpm build && pnpm check:schema http://localhost:8000/graphql
```

## Release

Only people with write access to this repository can release (pushing a tag needs it).

1. Bump `version` in `package.json` and add a section to `CHANGELOG.md` (`## 0.4.2 - <date>`).
2. Commit, then tag and push: `git tag v0.4.2 && git push origin main v0.4.2`.
3. The `Check and publish` workflow tests and builds, then creates the GitHub Release `v0.4.2` with
   `cnlgaming-com-cnl-chat-0.4.2.tgz` attached and that version's changelog as notes. It also still
   publishes to GitHub Packages, which needs a token to install, for apps not yet moved to the URL.
4. In each app, change the version in the URL (twice) and run `pnpm install`.

For a tag pushed before the release job existed, run the workflow by hand (**Actions → Check and
publish → Run workflow**) with `release_tag`, for example `v0.4.1`. A release file is never replaced:
the apps' lockfiles pin its checksum, so a fix ships as a new version.
