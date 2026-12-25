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

export interface TelegramWebhookInfo {
  url: string;
  pendingUpdateCount: number;
  lastErrorMessage?: string;
}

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
    if (res?.ok) return true;

    const fallback = await this.callTelegram("sendMessage", {
      chat_id: msg.chatId,
      text: msg.text,
    });
    return Boolean(fallback?.ok);
  }

  async sendDirectMessage(externalUserId: string, text: string): Promise<boolean> {
    return this.sendMessage({ chatId: externalUserId, text });
  }

  async fetchGroupParticipants(_chatId: string): Promise<GroupParticipant[]> {
    // Telegram Bot API restricts listing all non-admin members; members register via group replies/DMs
    return [];
  }

  async getWebhookInfo(): Promise<TelegramWebhookInfo | null> {
    const res = await this.callTelegram("getWebhookInfo", {});
    if (!res?.ok || !res.result || typeof res.result !== "object") {
      return null;
    }
    const result = res.result as Record<string, unknown>;
    return {
      url: typeof result.url === "string" ? result.url : "",
      pendingUpdateCount:
        typeof result.pending_update_count === "number"
          ? result.pending_update_count
          : 0,
      lastErrorMessage:
        typeof result.last_error_message === "string"
          ? result.last_error_message
          : undefined,
    };
  }

  async setWebhook(
    url: string,
    secretToken: string
  ): Promise<{ ok: boolean; description?: string }> {
    const res = await this.callTelegram("setWebhook", {
      url,
      secret_token: secretToken,
      allowed_updates: ["message", "my_chat_member"],
    });
    if (!res) return { ok: false };
    return {
      ok: Boolean(res.ok),
      description:
        typeof res.description === "string" ? res.description : undefined,
    };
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
  my_chat_member?: {
    chat: { id: number; type: string; title?: string };
    from?: { id: number; first_name: string; last_name?: string; username?: string; is_bot?: boolean };
    date: number;
    old_chat_member?: { status: string };
    new_chat_member?: { status: string; user?: { is_bot?: boolean } };
  };
}

export function parseTelegramUpdate(
  update: TelegramUpdate,
  botUsername?: string
): ChannelWebhookEvent | null {
  if (update.my_chat_member) {
    const mcm = update.my_chat_member;
    const isGroup = mcm.chat.type === "group" || mcm.chat.type === "supergroup";
    const oldStatus = mcm.old_chat_member?.status;
    const newStatus = mcm.new_chat_member?.status;
    const joined =
      (newStatus === "member" || newStatus === "administrator") &&
      (oldStatus === "left" || oldStatus === "kicked");
    if (isGroup && joined) {
      const participants: GroupParticipant[] = [];
      if (mcm.from && !mcm.from.is_bot) {
        participants.push({
          externalUserId: String(mcm.from.id),
          displayName: [mcm.from.first_name, mcm.from.last_name]
            .filter(Boolean)
            .join(" "),
          phoneOrHandle: mcm.from.username,
        });
      }
      return {
        type: "group_joined",
        channel: "telegram",
        eventId: String(update.update_id),
        chatId: String(mcm.chat.id),
        chatName: mcm.chat.title ?? "Condominio",
        participants,
        timestampIso: new Date(mcm.date * 1000).toISOString(),
      };
    }
    return null;
  }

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
