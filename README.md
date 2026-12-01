# @cnlgaming-com/ssl-chat

The native chat that replaces TalkJS: the chat UI (React 19 + AntD 6 + Tailwind 4) and the
transport for the cnlgaming-be Chat v2 API. The storefront (`cnlgaming-fe`) uses it as a customer
and the admin app (`cnlgaming-admin`) as staff.

## Install

GitHub Packages needs a token to install, even for a public package. Create a GitHub personal
access token (classic) with `read:packages`, then add this `.npmrc` next to the app's
`package.json`:

```ini
@cnlgaming-com:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
```

```sh
export GITHUB_PACKAGES_TOKEN=<token>   # also set it as a CI secret
pnpm add @cnlgaming-com/ssl-chat
```

Peer dependencies the app already has: `react` and `react-dom` 19, `antd` 6, `@ant-design/icons` 6
and `graphql` 16.

### Tailwind

The components use Tailwind classes and the apps' colour tokens (`primary-dark`, `primary-extra`,
`primary-light`, `secondary`, `secondary-light`). Tell Tailwind to scan the package, from the app's
global CSS file:

```css
/* src/shared/style/global.css */
@source "../../../node_modules/@cnlgaming-com/ssl-chat/dist";
```

## Use

Create one transport per app and wrap the chat surfaces in `ChatProvider`. Components are client
components (`'use client'` is kept in the build), so they can be rendered from server components.

### Storefront (customer)

```tsx
import { ChatBox, ChatProvider, createChatV2Transport } from '@cnlgaming-com/ssl-chat';

const transport = createChatV2Transport({
    graphqlUrl: `${API}/graphql`,
    graphqlWsUrl: `${API_WS}/graphql`,
    apiOrigin: API,
    peerName: t('chat.support'), // shown for support when the backend has no name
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

<ChatProvider transport={transport} me={{ id: admin.id, name: admin.name }}>
    <ChatInbox openGeneral={false} />
</ChatProvider>
```

Staff mode loads the shared inbox (`chatV2Conversations`, newest 50) and keeps it live with
`chatV2Inbox`. Open a conversation from a link with `transport.openConversation({ conversationId })`.

### `ChatProvider` props

| Prop | Default | |
| :-- | :-- | :-- |
| `transport` | required | `createChatV2Transport(...)`, or `createMockChatTransport()` for previews and tests |
| `me` | required | The signed-in user, or `null` to show the login prompt |
| `translate` | English | `(key, values) => string \| undefined`. Return `undefined` to keep the English text in `CHAT_COPY` |
| `locale` | `en-US` | Dates and numbers |
| `notify` | AntD `message` | `{ error, success }` for short confirmations and errors |
| `loginPrompt` | Plain "log in" text | What a logged-out visitor sees |

### What Chat v2 supports today

Text, private images (JPEG, PNG, WebP), read marks, unread counts and live updates. Reply, edit,
delete, reactions, search, typing, presence, voice, location and files are hidden through
`transport.capabilities` until the backend adds them. The mock transport turns everything on.

Not built yet for staff: Follow, Mark done and personal notices. The inbox has no customer names
(the API doesn't return them), so pass `conversationTitle` if the app can name a conversation.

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

1. Bump `version` in `package.json` and add a line to `CHANGELOG.md`.
2. Commit, then tag and push: `git tag v0.2.0 && git push origin main v0.2.0`.
3. The `Check and publish` workflow tests, builds and publishes that version to GitHub Packages.

The first publish creates the package under the Cnlgaming-com organisation. To make it public, open
it under the organisation's **Packages** tab, then **Package settings → Change visibility**.
Installing still needs the token above.
