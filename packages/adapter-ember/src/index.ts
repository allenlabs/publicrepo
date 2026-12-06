import {
  ChatError,
  pageLimit,
  type ChatBackend,
  type ChatMessage,
  type Conversation,
  type ConversationKind,
  type HistoryOptions,
  type ListOptions,
  type Page,
  type PostMessageInput,
  type Principal,
} from "@allenlabs/chat-contracts";

export interface EmberRoom {
  id: string;
  name: string;
  key: string;
  kind?: ConversationKind;
  /** Optional exact outgoing callback capability, distinct from the master key. */
  webhookKey?: string;
}

export interface EmberOptions {
  baseUrl: string;
  rooms: EmberRoom[];
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_MARKDOWN_LENGTH = 12_000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const KEY = /^[A-Za-z0-9_-]{1,200}$/;

export const isEmberId = (value: unknown): value is string =>
  typeof value === "string" && ID.test(value);

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = () => new ChatError("invalid_arguments", "Invalid Ember configuration or identifier");
const badResponse = () => new ChatError("backend_error", "Invalid Ember response", 502);

/** Accept only a configured origin, never credentials, query strings or a base path. */
export function emberOrigin(baseUrl: string): string {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw invalid(); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username || url.password || url.search || url.hash || url.pathname !== "/"
  ) throw invalid();
  return url.origin;
}

/** Never return bot capabilities through model-visible content, including quoted URLs. */
export function redactEmberCredentials(text: string, keys: readonly string[]): string {
  let safe = text.replace(/(\/rooms\/[^/\s?#<>]+\/)[^/\s?#<>]+(\/(?:messages|slack)\b)/g, "$1[redacted]$2");
  const secrets = new Set(keys.flatMap((key) => {
    const split = key.lastIndexOf("-");
    return split < 0 ? [key] : [key, key.slice(split + 1)];
  }).filter(Boolean));
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) safe = safe.replaceAll(secret, "[redacted]");
  return safe;
}

function permalink(address: unknown, origin: string, roomId: string): { id: string; threadId?: string } {
  if (typeof address !== "string" || address.length > 2048) throw badResponse();
  let url: URL;
  try { url = new URL(address, origin); } catch { throw badResponse(); }
  const match = /^\/rooms\/([A-Za-z0-9_-]{1,64})\/(?:threads\/([A-Za-z0-9_-]{1,64})\/)?@([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
  if (url.origin !== origin || url.username || url.password || url.hash || url.search || !match || match[1] !== roomId) throw badResponse();
  return { id: match[3]!, ...(match[2] ? { threadId: match[2] } : {}) };
}

async function boundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get("Content-Length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_RESPONSE_BYTES)) throw badResponse();
  const reader = response.body?.getReader();
  if (!reader) throw badResponse();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw badResponse();
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Ember's room-scoped bot API, verified at v0.6.1 / upstream 74cb861.
 * Threads expose their root and newest 40 replies, without older-reply pagination.
 * Sends have no upstream idempotency contract and are never retried automatically.
 */
export class EmberBackend implements ChatBackend {
  readonly id = "ember";
  readonly capabilities = {
    threads: true, edits: false, reactions: false, attachments: false, realtime: false,
  } as const;
  private readonly origin: string;
  private readonly fetcher: typeof fetch;
  private readonly rooms: EmberRoom[];
  private readonly timeoutMs: number;
  private readonly keys: string[];

  constructor(options: EmberOptions) {
    this.origin = emberOrigin(options.baseUrl);
    if (!Array.isArray(options.rooms) || options.rooms.some((r) =>
      !record(r) || !isEmberId(r.id) || typeof r.name !== "string" || !r.name.trim() ||
      typeof r.key !== "string" || !KEY.test(r.key) ||
      (r.webhookKey !== undefined && (typeof r.webhookKey !== "string" || !KEY.test(r.webhookKey))) ||
      (r.kind !== undefined && !["channel", "private", "direct"].includes(r.kind))
    ) || new Set(options.rooms.map((r) => r.id)).size !== options.rooms.length) throw invalid();
    const timeout = options.timeoutMs ?? 15_000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) throw invalid();
    this.timeoutMs = timeout;
    // workerd's native fetch requires its global receiver, not an EmberBackend.
    this.fetcher = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
    this.rooms = options.rooms.map((room) => ({ ...room }));
    this.keys = this.rooms.flatMap((room) => [room.key, ...(room.webhookKey ? [room.webhookKey] : [])]);
  }

  private room(id: string): EmberRoom {
    const room = this.rooms.find((r) => r.id === id);
    if (!room) throw new ChatError("not_found", "Ember room is not configured", 404);
    return room;
  }

  private endpoint(room: EmberRoom): string {
    return this.origin + "/rooms/" + encodeURIComponent(room.id) + "/" + encodeURIComponent(room.key) + "/messages";
  }

  private async request<T>(url: string, init: RequestInit, read: (response: Response) => Promise<T>): Promise<T> {
    const writing = init.method === "POST";
    const failure = () => new ChatError("backend_error", writing
      ? "Ember send result is unknown; check history before retrying"
      : "Ember history request failed", 502);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure()); }, this.timeoutMs);
    });
    const work = async () => {
      // workerd supports manual/follow; status validation below refuses every redirect.
      const response = await this.fetcher(url, { ...init, redirect: "manual", signal: controller.signal });
      try {
        if (response.status === 401 || response.status === 403) throw new ChatError("unauthorized", "Ember bot key was rejected", 401);
        if (response.status === 404) throw new ChatError("not_found", "Ember room or message is unavailable", 404);
        if (response.status === 413 || response.status === 422) throw new ChatError("invalid_arguments", "Ember rejected the message", 422);
        if (response.status !== (writing ? 201 : 200)) throw failure();
        return await read(response);
      } finally {
        if (!response.body?.locked) void response.body?.cancel().catch(() => {});
      }
    };
    try {
      return await Promise.race([work(), deadline]);
    } catch (error) {
      // Fetch and JSON errors can include credentials or upstream content. Never copy them.
      if (error instanceof ChatError) throw error;
      throw failure();
    } finally {
      clearTimeout(timer!);
    }
  }

  private convert(value: unknown, room: EmberRoom, threadId?: string): ChatMessage {
    if (!record(value) || !isEmberId(value.id) || !record(value.creator) || !isEmberId(value.creator.id) ||
      !record(value.room) || value.room.id !== room.id || !record(value.body) ||
      typeof value.body.plain_text !== "string" || value.body.plain_text.length > 40_000 ||
      (typeof value.created_at !== "string" && typeof value.created_at !== "number")) throw badResponse();
    const n = Number(value.created_at);
    const time = Number.isFinite(n) && String(value.created_at).trim() !== ""
      ? new Date(n < 1e11 ? n * 1000 : n)
      : new Date(value.created_at);
    if (!Number.isFinite(time.getTime())) throw badResponse();
    const link = value.url === undefined ? undefined : permalink(value.url, this.origin, room.id);
    if (link && (link.id !== value.id || (threadId !== undefined &&
      (value.id === threadId ? link.threadId !== undefined : link.threadId !== threadId)))) throw badResponse();
    const parent = threadId !== undefined ? (value.id === threadId ? undefined : threadId) : link?.threadId;
    return {
      id: value.id, conversationId: room.id, authorId: value.creator.id,
      text: redactEmberCredentials(value.body.plain_text, this.keys), createdAt: time.toISOString(),
      ...(parent ? { threadId: parent } : {}),
    };
  }

  private nextCursor(header: string | null, room: EmberRoom): string | undefined {
    if (!header) return undefined;
    if (header.length > 4096) throw badResponse();
    const matches = [...header.matchAll(/<([^>]+)>;\s*rel="next"/g)];
    if (matches.length === 0) return undefined;
    if (matches.length !== 1) throw badResponse();
    let url: URL;
    try { url = new URL(matches[0]![1]!, this.origin); } catch { throw badResponse(); }
    const cursor = url.searchParams.get("before");
    if (!isEmberId(cursor) || url.href !== this.endpoint(room) + "?before=" + encodeURIComponent(cursor)) throw badResponse();
    return cursor;
  }

  async listConversations(_principal: Principal, options: ListOptions = {}): Promise<Page<Conversation>> {
    const limit = pageLimit(options.limit);
    const offset = Number(options.cursor ?? "0");
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) throw invalid();
    return {
      items: this.rooms.slice(offset, offset + limit).map((r) => ({ id: r.id, name: r.name, kind: r.kind ?? "channel" })),
      ...(this.rooms.length > offset + limit ? { nextCursor: String(offset + limit) } : {}),
    };
  }

  async listMessages(_principal: Principal, conversationId: string, options: HistoryOptions = {}): Promise<Page<ChatMessage>> {
    const room = this.room(conversationId);
    const limit = pageLimit(options.limit);
    if (options.threadId !== undefined && !isEmberId(options.threadId)) throw invalid();
    if (options.cursor !== undefined && !isEmberId(options.cursor)) throw invalid();
    if (options.threadId !== undefined && options.cursor !== undefined) {
      throw new ChatError("unsupported", "Ember exposes only the newest thread replies, without a pagination cursor", 501);
    }
    const query = options.threadId !== undefined ? "?thread=" + options.threadId
      : options.cursor !== undefined ? "?before=" + options.cursor : "";
    return this.request(this.endpoint(room) + query, { method: "GET" }, async (response) => {
      const body = await boundedJson(response);
      if (!Array.isArray(body) || body.length > (options.threadId ? 41 : 40)) throw badResponse();
      const messages = body.map((value) => this.convert(value, room, options.threadId));
      if (new Set(messages.map((message) => message.id)).size !== messages.length) throw badResponse();
      if (options.threadId !== undefined) {
        const root = messages.find((message) => message.id === options.threadId);
        const replies = messages.filter((message) => message.id !== options.threadId);
        // Upstream omits a deleted root. Preserve it when present; do not invent older pages.
        const selected = root ? [root, ...(limit > 1 ? replies.slice(-(limit - 1)) : [])] : replies.slice(-limit);
        return { items: selected };
      }
      const upstreamNext = this.nextCursor(response.headers.get("Link"), room);
      const selected = messages.slice(-limit);
      const nextCursor = messages.length > limit ? selected[0]?.id : upstreamNext;
      return { items: selected, ...(nextCursor ? { nextCursor } : {}) };
    });
  }

  async postMessage(_principal: Principal, input: PostMessageInput): Promise<ChatMessage> {
    const room = this.room(input.conversationId);
    if (input.idempotencyKey !== undefined) throw new ChatError("unsupported", "Ember does not support idempotent message creation", 501);
    if (typeof input.text !== "string" || !input.text.trim() || input.text.length > MAX_MARKDOWN_LENGTH ||
      (input.threadId !== undefined && !isEmberId(input.threadId))) throw invalid();
    const query = input.threadId !== undefined ? "?thread=" + input.threadId : "";
    return this.request(this.endpoint(room) + query, {
      method: "POST", headers: { "Content-Type": "text/markdown; charset=utf-8" }, body: input.text,
    }, async (response) => {
      // A successful create has no JSON body; the Location header is its only id.
      const created = permalink(response.headers.get("Location"), this.origin, room.id);
      if (created.threadId !== input.threadId) throw badResponse();
      const botId = /^([A-Za-z0-9_-]+)-(?:[A-Za-z0-9]{12}|[a-f0-9]{32})$/.exec(room.key)?.[1] ?? "ember-bot";
      return {
        id: created.id, conversationId: room.id, authorId: botId,
        text: redactEmberCredentials(input.text, this.keys), createdAt: new Date().toISOString(),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      };
    });
  }
}
