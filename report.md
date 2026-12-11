# M4 Client Support Report (`@cnlgaming-com/cnl-chat` v0.6.0)

## Changes
- `src/chat.type.ts`, `src/chat-text.ts`, `src/chat-v2.operations.ts`: Added `LEGACY_FILE` attachment fields (`kind`, `fileName`, `available`), `GET_STAFF_CONVERSATION` (`chatV2StaffConversation`), `search` on `GET_CONVERSATIONS`, `migrating` failure/connection status, and copy keys.
- `src/chat-v2.transport.ts`, `src/chat-mock.transport.ts`: Mapped `LEGACY_FILE` in `toMessage`, mapped `CHAT_MIGRATING` to `migrating` in `toChatV2Error`, replaced `findOrderConversation` with `chatV2StaffConversation` (`ORDER` / `GENERAL`), added `listConversations({ search })`.
- `src/chat-message-content.tsx`, `src/chat-message-bubble.tsx`, `src/chat-provider.tsx`, `src/chat-box.tsx`, `src/chat-inbox.tsx`: Rendered available/unavailable `LEGACY_FILE` chips (never as inline `<img>`) and mixed attachments; surfaced `migrating` copy with retry; added staff inbox search input with clear.
- `package.json`, `CHANGELOG.md`: Bumped version to `0.6.0` and added changelog entry.
- `src/chat-v2.transport.test.ts`, `src/chat-box.test.tsx`, `src/chat-inbox.test.tsx`: Added/updated vitest coverage.

## Exported API Changes (all additive)
- `ChatConnectionStatus` (`src/chat.type.ts`): added `'migrating'`.
- `ChatFailureReason` (`src/chat.type.ts`): added `'migrating'`.
- `ChatAttachment` (`src/chat.type.ts`): added optional `kind?: 'image' | 'file'` and `available?: boolean`.
- `ChatOpenParams` (`src/chat.type.ts`): added optional `customerId?: string`.
- `ChatTransport.listConversations` (`src/chat.type.ts`): `(params?: { search?: string }) => Promise<ChatConversation[]>`.
- `ChatBoxProps` (`src/chat-box.tsx`): added optional `customerId?: string`.
- `CHAT_COPY` / `ChatCopyKey` (`src/chat-text.ts`): added `chatMigrating`, `conversationSearchStaff`, `failureMigrating`, `fileUnavailable`.
- `src/chat-v2.operations.ts`: added `ChatV2AttachmentKind`, `ChatV2StaffConversationInput`, `GET_STAFF_CONVERSATION` (in `CHAT_V2_OPERATIONS`); optional `kind`, `fileName`, `available` on `ChatV2Attachment`; optional `search` on `GET_CONVERSATIONS`.

## Tests Added
- `src/chat-v2.transport.test.ts`: `maps available LEGACY_FILE attachments as download-only file items`, `keeps unavailable LEGACY_FILE attachments and falls back when fileName or byteSize is null`, `maps messages mixing images and LEGACY_FILE attachments without dropping either`, `opens an Order chat via chatV2StaffConversation without scanning the inbox`, `opens a customer general chat via chatV2StaffConversation with channel GENERAL`, `says a chat has not started when chatV2StaffConversation returns null`, `passes trimmed search to chatV2Conversations and skips search when empty or whitespace`, `CHAT_MIGRATING` case in `toChatV2Error`.
- `src/chat-box.test.tsx`: `shows migrating copy and retries when connect fails with migrating`, `shows migrating copy and retries when openConversation fails with migrating`, `shows migrating copy when sendMessage fails with migrating`, `renders available LEGACY_FILE chip as a download link with no inline img`, `renders unavailable LEGACY_FILE chip as non-link "File no longer available" with fileName`, `renders mixed image and LEGACY_FILE attachments together without rendering legacy file as img`.
- `src/chat-inbox.test.tsx`: `shows migrating copy and retries when connect fails with migrating`, `calls listConversations with the staff search query on submit and restores on clear`, `ignores whitespace-only search input in staff mode`.

## Checks & Choices
- `pnpm typecheck` and `pnpm test`: **not run** (`pnpm` and `node` are blocked by the sandbox: `operation not permitted: pnpm` / `node not found`).
- Search length (>254 chars): `listConversations` trims and slices `search` to 254 chars client-side so long pastes do not trigger `INVALID_INPUT`.
- Staff search trigger: `ChatInbox` triggers server search when `openGeneral === false` on Enter or after a 300ms debounce; clearing resets `searchResults` to `null` and restores the normal inbox.
- What is left: Run `pnpm typecheck`, `pnpm test`, and `pnpm build` outside the sandbox before tagging `v0.6.0`.
