import { describe, expect, it, vi } from "vitest";
import type { OAuthHelpers, TokenSummary } from "@cloudflare/workers-oauth-provider";
import { authenticateMcp, createOAuthProvider, handleConsent, isGrantActive, type OAuthEnv } from "../src/oauth";

// Only the Workers entrypoint class is unavailable in Node. OAuth itself stays real.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.hoisted(() => {
  Object.defineProperty(globalThis, "Cloudflare", {
    configurable: true, value: { compatibilityFlags: { global_fetch_strictly_public: true } },
  });
});

class MemoryKV {
  readonly rows = new Map<string, string>();
  readonly calls: { prefix?: string; limit?: number; cursor?: string }[] = [];
  pageSize = 100;
  async get(key: string, options?: { type?: string } | string) {
    const value = this.rows.get(key) ?? null;
    return value !== null && (options === "json" || (typeof options === "object" && options.type === "json"))
      ? JSON.parse(value) : value;
  }
  async put(key: string, value: string) { this.rows.set(key, value); }
  async delete(key: string) { this.rows.delete(key); }
  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}) {
    this.calls.push(options);
    const names = [...this.rows.keys()].filter(key => key.startsWith(options.prefix ?? "")).sort();
    const start = Number(options.cursor ?? 0);
    const end = start + Math.min(options.limit ?? 1000, this.pageSize);
    return {
      keys: names.slice(start, end).map(name => ({ name })),
      list_complete: end >= names.length,
      cursor: end < names.length ? String(end) : "",
    };
  }
}

const origin = "https://gateway.example";
const ownerKey = "test-owner-key-with-at-least-32-characters";
const owner = "owner-example";
const resource = `${origin}/mcp`;
function environment(): OAuthEnv & { kv: MemoryKV } {
  const kv = new MemoryKV();
  return {
    PUBLIC_ORIGIN: origin, OAUTH_OWNER_ID: owner, OWNER_LOGIN_KEY: ownerKey,
    OAUTH_KV: kv as unknown as OAuthEnv["OAUTH_KV"], kv,
  };
}
const unused = { fetch: async () => new Response(null, { status: 404 }) };
const executionContext = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} });
async function prepareConsent(env = environment(), scope = "chat:access", name = "Example Client") {
  const provider = createOAuthProvider(env, unused, { fetch: handleConsent });
  // Running a default route lets the real provider install its helper binding.
  await provider.fetch(new Request(`${origin}/authorize`), env, executionContext() as never);
  const client = await env.OAUTH_PROVIDER!.createClient({
    clientName: name, redirectUris: ["https://client.example/callback"],
    tokenEndpointAuthMethod: "none", grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
  });
  const params = new URLSearchParams({
    client_id: client.clientId, redirect_uri: "https://client.example/callback",
    response_type: "code", state: "test-state", scope, resource,
    code_challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", code_challenge_method: "S256",
  });
  const response = await handleConsent(new Request(`${origin}/authorize?${params}`), env);
  const html = await response.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { env, response, html, handle, cookie };
}
function consentPost(handle: string, cookie: string, key = ownerKey, decision = "approve") {
  return new Request(`${origin}/authorize`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Origin: origin },
    body: new URLSearchParams({ handle, owner_key: key, decision }),
  });
}
function tokenFixture(patch: Partial<TokenSummary<{ userId: string }>> = {}): TokenSummary<{ userId: string }> {
  return {
    id: "token-id", grantId: "grant-1", userId: owner, createdAt: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 3600, audience: resource, scope: ["chat:access"],
    grant: { clientId: "client-1", scope: ["chat:access"], props: { userId: owner } }, ...patch,
  };
}
function authContext(patch: Record<string, unknown> = {}) {
  return { auth: { token: "owner:grant:opaque", userId: owner, audience: resource, scope: ["chat:access"], ...patch } };
}
function tokenRequest() {
  return new Request(resource, { method: "POST", headers: { Authorization: "Bearer owner:grant:opaque" } });
}
function withToken(summary: TokenSummary<{ userId: string }> | null) {
  const env = environment();
  env.OAUTH_PROVIDER = { unwrapToken: async () => summary } as unknown as OAuthHelpers;
  if (summary) storeGrant(env, summary.grantId);
  return env;
}
function storeGrant(env: ReturnType<typeof environment>, id = "grant-1", patch: Record<string, unknown> = {}) {
  env.kv.rows.set(`grant:${owner}:${id}`, JSON.stringify({
    id, userId: owner, clientId: "client-1", scope: ["chat:access"], resource,
    metadata: { userId: owner }, createdAt: 1, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    encryptedProps: "not-needed-for-summary", ...patch,
  }));
}

describe("owner OAuth configuration and discovery", () => {
  it.each(["", "http://gateway.example", `${origin}/`, `${origin}/other`, `${origin}?x=1`, `${origin}#x`,
    "https://user:password@gateway.example", "https://GATEWAY.example", "https://gateway.example:443"])(
    "rejects a noncanonical HTTPS origin: %s", (PUBLIC_ORIGIN) => {
      expect(() => createOAuthProvider({ ...environment(), PUBLIC_ORIGIN }, unused, unused))
        .toThrow("Invalid OAuth configuration");
    },
  );
  it("publishes the exact protected resource, PKCE, registration and CIMD support", async () => {
    const env = environment();
    const provider = createOAuthProvider(env, unused, unused);
    const context = executionContext() as never;
    const metadata = await provider.fetch(new Request(`${origin}/.well-known/oauth-authorization-server`), env, context);
    expect(await metadata.json()).toMatchObject({
      issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`, code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true, scopes_supported: ["chat:access"],
    });
    const protectedMetadata = await provider.fetch(new Request(`${origin}/.well-known/oauth-protected-resource/mcp`), env, context);
    expect(await protectedMetadata.json()).toMatchObject({ resource, authorization_servers: [origin], scopes_supported: ["chat:access"] });
    const denied = await provider.fetch(new Request(resource), env, context);
    expect(denied.status).toBe(401);
    expect(denied.headers.get("WWW-Authenticate")).toContain(`${origin}/.well-known/oauth-protected-resource/mcp`);
  });
});

describe("browser-bound owner consent", () => {
  it.each(["", "too-short"])("fails closed when the owner key is not configured (%s)", async OWNER_LOGIN_KEY => {
    const response = await handleConsent(new Request(`${origin}/authorize`), { ...environment(), OWNER_LOGIN_KEY });
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
  it("escapes client names and preserves the provider's browser security headers", async () => {
    const { response, html, handle, cookie } = await prepareConsent(environment(), "chat:access", '<img src=x onerror="alert(1)">');
    expect(response.status).toBe(200);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toContain("client.example");
    expect(html).toContain("chat:access");
    expect(html).toContain('action="/authorize"');
    expect(html).not.toContain(ownerKey);
    expect(handle).not.toBe("");
    expect(cookie).toMatch(/^__Host-oauth-consent-/);
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  });
  it("refuses a consent request without the required scope", async () => {
    const { response, html, env } = await prepareConsent(environment(), "");
    expect(response.status).toBe(400);
    expect(html).not.toContain("<form");
    expect([...env.kv.rows.keys()].some(key => key.startsWith("transaction:"))).toBe(false);
  });
  it("requires S256 PKCE even for a confidential client", async () => {
    const env = environment();
    const provider = createOAuthProvider(env, unused, { fetch: handleConsent });
    await provider.fetch(new Request(`${origin}/authorize`), env, executionContext() as never);
    const client = await env.OAUTH_PROVIDER!.createClient({
      clientName: "Confidential client", redirectUris: ["https://client.example/callback"],
      tokenEndpointAuthMethod: "client_secret_basic", grantTypes: ["authorization_code"], responseTypes: ["code"],
    });
    const params = new URLSearchParams({
      client_id: client.clientId, redirect_uri: "https://client.example/callback",
      response_type: "code", scope: "chat:access", resource,
    });
    const response = await handleConsent(new Request(`${origin}/authorize?${params}`), env);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("<form");
    expect([...env.kv.rows.keys()].some(key => key.startsWith("transaction:"))).toBe(false);
  });
  it("consumes the browser-bound handle before verifying the owner key and grants only the configured owner", async () => {
    const first = await prepareConsent();
    const wrongBrowser = await handleConsent(consentPost(first.handle, "", "wrong"), first.env);
    expect(wrongBrowser.status).toBe(400);
    const wrongKey = await handleConsent(consentPost(first.handle, first.cookie, "wrong"), first.env);
    expect(wrongKey.status).toBe(401);
    expect(await wrongKey.text()).not.toContain(ownerKey);
    expect(wrongKey.headers.get("set-cookie")).toMatch(/^__Host-oauth-consent-.*Max-Age=0/i);
    // Reusing the failed consent handle with the right key must fail because the handle was consumed.
    expect((await handleConsent(consentPost(first.handle, first.cookie), first.env)).status).toBe(400);

    const second = await prepareConsent(first.env);
    const approved = await handleConsent(consentPost(second.handle, second.cookie), second.env);
    expect(approved.status).toBe(302);
    const redirect = new URL(approved.headers.get("Location")!);
    expect(redirect.origin).toBe("https://client.example");
    expect(redirect.searchParams.get("code")).not.toBeNull();
    expect(redirect.searchParams.get("state")).toBe("test-state");
    expect(redirect.href).not.toContain(ownerKey);
    const grants = await second.env.OAUTH_PROVIDER!.listUserGrants(owner);
    expect(grants.items).toHaveLength(1);
    expect(grants.items[0]).toMatchObject({ userId: owner, scope: ["chat:access"], resource });
    expect((await handleConsent(consentPost(second.handle, second.cookie), second.env)).status).toBe(400);
  });
  it("blocks owner-key submission with 429 when rate-limited even for the valid key", async () => {
    const { env, handle, cookie } = await prepareConsent();
    const limiterCalls: boolean[] = [];
    const invalidHandle = await handleConsent(consentPost("bogus-handle", "", "wrong"), {
      ...env,
      checkAuthLimit: async (valid) => { limiterCalls.push(valid); return { allowed: true }; },
    });
    expect(invalidHandle.status).toBe(400);
    expect(limiterCalls).toHaveLength(0);

    const limited = await handleConsent(consentPost(handle, cookie, ownerKey), {
      ...env,
      checkAuthLimit: async (valid) => { limiterCalls.push(valid); return { allowed: false, retryAfter: 42 }; },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("42");
    expect(limiterCalls).toEqual([true]);
    expect((await env.OAUTH_PROVIDER!.listUserGrants(owner)).items).toHaveLength(0);
    expect((await handleConsent(consentPost(handle, cookie, ownerKey), env)).status).toBe(400);
  });
  it("allows denial without a key and consumes the consent without creating a grant", async () => {
    const { env, handle, cookie } = await prepareConsent();
    const denied = await handleConsent(consentPost(handle, cookie, "", "deny"), env);
    expect(denied.status).toBe(302);
    const location = new URL(denied.headers.get("Location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("test-state");
    expect((await env.OAUTH_PROVIDER!.listUserGrants(owner)).items).toHaveLength(0);
    expect((await handleConsent(consentPost(handle, cookie), env)).status).toBe(400);
  });
  it("bounds the actual streamed body and rejects malformed forms or cross-origin posts", async () => {
    const env = environment();
    const post = (body: string, contentType = "application/x-www-form-urlencoded", requestOrigin = origin) =>
      handleConsent(new Request(`${origin}/authorize`, { method: "POST", headers: { "Content-Type": contentType, Origin: requestOrigin }, body }), env);
    expect((await post("x".repeat(16_385))).status).toBe(413);
    expect((await post("{}", "application/json")).status).toBe(415);
    expect((await post("handle=a&handle=b&decision=deny")).status).toBe(400);
    expect((await post("handle=a&decision=unknown")).status).toBe(400);
    expect((await post("handle=a&decision=deny", undefined, "https://other.example")).status).toBe(403);
    expect((await handleConsent(new Request(`${origin}/authorize?owner_key=do-not-echo`), env)).status).toBe(400);
  });
});

describe("MCP identity binding", () => {
  it("rejects unauthenticated requests even with a valid-looking application token", async () => {
    const result = await authenticateMcp(tokenRequest(), withToken(tokenFixture()), {});
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
  });
  it("returns only the server-verified owner and grant identifier", async () => {
    expect(await authenticateMcp(tokenRequest(), withToken(tokenFixture()), authContext()))
      .toEqual({ owner, grantId: "grant-1" });
  });
  it("rejects a revoked live grant even while the token still contains its authorized snapshot", async () => {
    const env = withToken(tokenFixture());
    env.kv.rows.delete(`grant:${owner}:grant-1`);
    const result = await authenticateMcp(tokenRequest(), env, authContext());
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
    expect((result as Response).headers.get("WWW-Authenticate")).toContain("chat:access");
  });
  it("returns a sanitized 503 when current grant state cannot be read", async () => {
    const env = withToken(tokenFixture());
    env.kv.get = async () => { throw new Error("private-storage-url?credential=secret"); };
    const result = await authenticateMcp(tokenRequest(), env, authContext());
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(503);
    expect(await (result as Response).text()).toBe("Authorization unavailable");
  });
  it.each([
    { label: "different token owner", token: tokenFixture({ userId: "another-owner" }) },
    { label: "different encrypted owner", token: tokenFixture({ grant: { clientId: "client-1", scope: ["chat:access"], props: { userId: "another-owner" } } }) },
    { label: "wrong resource", token: tokenFixture({ audience: "https://other.example/mcp" }) },
    { label: "missing grant identifier", token: tokenFixture({ grantId: "" }) },
    { label: "expired token", token: tokenFixture({ expiresAt: 1 }) },
  ])("rejects $label", async ({ token }) => {
    const result = await authenticateMcp(tokenRequest(), withToken(token), authContext());
    expect(result).toBeInstanceOf(Response);
    expect([401, 403]).toContain((result as Response).status);
  });
  it.each([
    { token: tokenFixture(), context: authContext({ scope: [] }) },
    { token: tokenFixture({ scope: [] }), context: authContext() },
    { token: tokenFixture({ grant: { clientId: "client-1", scope: [], props: { userId: owner } } }), context: authContext() },
  ])("does not grant access from an insufficient token or context scope", async ({ token, context }) => {
    const result = await authenticateMcp(tokenRequest(), withToken(token), context);
    expect((result as Response).status).toBe(403);
    expect((result as Response).headers.get("WWW-Authenticate")).toContain("chat:access");
  });
});

describe("grant checks before event delivery", () => {
  it("reads live grant state through the provider and stops after revocation", async () => {
    const env = environment();
    storeGrant(env);
    const principal = { owner, grantId: "grant-1" };
    expect(await isGrantActive(env, principal)).toBe(true);
    env.kv.rows.delete(`grant:${owner}:grant-1`);
    expect(await isGrantActive(env, principal)).toBe(false);
  });
  it("reports storage outages without treating a live subscription as revoked or leaking the failure", async () => {
    const env = environment();
    storeGrant(env);
    env.kv.get = async () => { throw new Error("private-storage-url?credential=secret"); };
    await expect(isGrantActive(env, { owner, grantId: "grant-1" }))
      .rejects.toThrow(new Error("Authorization store unavailable"));
  });
  it.each([
    { userId: "another-owner" }, { scope: [] }, { expiresAt: 1 }, { resource: "https://other.example/mcp" },
  ])("rejects a mismatched, unscoped or expired grant: %j", async patch => {
    const env = environment();
    storeGrant(env, "grant-1", patch);
    expect(await isGrantActive(env, { owner, grantId: "grant-1" })).toBe(false);
  });
  it("finds later pages but bounds absent-grant scans", async () => {
    const env = environment();
    env.kv.pageSize = 1;
    storeGrant(env, "a-first");
    storeGrant(env, "b-second");
    expect(await isGrantActive(env, { owner, grantId: "b-second" })).toBe(true);
    expect(env.kv.calls).toHaveLength(2);
    env.kv.calls.length = 0;
    for (let i = 0; i < 15; i++) storeGrant(env, `c-${i}`);
    expect(await isGrantActive(env, { owner, grantId: "missing" })).toBe(false);
    expect(env.kv.calls.length).toBeLessThanOrEqual(10);
    expect(env.kv.calls.every(call => call.limit === 100)).toBe(true);
  });
});
