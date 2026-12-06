import { DurableObject } from "cloudflare:workers";
import { ChatError, type ChatMessage, type PostMessageInput } from "@allenlabs/chat-contracts";
import {
  CHAT_EVENT_NAME, EVENT_DEFINITION, EventError, MAX_EVENT_BYTES, canonicalJson,
  parseSubscribe, parseUnsubscribe, retryDelay, sendWebhook, subscriptionId,
  validateCallbackUrl, verifyCallback, type ChatEvent, type EventSubscription,
} from "@allenlabs/mcp-events";
import { assertConversation, callbackHosts, configuredRooms, ingressEventId, oauthEnv, serviceFor, sourceIdentity, type Env } from "./config";
import { isGrantActive, type AuthRateLimitResult, type McpPrincipal } from "./oauth";

const DAY = 86400000;
const RETENTION = 7 * DAY;
const MAX_SUBSCRIPTIONS = 100;
const MAX_JOBS = 2000;
const MAX_RECORDS = 10000;
const ALARM_BATCH_SIZE = 5;
const ALARM_BUDGET_MS = 25_000;
const STORE_RETRY_DELAY_MS = 30_000;
const AUTH_FAILURE_WINDOW_MS = 10 * 60_000;
const AUTH_MAX_FAILURES = 10;
type SubRow = { id: string; owner: string; grant_id: string; expires: number; data: string };
type Job = { id: string; sub_id: string; body: string; attempts: number; next_attempt: number; lease: string | null };
type SendRow = { id: string; fingerprint: string; status: string; response: string | null; expires: number };
type StoredSubscription = EventSubscription & { source: string };
type SendNamespace = "mcp" | "webhook" | "rest";
type SendEventKind = "incoming" | "rest";
interface SendOptions {
  namespace?: SendNamespace;
  actorId?: string;
  emitEventKind?: SendEventKind;
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, "0")).join("");
}

/** RFC 9562 UUIDv5, URL namespace. Slack accepts UUIDs as client_msg_id. */
async function upstreamWriteId(receipt: string): Promise<string> {
  const namespace = Uint8Array.from("6ba7b8119dad11d180b400c04fd430c8".match(/../g)!, pair => parseInt(pair, 16));
  const name = new TextEncoder().encode("https://chat-gateway.invalid/writes/" + receipt);
  const input = new Uint8Array(namespace.length + name.length);
  input.set(namespace); input.set(name, namespace.length);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-1", input)).slice(0, 16);
  bytes[6] = (bytes[6]! & 15) | 80; bytes[8] = (bytes[8]! & 63) | 128;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Owner-scoped event subscriptions, outbox and write receipts. No public route targets this object. */
export class EventBroker extends DurableObject<Env> {
  protected readonly sql: SqlStorage;

  constructor(private readonly state: DurableObjectState, env: Env) {
    super(state, env);
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, grant_id TEXT NOT NULL, expires INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, revision TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, sub_id TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL, next_attempt INTEGER NOT NULL, lease TEXT);
      CREATE INDEX IF NOT EXISTS jobs_due ON jobs(next_attempt);
      CREATE INDEX IF NOT EXISTS jobs_sub ON jobs(sub_id);
      CREATE TABLE IF NOT EXISTS sends (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status TEXT NOT NULL, response TEXT, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stats (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS failed (id TEXT PRIMARY KEY, status INTEGER, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_failures (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS auth_failures_ts ON auth_failures(ts);
    `);
  }

  private count(table: "subscriptions" | "jobs" | "seen" | "sends" | "revisions" | "failed"): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
  }

  private increment(name: string): void {
    this.sql.exec("INSERT INTO stats VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1", name);
  }

  private cleanup(): void {
    const now = Date.now();
    this.state.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM subscriptions WHERE expires <= ?", now);
      this.sql.exec("DELETE FROM jobs WHERE sub_id NOT IN (SELECT id FROM subscriptions)");
      for (const table of ["seen", "sends", "revisions", "failed"]) this.sql.exec(`DELETE FROM ${table} WHERE expires <= ?`, now);
      this.sql.exec("DELETE FROM auth_failures WHERE ts <= ?", now - AUTH_FAILURE_WINDOW_MS);
    });
  }

  private authLimit(valid: boolean): AuthRateLimitResult {
    const now = Date.now();
    const cutoff = now - AUTH_FAILURE_WINDOW_MS;
    return this.state.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM auth_failures WHERE ts <= ?", cutoff);
      const row = this.sql.exec<{ n: number; oldest: number | null }>("SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM auth_failures").one();
      if (row.n >= AUTH_MAX_FAILURES) {
        const retryAfter = Math.max(1, Math.ceil(((row.oldest ?? now) + AUTH_FAILURE_WINDOW_MS - now) / 1000));
        return { allowed: false, retryAfter };
      }
      if (valid) {
        this.sql.exec("DELETE FROM auth_failures");
      } else {
        this.sql.exec("INSERT INTO auth_failures (ts) VALUES (?)", now);
      }
      return { allowed: true };
    });
  }

  private matchingSubscriptions(source: string, conversationId: string): StoredSubscription[] {
    return this.sql.exec<SubRow>("SELECT * FROM subscriptions WHERE expires > ?", Date.now()).toArray()
      .map(row => JSON.parse(row.data) as StoredSubscription)
      .filter(sub => sub.source === source && sub.name === CHAT_EVENT_NAME && sub.arguments.conversation_id === conversationId);
  }

  private enqueueEventSync(event: ChatEvent, source: string, body: string): { duplicate: boolean; deliveries: number } {
    if (this.sql.exec("SELECT id FROM seen WHERE id = ?", event.eventId).toArray().length) {
      return { duplicate: true, deliveries: 0 };
    }
    const matching = this.matchingSubscriptions(source, event.data.conversation_id as string);
    if (this.count("seen") >= MAX_RECORDS || this.count("jobs") + matching.length > MAX_JOBS) {
      throw new ChatError("backend_error", "Event backlog is full", 503);
    }
    this.sql.exec("INSERT INTO seen VALUES (?, ?)", event.eventId, Date.now() + RETENTION);
    for (const sub of matching) this.sql.exec("INSERT INTO jobs VALUES (?, ?, ?, 0, ?, NULL)", `${event.eventId}:${sub.id}`, sub.id, body, Date.now());
    this.increment("accepted");
    return { duplicate: false, deliveries: matching.length };
  }

  private async buildMessageEvent(kind: SendEventKind, message: ChatMessage): Promise<ChatEvent> {
    return {
      eventId: await ingressEventId(this.env, kind, message.conversationId, message.id),
      name: CHAT_EVENT_NAME,
      timestamp: message.createdAt,
      cursor: null,
      data: {
        provider: this.env.CHAT_BACKEND ?? "d1",
        conversation_id: message.conversationId,
        message_id: message.id,
        author_id: message.authorId,
        text: message.text,
        ...(message.threadId ? { thread_id: message.threadId } : {}),
      },
    };
  }

  private async schedule(immediate = false): Promise<void> {
    // Short storage-only critical section; never hold this lock across network IO.
    await this.state.blockConcurrencyWhile(async () => {
      const due = this.sql.exec<{ time: number | null }>("SELECT MIN(next_attempt) AS time FROM jobs").one().time;
      const expiry = this.sql.exec<{ time: number | null }>("SELECT MIN(expires) AS time FROM subscriptions").one().time;
      const when = immediate ? Date.now() + 50 : Math.max(Date.now() + 50, Math.min(due ?? Infinity, expiry ?? Infinity, Date.now() + DAY));
      const current = await this.state.storage.getAlarm();
      if (current === null || current > when) await this.state.storage.setAlarm(when);
    });
  }

  private sub(id: string): StoredSubscription | undefined {
    const row = this.sql.exec<SubRow>("SELECT * FROM subscriptions WHERE id = ?", id).toArray()[0];
    return row ? JSON.parse(row.data) as StoredSubscription : undefined;
  }

  private async active(principal: McpPrincipal): Promise<boolean> {
    return principal.owner === this.env.OAUTH_OWNER_ID && await isGrantActive(oauthEnv(this.env), principal);
  }

  private removeSubscription(id: string): void {
    this.state.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
      this.sql.exec("DELETE FROM jobs WHERE sub_id = ?", id);
    });
  }

  private async eventRpc(method: string, raw: unknown, principal: McpPrincipal): Promise<unknown> {
    if (!await this.active(principal)) throw new EventError(-32003, "Access revoked");
    if (method === "events/list") {
      if (raw && typeof raw === "object" && "cursor" in raw) throw new EventError(-32602, "Unsupported cursor");
      return { events: [EVENT_DEFINITION] };
    }
    const hosts = callbackHosts(this.env);
    const params = method === "events/subscribe" ? parseSubscribe(raw, hosts) : parseUnsubscribe(raw, hosts);
    if (!["events/subscribe", "events/unsubscribe"].includes(method)) throw new EventError(-32601, "Unknown event method");
    const id = await subscriptionId(principal.owner, params);
    const currentRevision = () => this.sql.exec<{ revision: string }>("SELECT revision FROM revisions WHERE id = ?", id).toArray()[0]?.revision ?? null;
    const before = currentRevision();
    if (method === "events/unsubscribe") {
      await this.schedule();
      this.state.storage.transactionSync(() => {
        if (before === null && this.count("revisions") >= MAX_RECORDS) throw new EventError(-32000, "Subscription operation limit reached");
        this.sql.exec("INSERT OR REPLACE INTO revisions VALUES (?, ?, ?)", id, crypto.randomUUID(), Date.now() + RETENTION);
        this.removeSubscription(id);
      });
      return {};
    }
    const subscribed = parseSubscribe(raw, hosts);
    await assertConversation(this.env, principal.owner, subscribed.arguments.conversation_id);
    const source = sourceIdentity(this.env);
    if (!this.sub(id) && this.count("subscriptions") >= MAX_SUBSCRIPTIONS) throw new EventError(-32000, "Subscription limit reached");
    // Verification is deliberately not cached: a changed secret always proves ownership.
    await verifyCallback(subscribed, id);
    if (!await this.active(principal)) throw new EventError(-32003, "Access revoked");
    await assertConversation(this.env, principal.owner, subscribed.arguments.conversation_id);
    if (sourceIdentity(this.env) !== source) throw new EventError(-32003, "Source configuration changed");
    await this.schedule();
    let expiresAt = 0;
    this.state.storage.transactionSync(() => {
      if (currentRevision() !== before) throw new EventError(-32000, "Subscription changed during verification; retry");
      const old = this.sub(id);
      if (!old && this.count("subscriptions") >= MAX_SUBSCRIPTIONS) throw new EventError(-32000, "Subscription limit reached");
      if (before === null && this.count("revisions") >= MAX_RECORDS) throw new EventError(-32000, "Subscription operation limit reached");
      expiresAt = Date.now() + subscribed.ttlMs;
      const sub: StoredSubscription = { ...subscribed, id, owner: principal.owner, grantId: principal.grantId, expiresAt, source };
      if (old && old.source !== source) this.sql.exec("DELETE FROM jobs WHERE sub_id = ?", id);
      if (old?.source === source && old.delivery.secret !== sub.delivery.secret) {
        sub.previousSecret = old.delivery.secret;
        sub.rotationUntil = Date.now() + 300000;
      } else if (old?.source === source && old.previousSecret && old.rotationUntil && old.rotationUntil > Date.now()) {
        sub.previousSecret = old.previousSecret; sub.rotationUntil = old.rotationUntil;
      }
      this.sql.exec("INSERT OR REPLACE INTO revisions VALUES (?, ?, ?)", id, crypto.randomUUID(), Date.now() + RETENTION);
      this.sql.exec("INSERT OR REPLACE INTO subscriptions VALUES (?, ?, ?, ?, ?)", id, principal.owner, principal.grantId, expiresAt, JSON.stringify(sub));
    });
    await this.schedule();
    return { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false };
  }

  private async ingest(event: ChatEvent): Promise<unknown> {
    if (!event || event.name !== CHAT_EVENT_NAME || typeof event.eventId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(event.eventId) ||
        !event.data || typeof event.data.conversation_id !== "string" || typeof event.timestamp !== "string" || !Number.isFinite(Date.parse(event.timestamp))) {
      throw new ChatError("invalid_arguments", "Invalid event");
    }
    await assertConversation(this.env, this.env.OAUTH_OWNER_ID!, event.data.conversation_id);
    const source = sourceIdentity(this.env);
    const body = JSON.stringify(event);
    if (new TextEncoder().encode(body).length > MAX_EVENT_BYTES) throw new ChatError("invalid_arguments", "Event too large", 413);
    // Set a wakeup BEFORE committing, closing the commit-to-alarm crash window.
    await this.schedule(true);
    const { duplicate, deliveries } = this.state.storage.transactionSync(() => this.enqueueEventSync(event, source, body));
    return { accepted: true, duplicate, deliveries };
  }

  private async send(input: PostMessageInput, principal: McpPrincipal, serviceCall: boolean, options: SendOptions = {}): Promise<unknown> {
    const namespace: SendNamespace = options.namespace ?? (serviceCall ? "webhook" : "mcp");
    if (serviceCall) {
      const expectedGrant = namespace === "rest" ? "service-rest" : "service-webhook";
      if (principal.owner !== this.env.OAUTH_OWNER_ID || principal.grantId !== expectedGrant || (namespace !== "webhook" && namespace !== "rest")) {
        throw new ChatError("unauthorized", "Invalid service identity", 403);
      }
    } else if (namespace !== "mcp" || !await this.active(principal)) {
      throw new ChatError("unauthorized", "Access revoked", 403);
    }
    if (!input || typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim() || input.idempotencyKey.length > 128 ||
        typeof input.text !== "string" || !input.text.trim() || input.text.length > 10000 ||
        (input.threadId !== undefined && (typeof input.threadId !== "string" || !input.threadId || input.threadId.length > 128))) {
      throw new ChatError("invalid_arguments", "Invalid message or idempotency key");
    }
    await assertConversation(this.env, principal.owner, input.conversationId);
    const source = sourceIdentity(this.env);
    const id = await hash(canonicalJson([source, principal.owner, namespace, input.idempotencyKey]));
    const fingerprint = await hash(canonicalJson({ conversationId: input.conversationId, text: input.text, threadId: input.threadId ?? null }));
    const emitEventKind = serviceCall ? options.emitEventKind : undefined;
    await this.schedule();
    const cached = this.state.storage.transactionSync<ChatMessage | undefined>(() => {
      const old = this.sql.exec<SendRow>("SELECT * FROM sends WHERE id = ?", id).toArray()[0];
      if (old) {
        if (old.fingerprint !== fingerprint) throw new ChatError("invalid_arguments", "Idempotency key already used for another message");
        if (old.status === "complete" && old.response) return JSON.parse(old.response) as ChatMessage;
        throw new ChatError("backend_error", "Message result is pending or unknown; inspect the conversation before any new write", 409);
      }
      if (this.count("sends") >= MAX_RECORDS) throw new ChatError("backend_error", "Write receipt capacity reached", 503);
      // Fail fast before posting upstream when event enqueue capacity is already exhausted.
      if (emitEventKind) {
        const matching = this.matchingSubscriptions(source, input.conversationId);
        if (this.count("seen") >= MAX_RECORDS || this.count("jobs") + matching.length > MAX_JOBS) {
          throw new ChatError("backend_error", "Event backlog is full", 503);
        }
      }
      this.sql.exec("INSERT INTO sends VALUES (?, ?, 'pending', NULL, ?)", id, fingerprint, Date.now() + RETENTION);
      return undefined;
    });
    if (cached !== undefined) {
      if (emitEventKind) {
        const event = await this.buildMessageEvent(emitEventKind, cached);
        const body = JSON.stringify(event);
        if (new TextEncoder().encode(body).length > MAX_EVENT_BYTES) throw new ChatError("invalid_arguments", "Event too large", 413);
        await this.schedule(true);
        this.state.storage.transactionSync(() => this.enqueueEventSync(event, source, body));
      }
      return cached;
    }
    let message: ChatMessage;
    try {
      const service = serviceFor(this.env);
      const upstream: PostMessageInput = { ...input, idempotencyKey: await upstreamWriteId(id) };
      // The broker owns deduplication; the Ember bot API has no idempotency field.
      if ((this.env.CHAT_BACKEND ?? "d1") === "ember") delete upstream.idempotencyKey;
      const author = serviceCall && options.actorId ? options.actorId : principal.owner;
      message = await service.send({ id: author }, upstream);
    } catch {
      this.sql.exec("UPDATE sends SET status = 'unknown' WHERE id = ?", id);
      throw new ChatError("backend_error", "Upstream write result is unknown; inspect the conversation before retrying", 502);
    }
    if (!emitEventKind) {
      this.sql.exec("UPDATE sends SET status = 'complete', response = ? WHERE id = ?", JSON.stringify(message), id);
      return message;
    }
    const event = await this.buildMessageEvent(emitEventKind, message);
    const body = JSON.stringify(event);
    if (new TextEncoder().encode(body).length > MAX_EVENT_BYTES) {
      this.sql.exec("UPDATE sends SET status = 'complete', response = ? WHERE id = ?", JSON.stringify(message), id);
      throw new ChatError("invalid_arguments", "Event too large", 413);
    }
    // Set a wakeup BEFORE committing the outbox rows, closing the commit-to-alarm crash window.
    await this.schedule(true);
    let backlogFull = false;
    this.state.storage.transactionSync(() => {
      // Persist the completion receipt even if concurrent traffic filled the event backlog mid-flight.
      this.sql.exec("UPDATE sends SET status = 'complete', response = ? WHERE id = ?", JSON.stringify(message), id);
      if (!this.sql.exec("SELECT id FROM seen WHERE id = ?", event.eventId).toArray().length) {
        const matching = this.matchingSubscriptions(source, message.conversationId);
        if (this.count("seen") >= MAX_RECORDS || this.count("jobs") + matching.length > MAX_JOBS) {
          backlogFull = true;
          return;
        }
        this.sql.exec("INSERT INTO seen VALUES (?, ?)", event.eventId, Date.now() + RETENTION);
        for (const sub of matching) this.sql.exec("INSERT INTO jobs VALUES (?, ?, ?, 0, ?, NULL)", `${event.eventId}:${sub.id}`, sub.id, body, Date.now());
        this.increment("accepted");
      }
    });
    if (backlogFull) throw new ChatError("backend_error", "Event backlog is full", 503);
    return message;
  }

  async fetch(request: Request): Promise<Response> {
    this.cleanup();
    if (request.method !== "POST") return new Response(null, { status: 405 });
    try {
      const path = new URL(request.url).pathname;
      if (path === "/status") return json({ subscriptions: this.count("subscriptions"), pending_deliveries: this.count("jobs"), failed_deliveries: this.count("failed"), write_receipts: this.count("sends"),
        counters: Object.fromEntries(this.sql.exec<{ name: string; value: number }>("SELECT * FROM stats").toArray().map(r => [r.name, r.value])) });
      const value = await request.json() as {
        method: string; params: unknown; principal: McpPrincipal; input: PostMessageInput;
        serviceCall?: boolean; namespace?: SendNamespace; actorId?: string; emitEventKind?: SendEventKind; valid?: boolean;
      };
      if (path === "/auth-limit") {
        if (typeof value.valid !== "boolean") throw new ChatError("invalid_arguments", "Boolean valid flag required");
        return json({ result: this.authLimit(value.valid) });
      }
      if (path === "/ingest") return json(await this.ingest(value as unknown as ChatEvent), 202);
      if (path === "/rpc") return json({ result: await this.eventRpc(value.method, value.params, value.principal) });
      if (path === "/send") {
        return json({
          result: await this.send(value.input, value.principal, value.serviceCall === true, {
            namespace: value.namespace, actorId: value.actorId, emitEventKind: value.emitEventKind,
          }),
        });
      }
      return new Response(null, { status: 404 });
    } catch (error) {
      if (error instanceof EventError) return json({ error: { code: error.code, message: error.message, data: error.data } });
      if (error instanceof ChatError) return json({ error: { code: error.code, message: error.message, status: error.status } }, error.status);
      return json({ error: { code: "internal_error", message: "Event operation failed" } }, 500);
    }
  }

  async alarm(): Promise<void> {
    this.cleanup();
    const startedAt = Date.now();
    try {
      const jobs = this.sql.exec<Job>(
        "SELECT * FROM jobs WHERE next_attempt <= ? ORDER BY next_attempt, id LIMIT ?",
        Date.now(), ALARM_BATCH_SIZE,
      ).toArray();
      for (const job of jobs) {
        if (Date.now() - startedAt >= ALARM_BUDGET_MS) break;
        // A crash after the final claim must not buy another network attempt.
        if (job.attempts >= 6) {
          this.state.storage.transactionSync(() => {
            this.sql.exec("DELETE FROM jobs WHERE id = ?", job.id);
            this.sql.exec("INSERT OR REPLACE INTO failed VALUES (?, NULL, ?)", job.id, Date.now() + RETENTION);
            this.sql.exec("DELETE FROM failed WHERE id IN (SELECT id FROM failed ORDER BY expires DESC LIMIT -1 OFFSET ?)", MAX_JOBS);
            this.increment("failed");
          });
          continue;
        }
        const lease = crypto.randomUUID();
        const claimed = this.sql.exec(
          "UPDATE jobs SET lease = ?, next_attempt = ? WHERE id = ? AND next_attempt <= ?",
          lease, Date.now() + 30000, job.id, Date.now(),
        ).rowsWritten;
        if (!claimed) continue;
        await this.schedule();
        let sub = this.sub(job.sub_id);
        if (!sub) continue;
        if (sub.expiresAt <= Date.now()) { this.removeSubscription(sub.id); continue; }
        let status: number | undefined;
        let retryAfter: string | null = null;
        let deferred = false;
        try {
          if (sub.source !== sourceIdentity(this.env)) { this.removeSubscription(sub.id); continue; }
          try {
            if (!await this.active({ owner: sub.owner, grantId: sub.grantId })) {
              // A reconnect may renew the same tuple under a different grant while KV is awaited.
              const current = this.sub(job.sub_id);
              if (current?.grantId === sub.grantId) this.removeSubscription(sub.id);
              continue;
            }
          } catch {
            // Transient grant-store outages defer delivery without consuming a webhook send attempt.
            deferred = true;
          }
          if (!deferred) {
            try {
              await assertConversation(this.env, sub.owner, sub.arguments.conversation_id);
            } catch (error) {
              if (error instanceof ChatError && ["permission_denied", "not_found"].includes(error.code)) {
                const current = this.sub(job.sub_id);
                if (current?.grantId === sub.grantId && current.source === sub.source) this.removeSubscription(sub.id);
                continue;
              }
              // Transient backend lookup failures defer delivery without revoking access or burning send attempts.
              deferred = true;
            }
          }
          if (!deferred) {
            let hosts: string[];
            try { hosts = callbackHosts(this.env); } catch { deferred = true; hosts = []; }
            if (!deferred) {
              // Unsubscribe/renewal can interleave while grant validation awaits KV.
              const latest = this.sub(job.sub_id);
              if (!latest || latest.expiresAt <= Date.now() || latest.grantId !== sub.grantId || latest.source !== sourceIdentity(this.env) ||
                  !this.sql.exec("SELECT id FROM jobs WHERE id = ? AND lease = ?", job.id, lease).toArray().length) continue;
              sub = latest;
              validateCallbackUrl(sub.delivery.url, hosts);
              const event = JSON.parse(job.body) as ChatEvent;
              // Record the send attempt before the network POST so a crash after claim cannot buy a seventh send.
              const attemptRecorded = this.sql.exec(
                "UPDATE jobs SET attempts = attempts + 1, next_attempt = ? WHERE id = ? AND lease = ? AND attempts < 6",
                Date.now() + 30000, job.id, lease,
              ).rowsWritten;
              if (!attemptRecorded) continue;
              const guardedFetch: typeof fetch = (input, init) => {
                // WebCrypto signing yields. Recheck immediately before starting the actual POST.
                const current = this.sub(job.sub_id);
                if (!current || current.expiresAt <= Date.now() || current.grantId !== sub!.grantId || current.delivery.secret !== sub!.delivery.secret ||
                    current.source !== sourceIdentity(this.env) ||
                    (this.env.CHAT_BACKEND === "ember" && !configuredRooms(this.env).some(room => room.id === current.arguments.conversation_id)) ||
                    !this.sql.exec("SELECT id FROM jobs WHERE id = ? AND lease = ?", job.id, lease).toArray().length) {
                  throw new Error("Delivery no longer authorized");
                }
                return fetch(input, init);
              };
              const result = await sendWebhook(sub.delivery.url, sub.delivery.secret, event.eventId, job.body, sub.id, guardedFetch,
                sub.rotationUntil && sub.rotationUntil > Date.now() ? sub.previousSecret : undefined);
              status = result.status; retryAfter = result.headers.get("retry-after");
              await result.body?.cancel();
            }
          }
          if (deferred) {
            this.state.storage.transactionSync(() => {
              if (!this.sql.exec("SELECT id FROM jobs WHERE id = ? AND lease = ?", job.id, lease).toArray().length) return;
              this.sql.exec("UPDATE jobs SET next_attempt = ?, lease = NULL WHERE id = ? AND lease = ?", Date.now() + STORE_RETRY_DELAY_MS, job.id, lease);
              this.increment("retries");
            });
            continue;
          }
        } catch (error) {
          if (error instanceof EventError && typeof error.data?.status === "number") status = error.data.status;
          else if (error instanceof EventError) status = 400;
          // Transient network failures retain the durable job via retryDelay.
        }
        const delay = status !== undefined && status >= 200 && status < 300 ? null : retryDelay(status, job.attempts, retryAfter);
        this.state.storage.transactionSync(() => {
          if (!this.sql.exec("SELECT id FROM jobs WHERE id = ? AND lease = ?", job.id, lease).toArray().length) return;
          if (delay !== null) {
            this.sql.exec("UPDATE jobs SET next_attempt = ?, lease = NULL WHERE id = ? AND lease = ?", Date.now() + delay, job.id, lease);
            this.increment("retries");
          } else {
            this.sql.exec("DELETE FROM jobs WHERE id = ? AND lease = ?", job.id, lease);
            const succeeded = status !== undefined && status >= 200 && status < 300;
            this.increment(succeeded ? "delivered" : "failed");
            if (!succeeded) {
              this.sql.exec("INSERT OR REPLACE INTO failed VALUES (?, ?, ?)", job.id, status ?? null, Date.now() + RETENTION);
              this.sql.exec("DELETE FROM failed WHERE id IN (SELECT id FROM failed ORDER BY expires DESC LIMIT -1 OFFSET ?)", MAX_JOBS);
            }
          }
        });
      }
    } finally { await this.schedule(); }
  }
}
