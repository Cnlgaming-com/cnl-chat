# Changelog

## 0.7.29 - 2027-01-01

### For staff

- **See which other agents have opened a chat.** Hovering the mark on a message shows their names, such as
  "Seen by Minh, Lan". A customer's message gets an eye mark once another agent has opened the chat that far. On a
  message from staff, the tick's tooltip then also says whether the customer has read it. It updates live. Each
  agent's own unread count stays as it was.
- New `ChatConversation.staffReaders` (`id`, `name`, `lastReadSequence`, newest first), on a chat that was opened.

It needs a backend with `chatV2Capabilities.staffReaders`. An older backend rejects one or two requests when a staff
member opens their first chat, then everything works as in 0.7.28. Nothing changes for customers, who never ask for it.

## 0.7.28 - 2027-01-01

### For staff

- **Browser notifications go with the staff member.** When `me` changes or becomes `null`, or the chat is removed
  from the page, a staff tab closes the notifications it has shown: they name the customer and show the message.
  A reconnect keeps them, and nothing changes for customers.

## 0.7.27 - 2027-01-01

### For staff

- **A staff chat stops when its session is over, also without pushed alerts.** Once the backend refuses a request,
  an upload or the live connection as signed out, the transport sends nothing more until the next `connect()`.
  Before, a chat without pushed alerts went on asking.
- **New event `{ type: 'signedOut' }`,** sent once when that happens. A staff app should listen for it and check who
  is signed in. Customers' chats behave as before.

## 0.7.26 - 2026-12-30

### For staff

- **Message templates.** Typing `/` in the message box lists ready-made texts by their shortcut. Tab, Enter or a
  click puts the text in place of the shortcut, in the customer's language where the template has it. An agent
  can choose another language in the list, by click or with ← →, and the chat keeps it. The app
  gives them with the new `ChatProvider` props `templates` and `getTemplateLanguage`. Without `templates`, and
  for customers, nothing changes.

## 0.7.25 - 2026-12-30

- **A photo message that was saved is reported although its chat was left.** When its answer got lost, it was
  sent again and that failed too, `onMessageSent` came only once the chat was opened again. Now it is called
  as soon as the second send fails, once, if the chat had shown the saved message by then. The photos, text
  and quote leave the message box as before.
- **Nothing more is asked for a customer who signed out.** A request still on its way is not repeated and
  makes no other one. `ChatProvider` now calls the transport's `forget()` for customers too when `me` is
  `null`, as it did for staff.

## 0.7.24 - 2026-12-29

Works with an older backend too. A backend can have staff alerts, send keys, both or neither.

### For everyone

- **A message that was saved no longer stays "Not sent".** When the answer to a send gets lost, twice, the
  message could show as not sent and, once the chat read it again, a second time as sent. On a backend with
  `chatV2Capabilities.messageSendKey` my own messages now come with the key they were sent with, so the saved
  message takes the place of its waiting or "Not sent" copy: by a live update, by loading the chat again or
  with an older page. It then shows as sent, can't be sent again, and `onMessageSent` is called once. Two
  messages that read the same are told apart, and nobody gets the key of someone else's message. On an older
  backend nothing changes, except for one rejected request and one look per chat start.
- **A photo message that the server refused because it was busy is forgotten when its photos are removed.**
  Before, the chat went on treating it as one that may have been saved. When the answer got lost, or the
  server can't tell, it still does.
- **A message on screen before the backend got send keys also takes its "Not sent" copy's place**, once the chat
  is read again. Before, both stayed in a chat that was open during the update.
- `ChatTransportError` has `isRefused`: with the reason `temporary`, the server said that it did nothing. A
  custom transport may set it too.

### For staff

- **An open Order with no messages asks for its welcome text once** after a reconnect that turned features
  on, not two or three times.

- **An Order chat opened by its id, from the bell or a link, is the same chat as on its Order page.** It could
  be in the list twice, with an unsent text in only one of them. Opened by id, it now has the id
  `ORDER-<orderId>` from the start, also when the list has not loaded.

Everything below needs a backend with `staffAlerts` that has its switch on.

- **Staff alerts are on from the start, without a question first.** The first snapshot also asks for the
  server's switch. If the switch is off, or the backend has no alerts, the inbox works as in 0.7.23, and the
  chat looks for alerts again after each reconnect. `connect` waits for that first snapshot. It fails as
  before when chat is switched off, nobody is signed in or there is no network. If only the snapshot fails,
  the chat asks once what is supported and tries it once more, then goes on without alerts. So
  `status` never stays `loading` once `connect` is done.
- **A busy backend at page load no longer leaves alerts off until the next reconnect.** The chat asks for them
  again by itself, after some seconds and then less and less often, and never before the server allows it.
  The inbox works meanwhile. When alerts turn on, older messages don't ring.
- **A message that the open chat reads at once is announced once**, also when a snapshot comes in between. One
  that a reply or Done had already handled by then is not announced by that snapshot.
- **An open chat asks at most three times for a message that its row tells of and the server doesn't list.**
- **Staff alerts are pushed, not polled.** `transport.staffAlerts` (`StaffAlertStore`) says which chats
  wait for an answer and since when, this agent's unread messages per kind, the server clock, and when
  new messages arrive (`onArrival`: a list with one item per chat, with `unreadCount`, `toast` and `chime`, so the app
  can leave out the chats the agent is active in). It covers every chat, loaded or not.
  `status` is `off` without the capability or with the switch off, and `signedOut` once the session is over; then the transport
  stops all its requests and timers until the next `connect`.
- **A message, reply, read, follow or Done makes no request for the list, badge or alerts.** Signals
  carry the new values and rows change in place; the higher version wins, whatever order they come in.
  Rows show `lastMessage` and `agentUnreadCount`, so previews are no longer loaded chat by chat.
- **Nothing stays lost.** One snapshot (`chatV2StaffAlerts`) at the start, after a dropped connection, on
  focus when older than 2 minutes and every 105 to 135 seconds brings every waiting and unread chat and
  the rows that changed since the last one. Failures back off from 2 seconds to 2 minutes and honour
  `Retry-After`.
- **An open chat never swallows news.** After a dropped connection a read waits for the snapshot (at most
  8 seconds), so what came meanwhile is announced first. `isRead` on an arrival says this agent's own page
  read it before its notice came. A message whose own signal got lost is fetched 2 seconds after the row
  tells of it.
- **The inbox loads 20 rows, once**, and more on scroll. The list keeps its place when rows move, the
  open chat and its draft stay, and only after more than 100 missed changes does the list start again.
- `useChat().totalUnread` is the store's total for staff, and desktop notifications carry a `tag` per
  chat, so several tabs show one.
- `StaffAlertSnapshot.unreadChats` lists the chats behind the unread numbers with their Order code or
  customer name, newest message first, for a list of alerts in the app.
- New transport events `conversation:removed` and `conversations:restart`.
- **One agent's chats never show for another.** A snapshot made for someone else (`viewerId`) counts as
  signed out and nothing of it is used. When staff `me` changes or becomes `null`, chats, messages, drafts
  and answers still on their way are dropped (new transport method `forget()`). An expired session keeps
  the open chat and its draft for the same agent. For customers only late answers of another user are
  dropped.
- A signed-out answer to the first staff request ends the connect at once, and nothing more is asked.
- The staff signal carries `doneAt`, so when a colleague marks a chat done every open list shows the saved
  time at once. `capabilities.staffAlerts` includes `capabilities.doneAt`.

## 0.7.23 - 2026-12-29

- **Leaving a chat keeps the unsent message.** The text, the quote and the photos are still in the
  message box when the chat is opened again, and photos go on uploading meanwhile. Before, leaving
  emptied the box and cancelled the uploads. Unsent messages are gone after a page reload, a logout or
  a switch to another account. Cancelling an edit brings the unsent text back too.
- **A message with photos shows in the chat once it is saved.** Until then it stays in the message box,
  which is locked while it sends, also when the chat is left and opened again. If sending fails, nothing
  is lost: the reason shows above the box and Send tries again without sending it twice. Expired photos
  are marked in the box, each with Retry and Remove. If only the answer got lost and the message shows in
  the chat, its photos leave the box by themselves, and so do its text and quote unless they were changed
  since. `onMessageSent` is called once for it too. Messages without photos show at once, as before.
- **`markDone` no longer counts messages that an earlier look at the chat was still loading.** A jump
  to a quoted message or search result stops when the chat is left, so the messages it would have
  loaded aren't taken as seen when the chat is opened again.
- **A Done pressed before an account switch is never sent for the next account.** When the session
  changes before it is sent, it fails with `staleState` and nothing is marked done.
- **A slow, older answer no longer undoes a reaction** in a chat that was left and opened again.
- **The answer to a message sent just before an account switch** no longer changes the next account's
  chat list or reloads its chats.
- **A chat left open during an account switch starts afresh for the next account.** It shows none of the
  previous user's failed or unsent messages, never sends their text, files or voice clips as the next
  user, and loads its messages again. The same user reconnecting keeps the open chat as it is.
- **A chat window given another conversation** no longer shows messages still loading for the one before.
- **A file added while a message is being edited** no longer takes the quote of the unsent message.
- **Mock transport:** a photo upload on its way finishes when the same user reconnects.
- **Chat requests no longer wait forever.** Each try gets 30 seconds, then fails as `temporary`. Loading
  (and changes that are safe to repeat, like a reaction) is tried again by itself, as after a lost
  connection. Done can be pressed again.
- **A message no longer shows as both sent and failed.** When no answer comes, it is sent once more with
  the same key, so one that was already saved shows as sent, and never twice. If that gets no answer
  within 10 seconds either, it shows as not sent, with Retry. Not after an error answer, a logout or a
  switch to another account.
- **A photo upload fails after 60 seconds without progress**, and can be retried or removed. A slow upload
  that keeps moving isn't stopped. A custom `uploadBytes` sets its own limit.
- **Every feature is on when a chat starts, welcome lines included.** The transport no longer asks
  `chatV2Capabilities` first, so an up-to-date backend gets one request less for each chat start. Apps
  change nothing. `CHAT_V2_CAPABILITIES` now has `reply` and `reactions` on, with the six emoji, and
  `transport.capabilities` shows them before `connect`.
- **An older backend still works.** When it rejects something it doesn't know, the transport asks once what
  it supports, turns off the rest and sends the request once more. The first use of a missing feature
  costs one rejected request and one look, shared by all requests rejected together. The backend must
  keep `chatV2Capabilities`.
- **Chat keeps working during a deploy**, when servers of two versions answer. Loading that is rejected
  again after a look is tried up to three times. A live subscription that is still not understood goes on
  with fewer fields and changes nothing else.
- **A feature the backend answers `false` for is turned off only when a look happens**, so after a
  rejected request. The same goes for an emoji list other than the default.
- **A slow or busy backend no longer hides features for good.** If the look fails, the chat keeps what it
  knows. Only one that can't start otherwise starts with text and images only. It looks again up to three
  times by itself and on every reconnect; reply, reactions and the rest then turn on without a reload.
- **A search or a chat still loading during an account switch** is cancelled, and never shows up in the next
  account's chat list. Nothing goes on for a session that the app ends while it handles a chat event.
- **A quoted message appears after a refetch**, also when the message was first loaded without its quote.
  A quote that changed, or whose original was removed, is updated too.
- **Unread counts stop quietly on a backend without them**, instead of showing "Reconnecting" again and again.
- **A cancelled photo upload is always reported as cancelled**, also when its last step fails. One still
  running when another user signs in is never completed for them.
- **Photo messages that were refused are forgotten** once their photos have left the message box. One whose
  answer got lost is still remembered, so `onMessageSent` is called when it turns out to be saved.

## 0.7.22 - 2026-12-27

- **`markDone` no longer completes a message the agent hasn't seen.** It checked only for messages saved
  after its own read, so one that was saved but not yet on screen was marked done too. It now fails with
  `staleState` when the newest messages include any the open chat hadn't shown at the press, also one
  behind the agent's own reply, and loads them.
- **A chat reloads every message it missed.** Catching up stopped at the agent's own reply, or after 300
  messages, and left a hole. A chat opened again no longer counts messages from its previous opening as shown.

## 0.7.21 - 2026-12-27

- **Staff conversations carry `doneAt`**, when the chat was marked done, so every agent can see the
  time, also after a reload. Asked for only on a backend that answers `chatV2Capabilities.doneAt`;
  absent otherwise and once a customer writes again.
- **A slow, older answer no longer undoes a Done or a reopening** in the staff inbox.

## 0.7.20 - 2026-12-25

- **The customer's latest view decides the language staff see, as with TalkJS.** A chat saves its
  language every time it comes on screen and when the window gets focus, not only once per change, so
  going back to a tab in another language counts. A chat that starts with its first message saves it
  too. Saves for one chat go out one at a time and end on the newest language, an old one is never
  sent after a switch or a logout, and they are routed as writes (`X-Chat-Route: write`). A tab in the
  background waits for focus.
- **Failed saves no longer repeat on every hint.** A failed save is tried again on the next view,
  switch or focus, or on a reconnect while the page is visible, and `QUOTA_EXCEEDED` pauses it for 60
  seconds.
- **Staff see the lines of an Order with no chat when they open it from search**, and the lines reload
  on focus, on coming back online, after a dropped connection and when the Order moved to another
  customer. A language switch while they first load is no longer missed.
- **Older welcome lines no longer replace newer ones.** A slow inbox page or search can't bring back a
  conversation's earlier welcome lines, and one language switch reloads the chat at most twice, never
  in parallel.
- **Reconnecting is safer.** `disconnect` during `connect` stops it, connecting again as the same user
  resumes the chats still on screen, and live updates pick the subscription the backend supports each
  time they start, so the staff inbox stays live after a backend update or rollback.

## 0.7.19 - 2026-12-25

- **An Order with no chat shows staff its welcome lines in the customer's language too.** On a
  backend that answers `chatV2Capabilities.welcomeLinesFallback`, the customer transport records the
  storefront language with `setChatV2CustomerLocale({ locale })` on connect and on every
  `setLocale` (once per change), with or without a chat on screen. When staff open an Order that has
  no chat yet (unpaid or expired Orders have none), the transport reads `chatV2StaffWelcomeLines`,
  so `ChatConversation.welcomeLines` holds the lines in the customer's last known language (English
  when none is known), and a `CUSTOMER_LOCALE` hint on the staff inbox for that customer reloads them
  live without refreshing the inbox. Older backends keep the 0.7.18 behaviour (the capability probe
  falls back to `welcomeLines`).

## 0.7.18 - 2026-12-25

- **Staff see the welcome lines in the customer's language, live, as with TalkJS.** New transport
  option `locale` (the storefront content locale, e.g. `ru`) and method `setLocale` for a language
  switch. On a backend that answers `chatV2Capabilities.welcomeLines`, a customer's chat on screen
  records its language with `setChatV2CustomerLocale` when it is shown and on every switch (once per
  change). Staff conversation queries ask for `welcomeLines`, so `ChatConversation.welcomeLines`
  holds the automated lines at the top of the chat ("Order Created: ORDER-... .", the order-support
  sentence, or the General welcome) in that language, and a `CUSTOMER_LOCALE` hint reloads the open
  conversation, so the lines change while staff look at it. The chat shows them instead of the staff
  app's own translation. Like TalkJS, only the chat on screen changes language. Older backends, chats
  with no recorded language and customers keep the translated text (the capability probe falls back
  to `customerId`, then the earlier flags).

## 0.7.17 - 2026-12-25

- **Long names stay inside the bubble.** A sender's name with one very long part (a username, say) ran
  out of the bubble on small phones; it now continues on the next line. In a quoted reply the name
  stays on one line and ends with "…".

## 0.7.16 - 2026-12-25

- **More room between lines of text.** Lines of a message sit 22.75px apart (was 19.25px, for 14px text).
- **More room under a photo or file.** Text sent with an attachment sits 12px below it (was 8px).

## 0.7.15 - 2026-12-25

- **More room between messages sent in a row.** Classic look: consecutive messages from one person sit
  10px apart (was 6px), so each bubble reads on its own.
- **Wider bubbles on phones.** Below 640px a bubble may take 85% of the row (was 78%), and in the classic
  look the messages' side padding is 8px (was 16px), so short sentences no longer break into three
  lines. Wider screens are unchanged.
- **Space between a photo or file and its text.** Text sent with an attachment sits 8px below it; it
  used to touch the bottom edge of the image.

## 0.7.14 - 2026-12-24

- **The message toolbar no longer covers the sender's name.** The react / reply / more buttons that
  show on hover sat 16px above the bubble but were taller than that, so they hid the top of the
  bubble, name included. They now rest on the bubble's top edge, and each button is bigger (32px,
  16px icons, was 28px and 14px).
- **More room under the sender's name.** The gap between the name and the message is 8px (was 4px).

## 0.7.13 - 2026-12-24

- **More room inside a message bubble.** The sender's name sits further above the message (4px), the
  time and status sit further below it (6px), and the time, the ticks and the Sent / Read word are
  spaced apart (8px between the time and the status, 4px between the ticks and the word), so each
  part reads on its own.

## 0.7.12 - 2026-12-24

- **A chat with photos near the end opens at its latest message.** A photo that finished loading
  moved the bottom away, and the list could take that for the reader scrolling up: it stopped
  following and left the newest message hidden. A change of size no longer counts as scrolling.

## 0.7.11 - 2026-12-24

- **Loading older messages keeps your place.** Stopping just short of the top while older messages
  loaded could throw the view back to the latest message: Chrome's scroll anchoring and the list
  both corrected the position. Only the list does now.
- **A quoted staff message is highlighted again.** In the classic look the highlight had the same
  colour as the bubbles on my side; it now has a gap around the bubble.
- **A staff member's own order shows the buyer on the left.** Some staff accounts share their id
  with their customer account. What they wrote as the customer was taken as their staff messages;
  the author's role now counts too.
- **Names on my side's bubbles are easier to read.** Classic look: a lighter pink (contrast 5.7:1,
  was 4.2:1), also used by the "Read" tick and quoted names.

## 0.7.10 - 2026-12-23

- **A chat opens at its latest message.** Opening a conversation with unread messages scrolled to
  the "unread" divider, which could be far up (or at the very first message), so the chat stayed
  unread until you scrolled to the bottom. It now always opens at the latest message, which marks it
  read straight away; the unread divider still shows above the new messages when you scroll up.

## 0.7.9 - 2026-12-23

- **Teammates' messages sit on the right.** A message from my side of the chat (a staff teammate's
  reply, `fromMySide`) is laid out like my own: right-aligned, in the "mine" bubble colour, with its
  sender's name and avatar, as TalkJS shows it. Customers' messages stay on the left. Editing and
  deleting are still offered on my own messages only.

## 0.7.8 - 2026-12-22

- **Staff conversations carry the customer's id.** On a backend that answers
  `chatV2Capabilities.customerId`, staff conversation queries ask for `customerId` and
  `ChatConversation.customerId` holds the customer's user id, so a host app can show the customer's
  profile and orders next to the chat. Customers never get it; older backends are unchanged (the
  capability probe falls back to `inboxOrderSearch`, then the earlier flags).
- **`onConversationSelected` also reports activity.** `ChatInbox` calls it again for the open
  conversation when its latest activity (`updatedAt`, a new message) or its `customerId` changes, not
  only when another conversation opens, so a host side panel can refresh. Callers that only track the
  open id see the same id again.

## 0.7.7 - 2026-12-20

- **General-tab search says "Customer email".** When the inbox lists General chats only
  (`kind="general"`, or the General choice of the All / Orders / General filter) and the backend
  searches every conversation, the search box's placeholder and accessible name are "Customer email"
  (new text key `conversationSearchEmail`): the backend's General search matches the customer's email
  only, never an Order code. The Order and All views keep "Order code or email".
- **Order-tab search finds every matching Order.** On a backend that answers
  `chatV2Capabilities.inboxOrderSearch`, the staff inbox's Order search (`kind="order"`) asks
  `chatV2InboxOrderSearch` instead of `chatV2Conversations`, which stopped at the first 20 matching
  Orders, so chats were missed. Chats with messages come first, newest first, then paid or refunded
  Orders nobody has written in yet, listed by order code and customer name. Opening one shows an
  empty chat and creates nothing; the first message or photo starts it, as before. Each Order is
  listed once per page. Older backends, the All and General tabs, and the list without a search are
  unchanged.

## 0.7.6 - 2026-12-18

- **General chat header in the TalkJS style.** Both sides now show a cluster of up to two
  overlapping avatars with a count badge in its corner (everyone in the chat, the viewer included
  when they joined), then one row of names cut off with "…" (the full list on hover and as the
  accessible name). Customers see the agents who joined; staff see the customer first, then the
  other agents, never themselves. Replaces the row of up to three avatars with a `+N` chip and the
  second line of agent names. The customer's online dot, when presence is on, sits after their
  name. New `ChatGroupHeading` component (internal).

## 0.7.5 - 2026-12-18

- **Order chat display.** Staff messages in Order conversations now show the team avatar
  (initials of `supportTeamName`, default `"CS"` for `"Cnlgaming Support"`, ignoring individual
  avatar URLs) alongside each agent's real `senderName`, on both the customer and staff sides.
  Customer Order headers show the order code with `supportTeamName` as subtitle; staff Order
  headers show the order code with the customer's name only.
- **General chat display.** Customer General headers no longer show a team title; when the backend
  supplies `followerNames` (gated by `chatV2Capabilities.followerNames`), they show stacked avatars
  (up to 3, then a `+N` chip) and names of those followers in first-reply order, or the team avatar
  with `"Our support team will reply here"` (`supportWillReply`) when `followerNames` is empty;
  when `followerNames` is absent, they fall back to staff who replied since the most recent Done
  (`sequence > doneThroughSequence`). Staff General headers show the customer's name first with
  joined agents (excluding the viewer) separated by `" · "` (hidden when none), and a stacked
  avatar group (customer, agents, viewer when `following`, up to 3 avatars) with a total
  participant count badge when 2 or more participants are present.
- **Presence indicator.** Presence dots now render only when `capabilities.presence` is true.
- **Backend changes while open.** After a dropped live connection comes back, the chat checks again
  what the backend supports before catching up. A query the backend rejects for an unknown field (as
  after a rollback) triggers the same check and is sent once more without the new fields, instead of
  failing until the page is reloaded.
- **Inbox search.** Staff inbox search uses the release 1D query when the backend has it, so results
  keep the customer's name, order code and read receipt instead of dropping them.
- **Types and options.** Added `ChatMessage.senderRole` (`'staff' | 'customer' | 'system'`),
  `ChatConversation.doneThroughSequence`, `ChatConversation.followerNames`,
  `ChatConversation.following`, and `supportTeamName` on `ChatProvider` and transport options. New
  copy key: `supportWillReply`.

## 0.7.4 - 2026-12-17

- **A photo that isn't one says so.** The composer now reads a picked photo's first bytes before
  uploading it. A PDF (or any file) renamed `.jpg` is no longer uploaded to come back refused with
  "This message can't be sent."; it fails at once with the new text `imageUnsupported` ("This file
  type isn't supported. Send a {types} photo."), where `{types}` lists only what the server takes
  (from `imageMimeTypes`; "JPG, PNG, or WebP" on Chat v2). Real JPEG, PNG, WebP, GIF and HEIC files
  still go through under any name, so long as the server's list has them.
- **A toast for every failed photo.** When a staged photo fails (unsupported type, too big, upload
  failed, refused by the server) the chat shows one toast with the reason, through `notify.error`
  (AntD `message` by default), once per failure; a retry that fails again toasts again. The hover
  text on the failed photo is the same reason.
- **Unread counts for screen readers.** The floating launcher's accessible name includes the count
  ("Live Support, 6 unread"), and inbox rows and the unread Order chips announce theirs ("6 unread").
  The badge number itself is hidden from screen readers so it isn't read twice.
- New texts for hosts to translate: `imageUnsupported` (`{types}`), `liveSupportUnread` (`{count}`),
  `liveSupportUnreadOne`, `unreadCount` (`{count}`), `unreadCountOne`. `ChatAttachmentError` gains
  `'imageUnsupported'`; the refusal texts now also receive `{types}`.

## 0.7.3 - 2026-12-17

- Staff `ChatBox` and `ChatOpenParams` gain optional `customerName` so an admin Order chat with no
  messages yet shows the customer's name (header subtitle, avatar initials, participants) instead of
  falling back to "Customer". Once the server supplies a `customerName`, the server value wins;
  empty strings are treated as unset, and customer (non-staff) transports ignore it. Each open uses
  the latest prop, so a changed or cleared name takes effect (server names still win).
- `ChatBox` follows updates to its open conversation, so when staff start a chat with the first
  message the header picks up the server's customer name without a reload.
- The inbox search waits for 3 characters, matching the backend (which now finds part of an Order
  code or email, any letter case); 1–2 characters keep the full inbox instead of an empty result.

## 0.7.2 - 2026-12-16

- The inbox shows no date for a chat nobody has written in yet (an Order chat opened by payment
  and found by search). It used to show the epoch's date ("Jan 1", or "Dec 31" west of UTC): the
  transport gives such a chat the epoch so it sorts last, and the row printed that. Nothing else changed.

## 0.7.1 - 2026-12-15

- The staff inbox search box now reads "Order code or email" (`conversationSearchAll`). The backend
  matches a whole Order code or a customer's full email (any letter case); the start of a code or
  email, and names, find nothing, so the 0.7.0 wording promised too much. Nothing else changed.

## 0.7.0 - 2026-12-15

Needs backend release 1D for the new parts. `chatV2Capabilities` turns each one on; a backend
without it keeps working as with 0.6.0 (its staff lookup and Order code or email search included).

- **Staff write first.** `ChatBox orderId` opens an Order chat that nobody has started. The
  conversation is created on the first message or image, not on viewing. It also finds an Order's
  chat directly, however old it is.
- **Inbox search and paging** for staff (`conversationSearch`): the start of an Order code or email,
  or part of a name, over every conversation, in both looks, with "Show more" / scrolling past the
  newest 50. Without release 1D the 0.6.0 search is used. New transport method `listConversationPage`.
- **Sent and Read** under my messages, in words on the last message of each group and as ticks on
  all. Read follows the other side live (`peerLastReadSequence`, `PEER_READ`).
- **Unread messages over all the customer's chats**: `useChat().unread`, also used by `totalUnread`,
  kept live by `chatV2CustomerInbox`. New component `ChatUnreadOrders` links to the Order chats
  behind the badge.
- **Team chats like a TalkJS group** for staff: every agent shares each conversation, and now a
  teammate's message shows as theirs, under their name and colour, instead of as my own. It stays on
  our side: no alert, no unread divider, and Sent/Read still shows whether the customer has read it.
  New `ChatMessage.fromMySide`. When more than one other person has written, the header lists them
  ("Test Customer, Mai", with "In this chat: …, you" on hover) in both looks; a one-to-one chat
  looks as before. New helper `chatMembers`.
- A chat open on screen before it exists now goes live when the other side writes first.
- Staff rows take the customer's name and Order code from the conversation.
- Conversations that staff loaded by search, paging or Order carry `isOutsideInbox`. Skip them in
  alerts and badges: their unread count is old news.
- Types: `ChatEvent` gains `unread`; on `read`, `readAt` is now optional and `sequence` is new. New
  copy keys `conversationLoadMore`, `conversationSearchAll`, `sentTickHint`, `unreadOrders`,
  `unreadOrdersBack`, `chatMembers` and `chatMembersYou`.
## 0.6.0 - 2026-12-11

- Imported TalkJS history (`LEGACY_FILE` attachments): `ATTACHMENT_FIELDS` now reads `kind`,
  `fileName`, and `available`. `LEGACY_FILE` attachments render as download-only file chips (with
  `download` and `rel="noopener noreferrer"`) and never as inline images; unavailable files
  (`available === false`, null `originalUrl`) are kept and shown as a non-link "File no longer
  available" chip with the file name. Messages mixing images and legacy files show both.
- `CHAT_MIGRATING` error handling: added `migrating` to `ChatFailureReason` and
  `ChatConnectionStatus`, mapped `CHAT_MIGRATING` to `migrating` in `toChatV2Error`, and added
  "Chat is moving, back in a few minutes." copy (`chatMigrating` / `failureMigrating`). Shown in
  `ChatBox`, `ChatInbox`, and as a send failure message, with retry always available.
- Staff direct conversation lookup: `ChatV2Transport.openConversation` now uses
  `chatV2StaffConversation` for `orderId` (`ORDER`) and `customerId` (`GENERAL`) instead of
  scanning the inbox, throwing `notStarted` when none exists. `ChatOpenParams` and `ChatBoxProps`
  gain optional `customerId`.
- Staff inbox search: `ChatTransport.listConversations(params?: { search?: string })` passes
  `search` (trimmed, up to 254 chars) to `chatV2Conversations`, falling back to the normal inbox
  when empty. `ChatInbox` adds a debounced/submit search input ("Order code or email") with clear
  support for staff.

## 0.5.1 - 2026-12-10

- A photo that already fits is sent as it is, without decoding or re-encoding it: a JPEG or WebP
  the server takes, within its byte limit, with its longest side at most 2560 px; or such a PNG up
  to 1 MB, so screenshot text isn't blurred by JPEG. The type and size are read from the file's own
  bytes (PNG, JPEG, WebP header), never from its name, and the file is kept only when its bytes are
  the type it claims and nothing in the header would make the server refuse it: a JPEG frame type
  other than baseline, extended or progressive, 12-bit samples, a marker the server refuses, an ICC
  profile over 1 MiB (or a PNG one that might inflate past it), a WebP whose RIFF size runs past the
  file. Everything else is re-encoded and the re-encoded copy is sent, even when larger. A larger
  PNG is still tried as JPEG and the smaller file sent, as before. The server still checks every
  upload and removes EXIF itself.
- If the server refuses a photo that was sent as it was (`invalidInput`: a defect past the header,
  such as a bad chunk CRC or a missing end marker), it is re-encoded and uploaded again once.
- A tall screenshot or panorama (one side at least twice the other) is no longer cut to 2560 px:
  it keeps its size when it fits the server's limits, else it is fitted to them (a 1080 x 6000
  screenshot now goes up at 737 x 4096, not 460 x 2560). No photo goes over the server's pixel
  limit.
- `ChatCapabilities` has two optional fields, `maxImageEdge` and `maxImagePixels`. The Chat v2
  transport fills them from `chatV2MediaCapabilities` (`maxEdge`, `maxPixels`), and falls back to
  4096 and 16 MP when the server sends 0. A custom transport may leave them unset: the Chat v2
  limits are used. The capabilities query now asks for those two fields, so it needs a backend that
  serves them (the fields shipped with the
  backend's image path, so every backend with that query has them).

## 0.5.0 - 2026-12-09

- Photos wait in the composer and are sent with the message's text as one message, up to
  `maxAttachmentsPerMessage` (Chat v2: the server's `maxAttachments`, 3; a transport that doesn't
  set it: 1). Each uploads as soon as it is picked, pasted or dropped, with progress; Send stays off
  until every photo is uploaded (none uploading, none failed). Other files and voice still send on
  their own. A type the transport doesn't take (`imageMimeTypes`) is refused at pick time, as
  before.
- Photos are shrunk before upload: longest side 2560 px, JPEG at 85%, or WebP when the photo has
  transparency. Upright by EXIF orientation. GIF, animated PNG/WebP, SVG and anything the browser
  can't decode are sent as they are, as is a photo that re-encoding doesn't make smaller. Without
  `createImageBitmap` or a canvas the original is sent. The size limit is checked on the shrunk
  file, so a large phone photo no longer gets "Files can be up to 5 MB".
  A photo that had to be resized is always sent resized, even if that file came out larger.
- Cancel (the ✕ on a photo) aborts its upload: the request, or the wait before a busy retry, stops
  at once; an intent or completion in flight is let finish, then the image is discarded
  (`discardChatV2Image`, best effort, errors never shown). A cancelled upload rejects with
  `ChatCancelledError` and the photo is removed without an error. Leaving the conversation cancels
  what's left. Failed uploads and discarded failed messages also give their images back.
- A busy server (503) is asked again after `Retry-After` (at least) with a growing, jittered
  backoff, 3 tries in all; then the photo shows as failed with a retry button.
- Changes a custom `ChatTransport` (or `uploadBytes`) sees. No type change is breaking, but the
  calls it gets are different:
  - An image is now sent as `sendMessage({ kind: 'image', text, attachments, attachment? })`: the
    text may be non-empty, and `attachments` lists the uploaded images. With one image, `attachment`
    is that image too, as before. A transport that sets `capabilities.maxAttachmentsPerMessage`
    above 1 must read `attachments`; one that leaves it unset gets one image per message.
  - `uploadAttachment(conversationId, file, onProgress, signal?)`: stop when `signal` aborts and
    reject with `ChatCancelledError` (or any `AbortError`). One that ignores it still works: the
    photo is removed at once, and what it later returns is passed to `discardAttachment`.
  - Optional `discardAttachment(conversationId, attachmentId)`: called, best effort, for uploaded
    images the user removed or that won't be sent. It must not reject.
  - The file given to `uploadAttachment` may be a shrunk JPEG or WebP copy (`.jpg` / `.webp` name),
    not the picked file.
  - `ChatV2TransportOptions.uploadBytes` gets a 4th `signal` argument.
- New types and exports: `ChatMessageDraft.attachments`,
  `ChatCapabilities.maxAttachmentsPerMessage`, `ChatCancelledError`, `isChatCancelled`. New copy
  keys `attachmentLimit`, `imageCancel`, `imageFailed`, `imageRemove`, `imageRetry` and
  `imageUploading`.

## 0.4.1 - 2026-12-06

- Marking read is retried when the backend is busy or the save outcome is unknown
  (`RETRYABLE_DEPENDENCY`, `INDETERMINATE_COMMIT`). "Read up to this sequence" is safe to repeat, so the
  unread count no longer waits for the next message to catch up.

## 0.4.0 - 2026-12-05

- Quoted reply and emoji reactions on the Chat v2 API (backend release 1C), for customers and
  staff. Turned on by `chatV2Capabilities`, with the server's emoji list; a backend without release
  1C keeps them hidden and is read as before.
- Reactions show at once and roll back if the server refuses (`QUOTA_EXCEEDED`, `FORBIDDEN`); a busy
  backend (`RETRYABLE_DEPENDENCY`, `INDETERMINATE_COMMIT`) is asked again with the same value.
  Reactor names show in a tooltip.
- `MESSAGE_UPDATED` hints reload only the named message (`chatV2MessagesByIds`); a refetch after a
  lost hint also updates changed reactions.
- Quotes of removed messages show "Original message unavailable"; image-only quotes show "Photo" or
  "Photo × n". In my own bubble the quote uses the bubble's name colour, so it stays readable in the
  classic look.
- Types: `ChatReaction` gains optional `count`, `mine` and `names`; `ChatReplyPreview` gains
  `available` and `attachmentCount`; `ChatCapabilities` gains `reactionEmojis`. New copy keys
  `replyUnavailable` and `previewImages`.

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
