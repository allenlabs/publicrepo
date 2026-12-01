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
});
