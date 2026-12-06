import {
  AuthorizationError, CimdFetchError, getOAuthApi, insufficientScope, OAuthProvider,
  type ConsentDescription, type OAuthHelpers, type OAuthProviderOptions, type OAuthResourceAuth,
} from "@cloudflare/workers-oauth-provider";

export type AuthRateLimitResult = { allowed: true } | { allowed: false; retryAfter: number };
export type AuthRateLimiter = (valid: boolean) => Promise<AuthRateLimitResult>;

export interface OAuthEnv {
  PUBLIC_ORIGIN: string;
  OAUTH_OWNER_ID: string;
  OWNER_LOGIN_KEY: string;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;
  checkAuthLimit?: AuthRateLimiter;
}
export interface McpPrincipal { owner: string; grantId: string }

const SCOPE = "chat:access";
const MAX_FORM_BYTES = 16_384;
const MAX_GRANT_PAGES = 10;
const unusedHandler = { fetch: async () => new Response(null, { status: 404 }) };

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[^\s:]{1,256}$/.test(value);
}

function configured(env: OAuthEnv): boolean {
  try {
    const origin = new URL(env.PUBLIC_ORIGIN);
    return origin.protocol === "https:" && origin.origin === env.PUBLIC_ORIGIN
      && !origin.username && !origin.password && validId(env.OAUTH_OWNER_ID)
      && typeof env.OWNER_LOGIN_KEY === "string" && env.OWNER_LOGIN_KEY.length >= 32
      && env.OWNER_LOGIN_KEY.length <= 256 && !!env.OAUTH_KV;
  } catch { return false; }
}

function providerOptions<Env extends OAuthEnv>(
  env: Env,
  apiHandler: NonNullable<OAuthProviderOptions<Env>["apiHandler"]> = unusedHandler,
  defaultHandler: OAuthProviderOptions<Env>["defaultHandler"] = unusedHandler,
): OAuthProviderOptions<Env> {
  if (!configured(env)) throw new TypeError("Invalid OAuth configuration");
  return {
    apiRoute: "/mcp", apiHandler, defaultHandler,
    authorizeEndpoint: "/authorize", tokenEndpoint: "/oauth/token", clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [SCOPE], requiredScopes: [SCOPE], accessTokenTTL: 3600, refreshTokenTTL: 30 * 86400,
    resourceMetadata: {
      resource: `${env.PUBLIC_ORIGIN}/mcp`, authorization_servers: [env.PUBLIC_ORIGIN],
      bearer_methods_supported: ["header"], resource_name: "Chat gateway",
    },
    clientIdMetadataDocumentEnabled: true,
    // Provider errors can contain client-controlled metadata. Do not log them.
    onError: () => {},
  };
}

export function createOAuthProvider<Env extends OAuthEnv>(
  env: Env, mcpHandler: NonNullable<OAuthProviderOptions<Env>["apiHandler"]>,
  defaultHandler: OAuthProviderOptions<Env>["defaultHandler"],
): OAuthProvider<Env> {
  return new OAuthProvider(providerOptions(env, mcpHandler, defaultHandler));
}

function text(message: string, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(message, { status, headers });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]!);
}

function consentPage(details: ConsentDescription, handle: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Chat gateway access</title></head><body>
<h1>Connect chat gateway</h1>
<p>Client: <strong>${escapeHtml(details.clientName)}</strong>.</p>
<p>${details.clientDomain ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.` : "This client registered itself; its name is not verified."}</p>
<p>Access returns to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you started this sign-in.</p>" : ""}
<p>Scope: ${escapeHtml(details.scope.join(" "))}. This permits reading conversations and messages, sending messages, and managing event subscriptions for the configured conversations.</p>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
<label>Owner access key <input name="owner_key" type="password" autocomplete="off" required maxlength="256"></label>
<p><button name="decision" value="approve">Allow</button> <button name="decision" value="deny" formnovalidate>Deny</button></p></form></body></html>`;
}

class BodyTooLarge extends Error {}

async function readForm(request: Request): Promise<URLSearchParams> {
  const declaredLength = request.headers.get("Content-Length");
  if (declaredLength !== null && Number(declaredLength) > MAX_FORM_BYTES) throw new BodyTooLarge();
  const reader = request.body?.getReader();
  if (!reader) return new URLSearchParams();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_FORM_BYTES) {
        try { await reader.cancel(); } catch { /* The input is already rejected. */ }
        throw new BodyTooLarge();
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

async function equalSecret(actual: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [actualHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(actual)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const left = new Uint8Array(actualHash);
  const right = new Uint8Array(expectedHash);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i]! ^ right[i]!;
  return difference === 0;
}

export async function handleConsent(request: Request, env: OAuthEnv): Promise<Response> {
  if (!configured(env)) return text("Owner sign-in is not configured", 503);
  const url = new URL(request.url);
  if (url.origin !== env.PUBLIC_ORIGIN) return text("Unexpected origin", 421);
  if (url.pathname !== "/authorize") return text("Not found", 404);
  if (request.url.length > MAX_FORM_BYTES) return text("Authorization request is too large", 414);
  if (["owner_key", "access_token", "client_secret"].some(key => url.searchParams.has(key))) {
    return text("Credentials must not be supplied in URLs", 400);
  }
  try {
    if (request.method === "GET") {
      const oauth = env.OAUTH_PROVIDER ?? getOAuthApi(providerOptions(env), env);
      const authRequest = await oauth.parseAuthRequest(request);
      // The provider permits confidential clients without PKCE; this gateway requires it for every client.
      if (!authRequest.codeChallenge || authRequest.codeChallengeMethod !== "S256") {
        return text("S256 PKCE is required", 400);
      }
      const details = await oauth.describeConsent(authRequest);
      if (!details.scope.includes(SCOPE) || details.scope.some(scope => scope !== SCOPE)) {
        return text("Unsupported access scope", 400);
      }
      const consent = await oauth.beginConsent(authRequest);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      consent.headers.set("Referrer-Policy", "no-referrer");
      return new Response(consentPage(details, consent.handle), { headers: consent.headers });
    }
    if (request.method !== "POST") return text("Method not allowed", 405, { Allow: "GET, POST" });
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== env.PUBLIC_ORIGIN) return text("Unexpected origin", 403);
    if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") {
      return text("Expected a form submission", 415);
    }
    let form: URLSearchParams;
    try { form = await readForm(request); } catch (error) {
      return error instanceof BodyTooLarge ? text("Form is too large", 413) : text("Invalid form", 400);
    }
    const handle = form.get("handle") ?? "";
    const decision = form.get("decision");
    if (["handle", "decision", "owner_key"].some(key => form.getAll(key).length > 1)
        || !handle || handle.length > 256 || (decision !== "approve" && decision !== "deny")) {
      return text("Invalid form", 400);
    }
    const oauth = env.OAUTH_PROVIDER ?? getOAuthApi(providerOptions(env), env);
    if (decision === "deny") {
      const denied = await oauth.denyConsent(request, handle);
      denied.headers.set("Location", denied.redirectTo);
      denied.headers.set("Referrer-Policy", "no-referrer");
      return new Response(null, { status: 302, headers: denied.headers });
    }
    // Verify and consume the browser-bound handle before comparing OWNER_LOGIN_KEY so invalid handles
    // cannot probe the key and a failed attempt cannot reuse the same consent page.
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const key = form.get("owner_key") ?? "";
    const keyValid = key.length <= 256 && await equalSecret(key, env.OWNER_LOGIN_KEY);
    if (env.checkAuthLimit) {
      const limit = await env.checkAuthLimit(keyValid);
      if (!limit.allowed) {
        const headers = new Headers(approved.headers);
        headers.set("Retry-After", String(Math.max(1, Math.ceil(limit.retryAfter))));
        return text("Too many failed attempts. Wait and restart connection.", 429, headers);
      }
    }
    if (!keyValid) {
      return text("Invalid owner access key. Restart connection.", 401, approved.headers);
    }
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, userId: env.OAUTH_OWNER_ID, scope: [SCOPE],
      metadata: {}, props: { userId: env.OAUTH_OWNER_ID },
    });
    approved.headers.set("Location", redirectTo);
    approved.headers.set("Referrer-Policy", "no-referrer");
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    // Only the library may decide that a redirect URI is trusted.
    if (error instanceof AuthorizationError && error.redirectTo && request.method === "GET") {
      return new Response(null, { status: 302, headers: { Location: error.redirectTo, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      return text("Authorization expired or invalid. Restart connection.", 400);
    }
    return text("Authorization unavailable", 503);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function authContext(context: unknown): OAuthResourceAuth | undefined {
  if (!record(context) || !record(context.auth)) return undefined;
  const auth = context.auth;
  if (typeof auth.token !== "string" || typeof auth.audience !== "string"
      || !Array.isArray(auth.scope) || !auth.scope.every(scope => typeof scope === "string")) return undefined;
  return auth as unknown as OAuthResourceAuth;
}

function exactResource(audience: unknown, resource: string): boolean {
  return audience === resource || (Array.isArray(audience) && audience.length === 1 && audience[0] === resource);
}

function unauthenticated(env: OAuthEnv): Response {
  return text("OAuth authorization is required", 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${env.PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`,
  });
}

/** Called only inside the provider's protected handler; never accept a client-supplied principal. */
export async function authenticateMcp(request: Request, env: OAuthEnv, context: unknown): Promise<McpPrincipal | Response> {
  if (!configured(env)) return text("OAuth is not configured", 503);
  const auth = authContext(context);
  const presented = /^Bearer ([^\s]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!auth || !presented || auth.token !== presented || !env.OAUTH_PROVIDER) return unauthenticated(env);
  const resource = `${env.PUBLIC_ORIGIN}/mcp`;
  if (auth.audience !== resource || auth.userId !== env.OAUTH_OWNER_ID) return text("Access denied", 403);
  if (!auth.scope.includes(SCOPE)) return insufficientScope(auth, [SCOPE]);
  try {
    const token = await env.OAUTH_PROVIDER.unwrapToken<unknown>(presented);
    if (!token || !Number.isFinite(token.expiresAt) || token.expiresAt <= Date.now() / 1000) return unauthenticated(env);
    if (token.userId !== env.OAUTH_OWNER_ID || !validId(token.grantId)
        || !exactResource(token.audience, resource) || !record(token.grant.props)
        || token.grant.props.userId !== token.userId) return text("Access denied", 403);
    if (!token.scope.includes(SCOPE) || !token.grant.scope.includes(SCOPE)) return insufficientScope(auth, [SCOPE]);
    const principal = { owner: token.userId, grantId: token.grantId };
    // Tokens contain a grant snapshot; read current grant state before permitting tool access.
    if (!await isGrantActive(env, principal)) return unauthenticated(env);
    return principal;
  } catch { return text("Authorization unavailable", 503); }
}

/**
 * Re-read provider-owned grant records for requests and alarms; token props are checked separately.
 * A store failure throws a sanitized error so the broker can defer delivery without revoking a subscription.
 */
export async function isGrantActive(env: OAuthEnv, principal: McpPrincipal): Promise<boolean> {
  if (!configured(env) || principal.owner !== env.OAUTH_OWNER_ID || !validId(principal.grantId)) return false;
  try {
    const oauth = getOAuthApi(providerOptions(env), env);
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_GRANT_PAGES; page++) {
      const grants = await oauth.listUserGrants(principal.owner, { limit: 100, cursor });
      const grant = grants.items.find(item => item.id === principal.grantId);
      if (grant) {
        return grant.userId === principal.owner && grant.scope.includes(SCOPE)
          && exactResource(grant.resource, `${env.PUBLIC_ORIGIN}/mcp`)
          && (grant.expiresAt === undefined || (Number.isFinite(grant.expiresAt) && grant.expiresAt > Date.now() / 1000));
      }
      if (!grants.cursor || seenCursors.has(grants.cursor)) return false;
      seenCursors.add(grants.cursor);
      cursor = grants.cursor;
    }
  } catch { throw new Error("Authorization store unavailable"); }
  return false;
}
