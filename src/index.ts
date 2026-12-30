/**
 * @cnlgaming-com/cnl-chat: native chat UI and transports shared by the cnlgaming storefront and
 * admin. Every component reads from `ChatProvider`; the transport decides which backend it talks to.
 */

export type { ChatAlertPreferences } from './chat-alert.util.ts';
export { ChatBox } from './chat-box.tsx';
export type { ChatBoxProps } from './chat-box.tsx';
export { ChatInbox } from './chat-inbox.tsx';
export type { ChatInboxProps } from './chat-inbox.tsx';
export { ChatLauncher } from './chat-launcher.tsx';
export { CHAT_EMBED_FRAME_CLASS, CHAT_FLOATING_PANEL_CLASS, CHAT_PANEL_BODY_CLASS } from './chat-layout.ts';
export { createMockChatTransport, MOCK_CHAT_CAPABILITIES } from './chat-mock.transport.ts';
export type { MockChatTransport, MockChatTransportOptions } from './chat-mock.transport.ts';
export { ChatProvider, useChat } from './chat-provider.tsx';
export type { ChatNotify, ChatProviderProps } from './chat-provider.tsx';
export type { ChatTemplate, ChatTemplateText } from './chat-template.ts';
export { CHAT_COPY, getMessagePreview, useChatText } from './chat-text.ts';
export type { ChatCopyKey, ChatText, ChatTextValues, ChatTranslate } from './chat-text.ts';
export type { ChatAppearance } from './chat-theme.ts';
export { ChatCancelledError, ChatTransportError, getFailureReason, isChatCancelled } from './chat-transport.error.ts';
export { CHAT_V2_AUDIENCE, CHAT_V2_OPERATIONS } from './chat-v2.operations.ts';
export type { ChatV2Audience } from './chat-v2.operations.ts';
export { CHAT_V2_CAPABILITIES, ChatV2Transport, createChatV2Transport, toChatV2Error } from './chat-v2.transport.ts';
export type { ChatV2ConversationInfo, ChatV2ConversationState, ChatV2MarkDoneResult, ChatV2MessageSummary, ChatV2TransportOptions } from './chat-v2.transport.ts';
export { ChatUnreadOrders } from './chat-unread-orders.tsx';
export type { ChatUnreadOrdersProps } from './chat-unread-orders.tsx';
export { ChatWindow } from './chat-window.tsx';
export type * from './chat.type.ts';
