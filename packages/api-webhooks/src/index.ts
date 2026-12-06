import {
  emberOrigin, isEmberId, redactEmberCredentials, type EmberRoom,
} from "@allenlabs/adapter-ember";
import { ChatError } from "@allenlabs/chat-contracts";
import type { ChatEvent } from "@allenlabs/mcp-events";

export interface EmberWebhookConfig {
  baseUrl: string;
  rooms: EmberRoom[];
  botId: string;
  /** Explicit Ember user IDs allowed to trigger this private integration. */
  allowedAuthorIds: string[];
  /** Callback time is observed by the gateway; Ember supplies no source timestamp. */
  now?: Date;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const malformed = () => new ChatError("invalid_arguments", "Invalid webhook payload");
const refused = () => new ChatError("permission_denied", "Ember callback does not match configured access", 403);

/**
 * Pure normalization of Ember's outgoing Campfire-shaped message callback.
 * The caller MUST authenticate the receiving hook URL first. Only explicitly
 * allowed authors pass. The derived token is structurally checked, not HMAC-verified here.
 * webhookKey optionally pins the exact room-scoped capability.
 */
export async function parseEmberWebhook(payload: unknown, config: EmberWebhookConfig): Promise<ChatEvent | null> {
  const origin = emberOrigin(config.baseUrl);
  if (!isEmberId(config.botId) || !Array.isArray(config.rooms) ||
    !Array.isArray(config.allowedAuthorIds) || config.allowedAuthorIds.length === 0 ||
    !config.allowedAuthorIds.every(isEmberId)) throw malformed();
  if (!record(payload)) throw malformed();
  if (payload.type !== undefined) {
    if (typeof payload.type !== "string") throw malformed();
    return null; // block_actions and future non-message events are not chat messages.
  }
  const { user, room, message } = payload;
  if (!record(user) || !isEmberId(user.id) || typeof user.name !== "string" ||
    !record(room) || !isEmberId(room.id) || !(room.name === null || typeof room.name === "string") ||
    typeof room.path !== "string" || !record(message) || !isEmberId(message.id) ||
    !record(message.body) || typeof message.body.plain !== "string" ||
    message.body.plain.length > 40_000 || !(message.body.html === null || typeof message.body.html === "string")) throw malformed();
  const configured = config.rooms.find((candidate) => candidate.id === room.id);
  if (!configured) throw refused();
  // IDs need no percent encoding; reject alternate URL/query encodings outright.
  const path = /^\/rooms\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,130})\/messages(?:\?thread=([A-Za-z0-9_-]{1,64}))?$/.exec(room.path);
  const prefix = config.botId + "-";
  if (!path || path[1] !== room.id || !path[2]!.startsWith(prefix) ||
    !/^[a-f0-9]{32}$/.test(path[2]!.slice(prefix.length))) throw refused();
  const key = path[2]!;
  if (configured.webhookKey !== undefined && !sameKey(configured.webhookKey, key)) throw refused();
  const threadId = path[3];
  const permalink = "/rooms/" + room.id + (threadId ? "/threads/" + threadId : "") + "/@" + message.id;
  if (message.path !== permalink) throw malformed();
  if (user.id === config.botId || !config.allowedAuthorIds.includes(user.id)) return null;
  const now = config.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw malformed();
  const keys = [key, ...config.rooms.flatMap((entry) => [entry.key, ...(entry.webhookKey ? [entry.webhookKey] : [])])];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(["ember", room.id, message.id])));
  return {
    eventId: "ember_" + [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
    name: "chat.message.created",
    timestamp: now.toISOString(),
    data: {
      provider: "ember", conversation_id: room.id, message_id: message.id, author_id: user.id,
      text: redactEmberCredentials(message.body.plain, keys), permalink: origin + permalink,
      ...(threadId ? { thread_id: threadId } : {}),
    },
  };
}

function sameKey(a: string, b: string): boolean {
  let different = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) different |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return different === 0;
}

function knownFields(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw malformed();
}

function list(value: unknown, maximum: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maximum) throw malformed();
  return value;
}

function plain(value: unknown): string {
  if (typeof value !== "string" || value.length > 10_000) throw malformed();
  return value;
}

function textObject(value: unknown): string {
  if (!record(value) || !["plain_text", "mrkdwn"].includes(String(value.type))) throw malformed();
  knownFields(value, ["type", "text", "emoji", "verbatim"]);
  return plain(value.text);
}

function blockText(value: unknown): string[] {
  if (!record(value)) throw malformed();
  switch (value.type) {
    case "divider":
      knownFields(value, ["type", "block_id"]);
      return [];
    case "header":
      knownFields(value, ["type", "text", "block_id"]);
      return [textObject(value.text)];
    case "markdown":
      knownFields(value, ["type", "text", "block_id"]);
      return [plain(value.text)];
    case "section": {
      knownFields(value, ["type", "text", "fields", "block_id"]);
      const fields = list(value.fields, 10).map(textObject);
      if (value.text === undefined && fields.length === 0) throw malformed();
      return [...(value.text !== undefined ? [textObject(value.text)] : []), ...fields];
    }
    case "context":
      knownFields(value, ["type", "elements", "block_id"]);
      return list(value.elements, 10).map(textObject);
    default:
      throw malformed(); // Never silently drop a card, action or unknown block.
  }
}

function attachmentText(value: unknown): string[] {
  if (!record(value)) throw malformed();
  if (value.fallback !== undefined && plain(value.fallback).trim()) return [plain(value.fallback)];
  knownFields(value, ["fallback", "pretext", "author_name", "title", "text", "fields", "footer", "color", "mrkdwn_in"]);
  const before = ["pretext", "author_name", "title", "text"].flatMap((key) => value[key] !== undefined ? [plain(value[key])] : []);
  const fields = list(value.fields, 100).map((field) => {
    if (!record(field)) throw malformed();
    knownFields(field, ["title", "value", "short"]);
    const title = field.title === undefined ? "" : plain(field.title);
    return (title ? title + ": " : "") + plain(field.value);
  });
  return [...before, ...fields, ...(value.footer !== undefined ? [plain(value.footer)] : [])];
}

/**
 * Limited Slack incoming-webhook text conversion. A nonempty top-level text is
 * the explicit complete fallback for richer content; otherwise every block or
 * attachment must have a supported textual representation. No rendering or URL
 * fetching occurs. thread_ts must be the destination backend's message ID;
 * this gateway does not translate Slack timestamps into Ember IDs.
 */
export function parseSlackWebhook(payload: unknown): { text: string; threadId?: string } {
  if (!record(payload)) throw malformed();
  knownFields(payload, ["text", "blocks", "attachments", "thread_ts", "mrkdwn", "unfurl_links", "unfurl_media"]);
  for (const key of ["mrkdwn", "unfurl_links", "unfurl_media"]) {
    if (payload[key] !== undefined && typeof payload[key] !== "boolean") throw malformed();
  }
  if (payload.thread_ts !== undefined && (typeof payload.thread_ts !== "string" ||
    !payload.thread_ts.trim() || payload.thread_ts.length > 128 ||
    /[\u0000-\u001f\u007f-\u009f]/.test(payload.thread_ts))) throw malformed();
  const fallback = payload.text === undefined ? undefined : plain(payload.text);
  const blocks = list(payload.blocks, 50);
  const attachments = list(payload.attachments, 100);
  const text = fallback?.trim() ? fallback : [
    ...blocks.flatMap(blockText), ...attachments.flatMap(attachmentText),
  ].map((part) => part.trim()).filter(Boolean).join("\n");
  if (!text.trim() || text.length > 10_000) throw malformed();
  return { text, ...(payload.thread_ts !== undefined ? { threadId: payload.thread_ts } : {}) };
}
