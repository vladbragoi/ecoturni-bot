/**
 * Native 100% Serverless Telegram Bot API Adapter.
 * Requires zero external bridge VM — runs directly inside Cloudflare Workers.
 */

import type {
  ChannelAdapter,
  ChannelWebhookEvent,
  GroupParticipant,
  MediaAttachment,
  OutgoingMessage,
} from "../types/channel.js";

const MAX_TELEGRAM_FILE_BYTES = 8 * 1024 * 1024;

export interface TelegramWebhookInfo {
  url: string;
  pendingUpdateCount: number;
  lastErrorMessage?: string;
}

export interface TelegramMediaRef {
  fileId: string;
  mimeType: string;
  filename?: string;
  kind: "image" | "document";
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function splitTelegramMessage(text: string, maxLen = 3900): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;
  const minBreak = Math.floor(maxLen * 0.4);

  while (remaining.length > maxLen) {
    const slice = remaining.slice(0, maxLen);
    let splitIdx = slice.lastIndexOf("\n\n");
    if (splitIdx < minBreak) splitIdx = slice.lastIndexOf("\n");
    if (splitIdx < minBreak) splitIdx = slice.lastIndexOf(" ");

    if (splitIdx >= minBreak) {
      chunks.push(remaining.slice(0, splitIdx).trimEnd());
      remaining = remaining.slice(splitIdx).replace(/^\n+|^ +/, "");
    } else {
      chunks.push(slice);
      remaining = remaining.slice(maxLen);
    }
  }

  if (remaining.trim().length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

import { normalizeChatMarkdown } from "../web/html.js";

export function normalizeTelegramMarkdown(text: string): string {
  return normalizeChatMarkdown(text);
}

export function escapeTelegramMarkdownTokens(text: string): string {
  return text.replace(
    /(https?:\/\/[^\s)]+|@[a-zA-Z0-9_]+)/g,
    (match) => match.replace(/(?<!\\)_/g, "\\_")
  );
}

export class TelegramAdapter implements ChannelAdapter {
  readonly channel = "telegram" as const;

  constructor(private readonly botToken: string) {}

  private async callTelegram(
    method: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    if (!this.botToken) return null;
    let resp: Response;
    try {
      resp = await fetch(
        `https://api.telegram.org/bot${this.botToken}/${method}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        }
      );
    } catch {
      console.error(
        JSON.stringify({
          message: "telegram_api_network_error",
          method,
        })
      );
      return null;
    }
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
    const normalized = normalizeTelegramMarkdown(msg.text);
    const chunks = splitTelegramMessage(normalized);
    const replyToMessageId =
      msg.replyToEventId && /^\d+$/.test(msg.replyToEventId)
        ? Number(msg.replyToEventId)
        : undefined;
    let allOk = true;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const replyFields =
        i === 0 && replyToMessageId !== undefined
          ? { reply_to_message_id: replyToMessageId, allow_sending_without_reply: true }
          : {};
      const previewFields = chunk.includes("/admin/login")
        ? { link_preview_options: { is_disabled: true } }
        : {};
      const res = await this.callTelegram("sendMessage", {
        chat_id: msg.chatId,
        text: escapeTelegramMarkdownTokens(chunk),
        parse_mode: "Markdown",
        ...replyFields,
        ...previewFields,
      });
      if (res?.ok) continue;

      const fallback = await this.callTelegram("sendMessage", {
        chat_id: msg.chatId,
        text: chunk,
        ...replyFields,
        ...previewFields,
      });
      if (!fallback?.ok) allOk = false;
    }
    return allOk;
  }

  async sendDirectMessage(externalUserId: string, text: string): Promise<boolean> {
    return this.sendMessage({ chatId: externalUserId, text });
  }

  async sendTypingAction(chatId: string): Promise<void> {
    await this.callTelegram("sendChatAction", {
      chat_id: chatId,
      action: "typing",
    });
  }

  async sendTyping(chatId: string): Promise<void> {
    await this.sendTypingAction(chatId);
  }

  async sendMessageReturningId(msg: OutgoingMessage): Promise<string | null> {
    const normalized = normalizeTelegramMarkdown(msg.text);
    const chunk = splitTelegramMessage(normalized)[0] ?? "";
    if (!chunk) return null;
    const replyToMessageId =
      msg.replyToEventId && /^\d+$/.test(msg.replyToEventId)
        ? Number(msg.replyToEventId)
        : undefined;
    const replyFields =
      replyToMessageId !== undefined
        ? { reply_to_message_id: replyToMessageId, allow_sending_without_reply: true }
        : {};
    const previewFields = chunk.includes("/admin/login")
      ? { link_preview_options: { is_disabled: true } }
      : {};

    let res = await this.callTelegram("sendMessage", {
      chat_id: msg.chatId,
      text: escapeTelegramMarkdownTokens(chunk),
      parse_mode: "Markdown",
      ...replyFields,
      ...previewFields,
    });
    if (!res?.ok) {
      res = await this.callTelegram("sendMessage", {
        chat_id: msg.chatId,
        text: chunk,
        ...replyFields,
        ...previewFields,
      });
    }
    if (!res?.ok || !res.result || typeof res.result !== "object") {
      return null;
    }
    const messageId = (res.result as Record<string, unknown>).message_id;
    return typeof messageId === "number" && Number.isFinite(messageId)
      ? String(messageId)
      : null;
  }

  async editMessage(
    chatId: string,
    messageId: string,
    text: string
  ): Promise<boolean> {
    if (!/^\d+$/.test(messageId)) return false;
    const normalized = normalizeTelegramMarkdown(text);
    const chunks = splitTelegramMessage(normalized);
    const firstChunk = chunks[0];
    if (!firstChunk) return false;
    const previewFields = firstChunk.includes("/admin/login")
      ? { link_preview_options: { is_disabled: true } }
      : {};

    let res = await this.callTelegram("editMessageText", {
      chat_id: chatId,
      message_id: Number(messageId),
      text: escapeTelegramMarkdownTokens(firstChunk),
      parse_mode: "Markdown",
      ...previewFields,
    });
    if (!res?.ok) {
      res = await this.callTelegram("editMessageText", {
        chat_id: chatId,
        message_id: Number(messageId),
        text: firstChunk,
        ...previewFields,
      });
    }
    if (!res?.ok) return false;

    for (let i = 1; i < chunks.length; i++) {
      await this.sendMessage({ chatId, text: chunks[i]! }).catch(() => false);
    }
    return true;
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

  async getBotDisplayName(): Promise<string | null> {
    const res = await this.callTelegram("getMe", {});
    if (!res?.ok || !res.result || typeof res.result !== "object") {
      return null;
    }
    const result = res.result as Record<string, unknown>;
    const firstName =
      typeof result.first_name === "string" ? result.first_name.trim() : "";
    return firstName || null;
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

  async downloadFile(ref: TelegramMediaRef): Promise<MediaAttachment | undefined> {
    const info = await this.callTelegram("getFile", { file_id: ref.fileId });
    if (!info?.ok || !info.result || typeof info.result !== "object") {
      console.error(
        JSON.stringify({ message: "telegram_getfile_failed", fileId: ref.fileId })
      );
      return undefined;
    }
    const result = info.result as Record<string, unknown>;
    const filePath = typeof result.file_path === "string" ? result.file_path : "";
    const fileSize = result.file_size;
    if (
      !filePath ||
      filePath.includes("..") ||
      !/^[a-zA-Z0-9._/-]+$/.test(filePath)
    ) {
      console.error(
        JSON.stringify({ message: "telegram_getfile_invalid_path", fileId: ref.fileId })
      );
      return undefined;
    }
    if (typeof fileSize === "number" && fileSize > MAX_TELEGRAM_FILE_BYTES) {
      console.warn(
        JSON.stringify({
          message: "telegram_file_too_large",
          fileId: ref.fileId,
          fileSize,
        })
      );
      return undefined;
    }

    let resp: Response;
    try {
      resp = await fetch(
        `https://api.telegram.org/file/bot${this.botToken}/${filePath}`,
        { signal: AbortSignal.timeout(15_000) }
      );
    } catch {
      console.error(
        JSON.stringify({
          message: "telegram_file_download_network_error",
          fileId: ref.fileId,
        })
      );
      return undefined;
    }
    if (!resp.ok) {
      console.error(
        JSON.stringify({
          message: "telegram_file_download_error",
          status: resp.status,
          fileId: ref.fileId,
        })
      );
      return undefined;
    }

    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength > MAX_TELEGRAM_FILE_BYTES) {
      console.warn(
        JSON.stringify({
          message: "telegram_file_too_large_after_download",
          fileId: ref.fileId,
          bytes: buf.byteLength,
        })
      );
      return undefined;
    }

    return {
      kind: ref.kind,
      mimeType: ref.mimeType,
      dataBase64: uint8ArrayToBase64(buf),
      filename: ref.filename,
    };
  }
}

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    caption?: string;
    chat: { id: number; type: string; title?: string };
    from?: { id: number; first_name: string; last_name?: string; username?: string; is_bot?: boolean };
    reply_to_message?: {
      from?: { is_bot?: boolean };
      text?: string;
      caption?: string;
      photo?: Array<{ file_id: string; file_size?: number; width?: number; height?: number }>;
      document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    };
    new_chat_members?: Array<{ id: number; first_name: string; is_bot?: boolean }>;
    photo?: Array<{ file_id: string; file_size?: number; width?: number; height?: number }>;
    document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    migrate_to_chat_id?: number;
  };
  my_chat_member?: {
    chat: { id: number; type: string; title?: string };
    from?: { id: number; first_name: string; last_name?: string; username?: string; is_bot?: boolean };
    date: number;
    old_chat_member?: { status: string };
    new_chat_member?: { status: string; user?: { is_bot?: boolean } };
  };
}

function extractMediaFromMessage(msg: {
  photo?: Array<{ file_id: string; file_size?: number; width?: number; height?: number }>;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
}): TelegramMediaRef | null {
  if (msg.document?.file_id) {
    const mime = (msg.document.mime_type ?? "").toLowerCase();
    const fname = msg.document.file_name ?? "";
    if (mime === "application/pdf" || fname.toLowerCase().endsWith(".pdf")) {
      return {
        fileId: msg.document.file_id,
        mimeType: "application/pdf",
        filename: msg.document.file_name,
        kind: "document",
      };
    }
    if (mime.startsWith("image/")) {
      return {
        fileId: msg.document.file_id,
        mimeType: mime,
        filename: msg.document.file_name,
        kind: "image",
      };
    }
  }

  if (msg.photo && msg.photo.length > 0) {
    const best = msg.photo[msg.photo.length - 1]!;
    return {
      fileId: best.file_id,
      mimeType: "image/jpeg",
      filename: "photo.jpg",
      kind: "image",
    };
  }

  return null;
}

export function extractTelegramMediaRef(update: TelegramUpdate): TelegramMediaRef | null {
  const msg = update.message;
  if (!msg) return null;

  return (
    extractMediaFromMessage(msg) ??
    (msg.reply_to_message ? extractMediaFromMessage(msg.reply_to_message) : null)
  );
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
  if (msg && typeof msg.migrate_to_chat_id === "number") {
    return {
      type: "chat_migrated",
      channel: "telegram",
      eventId: String(msg.message_id),
      oldChatId: String(msg.chat.id),
      newChatId: String(msg.migrate_to_chat_id),
      timestampIso: new Date(msg.date * 1000).toISOString(),
    };
  }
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

  const escapedBotName = botUsername
    ? botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    : null;
  const isMentioningBot = Boolean(
    escapedBotName &&
      new RegExp(`(?:^|\\s|\\/[a-zA-Z0-9_]+)@${escapedBotName}(?=\\b|$)`, "i").test(text)
  );
  const isReplyToBot = Boolean(msg.reply_to_message?.from?.is_bot);
  const rawReplyText = (
    msg.reply_to_message?.text ??
    msg.reply_to_message?.caption ??
    ""
  ).trim();

  let cleanText = text;
  if (isMentioningBot && botUsername) {
    const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const startsWithMention = new RegExp(`^\\s*@${escaped}\\b`, "i").test(text);
    cleanText = text
      .replace(new RegExp(`@${escaped}\\b`, "gi"), "")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
    if (startsWithMention) {
      cleanText = cleanText.replace(/^[,;:\-]+\s*/, "").trim();
    }
  }

  let replyToText: string | undefined = rawReplyText || undefined;
  if (!cleanText && rawReplyText && !isReplyToBot) {
    cleanText = rawReplyText;
    replyToText = undefined;
  }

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
    text: cleanText,
    isMentioningBot,
    isReplyToBot,
    replyToText,
    timestampIso: new Date(msg.date * 1000).toISOString(),
  };
}
