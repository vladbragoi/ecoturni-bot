/**
 * Channel-agnostic messaging protocol.
 * Any messaging bridge (WhatsApp Go whatsmeow, Telegram, Signal, Discord) implements this contract.
 */

export type ChannelName = "whatsapp" | "telegram" | (string & {});

export interface MediaAttachment {
  kind: "image" | "document" | "audio";
  mimeType: string;
  /** Base64-encoded binary payload (bounded size, e.g. <= 8 MB) */
  dataBase64: string;
  filename?: string;
}

export interface GroupParticipant {
  externalUserId: string;
  displayName: string;
  phoneOrHandle?: string;
  isBot?: boolean;
}

export interface IncomingMessageEvent {
  type: "message";
  channel: ChannelName;
  eventId: string;
  chatId: string;
  chatName?: string;
  isGroup: boolean;
  senderId: string;
  senderName: string;
  senderHandle?: string;
  text: string;
  isMentioningBot: boolean;
  isReplyToBot: boolean;
  replyToText?: string;
  mentionedUserIds?: string[];
  media?: MediaAttachment;
  timestampIso: string;
}

export interface GroupJoinedEvent {
  type: "group_joined";
  channel: ChannelName;
  eventId: string;
  chatId: string;
  chatName: string;
  participants: GroupParticipant[];
  timestampIso: string;
}

export interface ChatMigratedEvent {
  type: "chat_migrated";
  channel: ChannelName;
  eventId: string;
  oldChatId: string;
  newChatId: string;
  timestampIso: string;
}

export interface BridgeDisconnectedEvent {
  type: "bridge_disconnected";
  channel: ChannelName;
  eventId: string;
  reason?: string;
  timestampIso: string;
}

export type ChannelWebhookEvent =
  | IncomingMessageEvent
  | GroupJoinedEvent
  | ChatMigratedEvent
  | BridgeDisconnectedEvent;

export interface OutgoingMessage {
  chatId: string;
  text: string;
  replyToEventId?: string;
  mentionUserIds?: string[];
}

export interface ChannelAdapter {
  readonly channel: ChannelName;
  sendMessage(msg: OutgoingMessage): Promise<boolean>;
  sendDirectMessage(externalUserId: string, text: string): Promise<boolean>;
  fetchGroupParticipants(chatId: string): Promise<GroupParticipant[]>;
  sendTyping?(chatId: string): Promise<void>;
  sendMessageReturningId?(msg: OutgoingMessage): Promise<string | null>;
  editMessage?(chatId: string, messageId: string, text: string): Promise<boolean>;
}
