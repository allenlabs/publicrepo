import { ChatError, type ChatErrorCode, type ChatMessage, type PostMessageInput } from "@allenlabs/chat-contracts";
import { handleMcpRequest } from "@allenlabs/api-mcp";
import { parseEmberWebhook, parseSlackWebhook } from "@allenlabs/api-webhooks";
import { CHAT_EVENT_NAME, EventError, type ChatEvent } from "@allenlabs/mcp-events";
import native, { allowed } from "./native";
import { assertConversation, configuredAuthors, configuredRooms, eventBroker, oauthEnv, serviceFor, sourceIdentity, type Env } from "./config";
import { authenticateMcp, createOAuthProvider, handleConsent, type McpPrincipal, type OAuthEnv } from "./oauth";
import { boundedRequest, equalSecret, readJson } from "./http";

export { EventBroker } from "./events";
export type { Env } from "./config";
type ConfiguredEnv = Env & OAuthEnv;

async function ingressEventId(env: Env, kind: string, conversationId: string, messageId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([
    kind, sourceIdentity(env), conversationId, messageId,
  ])));
  return kind + "_" + [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function brokerRequest(env: Env, path: string, value: unknown): Promise<any> {
  const res = await eventBroker(env).fetch("https://broker.internal" + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  const body = await res.json() as { error?: { code: number | string; message: string; status?: number; data?: Record<string, unknown> }; result?: unknown };
  if (body.error) {
    if (typeof body.error.code === "number") throw new EventError(body.error.code, body.error.message, body.error.data);
    const known = ["invalid_arguments", "unauthorized", "permission_denied", "not_found", "unsupported", "backend_error"];
    const code = known.includes(body.error.code) ? body.error.code as ChatErrorCode : "backend_error";
    throw new ChatError(code, body.error.message, body.error.status ?? (res.ok ? 502 : res.status));
  }
  if (!res.ok) throw new ChatError("backend_error", "Event storage operation failed", 503);
  return Object.hasOwn(body, "result") ? body.result : body;
}

const mcpHandler = {
  async fetch(request: Request, env: ConfiguredEnv, context: ExecutionContext): Promise<Response> {
    const principal = await authenticateMcp(request, env, context);
    if (principal instanceof Response) return principal;
    return handleMcpRequest(request, {
      service: serviceFor(env), principal: { id: principal.owner }, allowedOrigin: env.PUBLIC_ORIGIN,
      authorizeConversation: id => assertConversation(env, principal.owner, id),
      events: (method, params) => brokerRequest(env, "/rpc", { method, params, principal }),
      send: input => brokerRequest(env, "/send", { input, principal }),
    });
  },
};

async function hookAuthorized(request: Request, prefix: string, expected: string | undefined): Promise<boolean> {
  if (!expected || expected.length < 32 || expected.length > 256 || request.method !== "POST") return false;
  const url = new URL(request.url);
  if (url.search || !url.pathname.startsWith(prefix)) return false;
  const token = url.pathname.slice(prefix.length);
  return token.length <= 256 && !token.includes("/") && await equalSecret(token, expected);
}

async function webhook(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/hooks/ember/")) {
    if (!await hookAuthorized(request, "/hooks/ember/", env.EMBER_WEBHOOK_TOKEN)) return new Response(null, { status: 404 });
    oauthEnv(env);
    if (env.CHAT_BACKEND !== "ember" || !env.EMBER_URL || !env.EMBER_BOT_ID) throw new ChatError("backend_error", "Ember events are not configured", 503);
    const event = await parseEmberWebhook(await readJson(request), {
      rooms: configuredRooms(env), botId: env.EMBER_BOT_ID, baseUrl: env.EMBER_URL, allowedAuthorIds: configuredAuthors(env),
    });
    if (event) {
      // Provider IDs are unique within an installation, not across source replacements.
      event.eventId = await ingressEventId(env, "ember", event.data.conversation_id as string, event.data.message_id as string);
      await brokerRequest(env, "/ingest", event);
    }
    // Ember treats JSON 200 responses as file attachments. An empty 204 is intentional.
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  if (!await hookAuthorized(request, "/hooks/slack/", env.SLACK_WEBHOOK_TOKEN)) return new Response(null, { status: 404 });
  if (!env.SLACK_WEBHOOK_CONVERSATION) throw new ChatError("backend_error", "Incoming webhook conversation is not configured", 503);
  const payload = parseSlackWebhook(await readJson(request));
  const input: PostMessageInput = { conversationId: env.SLACK_WEBHOOK_CONVERSATION, text: payload.text,
    ...(payload.threadId ? { threadId: payload.threadId } : {}) };
  let message: ChatMessage;
  if (env.MCP_ENABLED === "true") {
    oauthEnv(env);
    input.idempotencyKey = request.headers.get("idempotency-key") ?? crypto.randomUUID();
    const principal: McpPrincipal = { owner: env.OAUTH_OWNER_ID!, grantId: "service-webhook" };
    message = await brokerRequest(env, "/send", { input, principal, serviceCall: true });
    const event: ChatEvent = {
      eventId: await ingressEventId(env, "incoming", message.conversationId, message.id),
      name: CHAT_EVENT_NAME, timestamp: message.createdAt, cursor: null,
      data: { provider: env.CHAT_BACKEND ?? "d1", conversation_id: message.conversationId, message_id: message.id,
        author_id: message.authorId, text: message.text, ...(message.threadId ? { thread_id: message.threadId } : {}) },
    };
    await brokerRequest(env, "/ingest", event);
  } else {
    const service = serviceFor(env);
    message = await service.send({ id: env.CHAT_ACTOR_ID ?? "U_GATEWAY" }, input);
  }
  return new Response("ok", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/authorize") return handleConsent(request, oauthEnv(env));
    if (path === "/health" && request.method === "GET") return Response.json({ status: "ok", backend: env.CHAT_BACKEND ?? "d1", mcp_enabled: env.MCP_ENABLED === "true" });
    if (path.startsWith("/hooks/")) return webhook(request, env);
    if (path === "/v1/integration/status") {
      if (!await allowed(request, env.CHAT_API_TOKEN)) return new Response(null, { status: 401 });
      oauthEnv(env);
      return Response.json(await brokerRequest(env, "/status", {}), { headers: { "Cache-Control": "no-store" } });
    }
    if (path === "/" && request.method === "GET") return new Response("Chat gateway. Connect /mcp using OAuth; configure an event-triggered task to receive eligible messages.", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    return native.fetch(request, env);
  },
};

export default {
  async fetch(request: Request, env: Env, context?: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (env.PUBLIC_ORIGIN && url.origin !== env.PUBLIC_ORIGIN) return new Response("Unexpected origin", { status: 421 });
      const agentPath = url.pathname === "/mcp" || url.pathname === "/authorize" || url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/");
      if (env.MCP_ENABLED === "true") {
        oauthEnv(env);
        if (!context) throw new ChatError("backend_error", "Worker execution context is missing", 503);
        // Bound unauthenticated OAuth registration/token payloads before the provider parses them.
        if (url.pathname.startsWith("/oauth/")) request = await boundedRequest(request);
        return await createOAuthProvider(env as ConfiguredEnv, mcpHandler, defaultHandler).fetch(request, env as ConfiguredEnv, context);
      }
      if (agentPath) return new Response("MCP is not configured", { status: 503 });
      return await defaultHandler.fetch(request, env);
    } catch (error) {
      if (error instanceof ChatError) return Response.json({ error: error.code, message: error.message }, { status: error.status, headers: { "Cache-Control": "no-store" } });
      // In particular, never log request URLs: incoming hook paths contain secrets.
      return Response.json({ error: "internal_error" }, { status: 500, headers: { "Cache-Control": "no-store" } });
    }
  },
};
