import { describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";

describe("Cloudflare Worker router", () => {
  it("has a public health check but no unauthenticated data access", async () => {
    const env = { CHAT_API_TOKEN: "a-secret" };
    const health = await worker.fetch(new Request("https://example.com/health"), env);
    expect(health.status).toBe(200);
    const forbidden = await worker.fetch(new Request("https://example.com/v1/conversations"), env);
    expect(forbidden.status).toBe(401);
  });
  it("uses a bearer token and rejects invalid tokens", async () => {
    const res = await worker.fetch(new Request("https://example.com/api/api.test", {
      method: "POST", headers: { Authorization: "Bearer wrong" },
    }), { CHAT_API_TOKEN: "right" });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ ok: false, error: "invalid_auth" });
  });
  it("does not accept a legacy service token as MCP authentication", async () => {
    const res = await worker.fetch(new Request("https://example.com/mcp", {
      method: "POST", headers: { Authorization: "Bearer service-secret", "Content-Type": "application/json" },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    }), { CHAT_API_TOKEN: "service-secret" });
    expect(res.status).toBe(503);
  });
  it("rejects webhook requests when no hook secret was configured", async () => {
    const res = await worker.fetch(new Request("https://example.com/hooks/ember/not-configured", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }), { CHAT_API_TOKEN: "service-secret" });
    expect(res.status).toBe(404);
  });
  it("keeps Ember retry identities stable and isolates replacement installations", async () => {
    const accepted: Array<{ eventId: string }> = [];
    const hook = "test-hook-key-with-at-least-thirty-two-characters";
    const env = {
      MCP_ENABLED: "true", MCP_SOURCE_ID: "first-installation", PUBLIC_ORIGIN: "https://gateway.example.com",
      OAUTH_OWNER_ID: "owner", OWNER_LOGIN_KEY: "test-owner-key-with-at-least-thirty-two-characters",
      OAUTH_KV: {}, EVENTS: {
        idFromName: () => "fixture",
        get: () => ({ fetch: async (_url: string, init: RequestInit) => {
          accepted.push(JSON.parse(init.body as string));
          return Response.json({ accepted: true }, { status: 202 });
        } }),
      },
      CHAT_BACKEND: "ember", EMBER_URL: "https://ember.example.com", EMBER_BOT_ID: "bridge",
      EMBER_WEBHOOK_TOKEN: hook, EMBER_ALLOWED_AUTHOR_IDS: "person-1",
      EMBER_ROOMS_JSON: JSON.stringify([{ id: "room-1", name: "general", key: "bridge-abc123abc123" }]),
    } as unknown as Env;
    const request = () => new Request("https://gateway.example.com/hooks/ember/" + hook, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: { id: "person-1", name: "Fixture" },
        room: { id: "room-1", name: "general", path: "/rooms/room-1/bridge-" + "ab".repeat(16) + "/messages" },
        message: { id: "message-1", path: "/rooms/room-1/@message-1", body: { plain: "hello", html: "<p>hello</p>" } } }),
    });
    const context = {} as ExecutionContext;
    expect((await worker.fetch(request(), env, context)).status).toBe(204);
    expect((await worker.fetch(request(), env, context)).status).toBe(204);
    expect((await worker.fetch(request(), { ...env, MCP_SOURCE_ID: "replacement-installation" }, context)).status).toBe(204);
    expect(accepted).toHaveLength(3);
    expect(accepted[0]!.eventId).toMatch(/^ember_[a-f0-9]{64}$/);
    expect(accepted[1]!.eventId).toBe(accepted[0]!.eventId);
    expect(accepted[2]!.eventId).not.toBe(accepted[0]!.eventId);
  });
  it("routes /hooks/slack/ and REST POST /v1/conversations/:id/messages atomically through EventBroker /send when MCP is enabled", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const slackHook = "test-slack-hook-key-with-at-least-thirty-two-chars";
    const env = {
      MCP_ENABLED: "true", MCP_SOURCE_ID: "first-installation", PUBLIC_ORIGIN: "https://gateway.example.com",
      OAUTH_OWNER_ID: "owner", OWNER_LOGIN_KEY: "test-owner-key-with-at-least-thirty-two-characters",
      CHAT_API_TOKEN: "service-secret", CHAT_ACTOR_ID: "U_REST", CHAT_BACKEND: "ember",
      EMBER_URL: "https://ember.example.com", EMBER_ROOMS_JSON: JSON.stringify([{ id: "room-1", name: "general", key: "bridge-abc123abc123" }]),
      SLACK_WEBHOOK_TOKEN: slackHook, SLACK_WEBHOOK_CONVERSATION: "room-1",
      OAUTH_KV: {}, EVENTS: {
        idFromName: () => "fixture",
        get: () => ({
          fetch: async (url: string, init: RequestInit) => {
            const parsed = JSON.parse(init.body as string) as Record<string, unknown>;
            calls.push({ path: new URL(url).pathname, body: parsed });
            return Response.json({
              result: { id: "msg-1", conversationId: "room-1", authorId: "U_REST", text: (parsed.input as { text: string }).text, createdAt: "2026-12-06T00:00:00.000Z" },
            });
          },
        }),
      },
    } as unknown as Env;
    const context = {} as ExecutionContext;
    const slackRes = await worker.fetch(new Request("https://gateway.example.com/hooks/slack/" + slackHook, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "hook-1" },
      body: JSON.stringify({ text: "Alert" }),
    }), env, context);
    expect(slackRes.status).toBe(200);
    expect(await slackRes.text()).toBe("ok");

    const restRes = await worker.fetch(new Request("https://gateway.example.com/v1/conversations/room-1/messages", {
      method: "POST", headers: { Authorization: "Bearer service-secret", "Content-Type": "application/json", "Idempotency-Key": "rest-1" },
      body: JSON.stringify({ text: "REST post", threadId: "root-1" }),
    }), env, context);
    expect(restRes.status).toBe(201);
    expect(await restRes.json()).toMatchObject({ id: "msg-1", text: "REST post" });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      path: "/send",
      body: { serviceCall: true, namespace: "webhook", emitEventKind: "incoming", input: { conversationId: "room-1", text: "Alert", idempotencyKey: "hook-1" } },
    });
    expect(calls[1]).toMatchObject({
      path: "/send",
      body: {
        serviceCall: true, namespace: "rest", actorId: "U_REST", emitEventKind: "rest",
        principal: { owner: "owner", grantId: "service-rest" },
        input: { conversationId: "room-1", text: "REST post", threadId: "root-1", idempotencyKey: "rest-1" },
      },
    });
  });
});
