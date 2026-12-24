/**
 * Native 100% Serverless Telegram Bot API Adapter.
 * Requires zero external bridge VM — runs directly inside Cloudflare Workers.
 */

import type {
  ChannelAdapter,
  ChannelWebhookEvent,
  GroupParticipant,
  OutgoingMessage,
} from "../types/channel.js";

export class TelegramAdapter implements ChannelAdapter {
  readonly channel = "telegram" as const;

  constructor(private readonly botToken: string) {}

  private async callTelegram(
    method: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    if (!this.botToken) return null;
    const resp = await fetch(
      `https://api.telegram.org/bot${this.botToken}/${method}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }
    );
    if (!resp.ok) {
      const err = await resp.text();
      console.error(
        JSON.stringify({
          message: "telegram_api_error",
          method,
          status: resp.status,
          body: err.slice(0, 200),
        })
      );
      return null;
    }
    return (await resp.json()) as Record<string, unknown>;
  }

  async sendMessage(msg: OutgoingMessage): Promise<boolean> {
    const res = await this.callTelegram("sendMessage", {
      chat_id: msg.chatId,
      text: msg.text,
      parse_mode: "Markdown",
    });
    return Boolean(res?.ok);
  }

  async sendDirectMessage(externalUserId: string, text: string): Promise<boolean> {
    return this.sendMessage({ chatId: externalUserId, text });
  }

  async fetchGroupParticipants(_chatId: string): Promise<GroupParticipant[]> {
    // Telegram Bot API restricts listing all non-admin members; members register via group replies/DMs
    return [];
  }
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    caption?: string;
    chat: { id: number; type: string; title?: string };
    from?: { id: number; first_name: string; last_name?: string; username?: string; is_bot?: boolean };
    reply_to_message?: { from?: { is_bot?: boolean } };
    new_chat_members?: Array<{ id: number; first_name: string; is_bot?: boolean }>;
  };
}

export function parseTelegramUpdate(
  update: TelegramUpdate,
  botUsername?: string
): ChannelWebhookEvent | null {
  const msg = update.message;
  if (!msg || !msg.from || msg.from.is_bot) return null;

  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
  const text = (msg.text ?? msg.caption ?? "").trim();
  const displayName = [msg.from.first_name, msg.from.last_name]
    .filter(Boolean)
    .join(" ");

  if (isGroup && msg.new_chat_members?.some((m) => m.is_bot)) {
    return {
      type: "group_joined",
      channel: "telegram",
      eventId: String(update.update_id),
      chatId: String(msg.chat.id),
      chatName: msg.chat.title ?? "Condominio",
      participants: [
        {
          externalUserId: String(msg.from.id),
          displayName,
          phoneOrHandle: msg.from.username,
        },
      ],
      timestampIso: new Date(msg.date * 1000).toISOString(),
    };
  }

  const mentionTag = botUsername ? `@${botUsername.toLowerCase()}` : null;
  const isMentioningBot = Boolean(
    mentionTag && text.toLowerCase().includes(mentionTag)
  );
  const isReplyToBot = Boolean(msg.reply_to_message?.from?.is_bot);

  return {
    type: "message",
    channel: "telegram",
    eventId: String(msg.message_id),
    chatId: String(msg.chat.id),
    chatName: msg.chat.title,
    isGroup,
    senderId: String(msg.from.id),
    senderName: displayName,
    senderHandle: msg.from.username,
    text,
    isMentioningBot,
    isReplyToBot,
    timestampIso: new Date(msg.date * 1000).toISOString(),
  };
}
