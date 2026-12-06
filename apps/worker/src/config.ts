import { ChatError } from "@allenlabs/chat-contracts";
import { ChatService } from "@allenlabs/chat-core";
import type { EmberRoom } from "@allenlabs/adapter-ember";
import { buildBackend, type Env as NativeEnv } from "./native";
import type { OAuthEnv } from "./oauth";

export interface Env extends NativeEnv, Partial<OAuthEnv> {
  MCP_ENABLED?: string;
  EVENTS?: DurableObjectNamespace;
  EVENTS_OBJECT_NAME?: string;
  MCP_CALLBACK_HOSTS?: string;
  /** Stable upstream installation ID. Change when replacing a database/workspace. */
  MCP_SOURCE_ID?: string;
  EMBER_BOT_ID?: string;
  EMBER_WEBHOOK_TOKEN?: string;
  EMBER_ALLOWED_AUTHOR_IDS?: string;
  SLACK_WEBHOOK_TOKEN?: string;
  SLACK_WEBHOOK_CONVERSATION?: string;
}

export function configuredAuthors(env: Env): string[] {
  const ids = (env.EMBER_ALLOWED_AUTHOR_IDS ?? "").split(",").map(id => id.trim());
  if (!ids.length || ids.length > 100 || ids.some(id => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    throw new ChatError("backend_error", "Ember author access is not configured", 503);
  }
  return [...new Set(ids)];
}

/** Public identifiers only: credentials must never be part of stored source metadata. */
export function sourceIdentity(env: Env): string {
  if (!env.MCP_SOURCE_ID || !/^[A-Za-z0-9_.:-]{1,128}$/.test(env.MCP_SOURCE_ID)) {
    throw new ChatError("backend_error", "MCP source identity is not configured", 503);
  }
  const backend = env.CHAT_BACKEND ?? "d1";
  let address: string | null = null;
  if (backend === "ember" || backend === "mattermost") {
    let url: URL;
    try { url = new URL((backend === "ember" ? env.EMBER_URL : env.MATTERMOST_URL) ?? ""); }
    catch { throw new ChatError("backend_error", "Invalid upstream source configuration", 503); }
    address = url.origin + url.pathname.replace(/\/+$/, "");
  }
  return JSON.stringify([env.MCP_SOURCE_ID, backend, address, backend === "mattermost" ? env.MATTERMOST_TEAM_ID ?? null : null]);
}

export async function ingressEventId(env: Env, kind: string, conversationId: string, messageId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([
    kind, sourceIdentity(env), conversationId, messageId,
  ])));
  return kind + "_" + [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function configuredRooms(env: Env): EmberRoom[] {
  let value: unknown;
  try { value = JSON.parse(env.EMBER_ROOMS_JSON ?? "[]"); } catch { throw new ChatError("backend_error", "Invalid Ember room configuration", 503); }
  if (!Array.isArray(value) || value.length > 100 || value.some(r =>
    !r || typeof r !== "object" || typeof r.id !== "string" || !r.id || typeof r.name !== "string" || !r.name || typeof r.key !== "string" || !r.key)) {
    throw new ChatError("backend_error", "Invalid Ember room configuration", 503);
  }
  return value as EmberRoom[];
}

export function serviceFor(env: Env): ChatService { return new ChatService(buildBackend(env)); }

export function callbackHosts(env: Env): string[] {
  const value = env.MCP_CALLBACK_HOSTS ?? "chatgpt.com,openai.com";
  const hosts = value.split(",").map(h => h.trim().toLowerCase());
  if (!hosts.length || hosts.length > 20 || hosts.some(h => !h || h.includes("*") || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(h))) {
    throw new ChatError("backend_error", "Invalid callback hostname configuration", 503);
  }
  return hosts;
}

export function oauthEnv(env: Env): OAuthEnv {
  if (env.MCP_ENABLED !== "true" || !env.OAUTH_KV || !env.EVENTS || !env.OAUTH_OWNER_ID ||
      !env.PUBLIC_ORIGIN || !env.OWNER_LOGIN_KEY || env.OWNER_LOGIN_KEY.length < 32) {
    throw new ChatError("backend_error", "MCP is not configured", 503);
  }
  const url = new URL(env.PUBLIC_ORIGIN);
  if (url.origin !== env.PUBLIC_ORIGIN || url.protocol !== "https:" || url.username || url.password || url.port) {
    throw new ChatError("backend_error", "Invalid public origin configuration", 503);
  }
  callbackHosts(env);
  sourceIdentity(env);
  return env as OAuthEnv;
}

export function eventBroker(env: Env): DurableObjectStub {
  if (!env.EVENTS) throw new ChatError("backend_error", "Event storage is not configured", 503);
  return env.EVENTS.get(env.EVENTS.idFromName(env.EVENTS_OBJECT_NAME ?? "chat-gateway-v1"));
}

export async function assertConversation(env: Env, owner: string, id: string): Promise<void> {
  if (typeof id !== "string" || !id || id.length > 128) throw new ChatError("invalid_arguments", "Invalid conversation id");
  if ((env.CHAT_BACKEND ?? "d1") === "ember") {
    if (!configuredRooms(env).some(room => room.id === id)) throw new ChatError("permission_denied", "Conversation is not configured", 403);
    return;
  }
  const service = serviceFor(env);
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await service.conversations({ id: owner }, { cursor, limit: 100 });
    if (result.items.some(room => room.id === id)) return;
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  throw new ChatError("permission_denied", "Conversation is not accessible", 403);
}
