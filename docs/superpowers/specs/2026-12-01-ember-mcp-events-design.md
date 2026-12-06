# Ember and ChatGPT event gateway

## Intent and accepted direction

Continue the modular gateway from PR #1. Use an independent Ember installation as
the messenger and source of truth, while keeping agent integration reusable in
this repository. The user accepted this direction and requested implementation
in the current conversation on 2026-12-01. The existing TypeScript/pnpm/Workers
stack remains the implementation choice.

## Approaches

The preceding discussion considered embedding/forking Ember, building a complete
new messenger, and extending this gateway beside an upstream Ember deployment.
The selected third approach preserves Ember updates and reuses the existing
adapters. A small SQLite Durable Object is the implementation choice for atomic
event acceptance, subscription state, deduplication and retry alarms; the
existing D1 backend remains optional for messages. Queues and a second message
database are unnecessary for this first integration.

## Deliverable

An owner-operated gateway can accept authenticated Ember bot callbacks from
explicitly configured rooms, retain a normalized event before acknowledging it,
send signed MCP event notifications to verified callbacks, and expose OAuth
protected MCP tools to read and reply through the existing backend. A limited
Slack incoming webhook accepts text and documented text block fallbacks into a
fixed configured conversation. Existing REST and D1 Slack facade behavior is
preserved.

An actual ChatGPT subscription requires connecting the deployed MCP endpoint and
authorizing an event-triggered task in the user's ChatGPT account. Passing local
protocol tests does not establish that a Dot has been connected.

## Boundaries

- Portable packages contain chat/event contracts, Ember payload normalization,
  MCP method handling and Standard Webhooks signing. Cloudflare storage and
  OAuth composition stay in the Worker application.
- MCP transport targets stateless Streamable HTTP `2025-11-25`, with
  `capabilities.tools` and OpenAI's documented `capabilities.events` draft.
  Do not claim MCP 2 or the newer ext-events Beta profile. They have different
  metadata and result requirements.
- Event name is `chat.message.created`; subscriptions require `conversation_id`.
  This means eligible bot callbacks observed by the gateway, not a complete feed
  of all Ember messages. One bridge bot and configured room IDs are the initial
  supported setup. DM rooms also require explicit configuration.
- MCP tools: `list_conversations`, `read_conversation`, `read_thread` when the
  adapter supports threads, and `send_message`. Treat all message text as data.
- OAuth uses `@cloudflare/workers-oauth-provider` with code + PKCE, discovery,
  registration and browser-bound consent. A strong owner access key protects
  consent. No API bearer token substitutes for user OAuth on `/mcp`.
- Private endpoints, account IDs, resource IDs, credentials and messages never
  enter the public repository. Deployment examples contain placeholders only.

## Event acceptance and delivery

Ember callbacks are Campfire-shaped JSON and carry a bot capability in
`room.path`. Accept only POSTs to an unguessable configured hook URL. Validate
room ID, source bot capability, creator identity and thread metadata against
trusted configuration; never fetch a URL from the payload. Strip capability
paths from normalized events, errors and logs. Suppress messages from the
configured bridge bot and all authors outside the explicit Ember author allowlist. ACK with HTTP 204
only after durable acceptance, so Ember does not interpret a JSON ACK as a file.

The broker atomically records a stable event ID and pending deliveries. Identical
source-message retries do not queue duplicates. Subscription identity includes
owner, event name, canonical arguments and callback URL. Wire event IDs and write
receipts also include the configured upstream installation identity. Verify callback ownership
with a signed random challenge before activating; failed verification leaves
the current subscription intact. Store secrets only in server-side state.

Renewal replaces signing material for that subscription and extends expiration.
Unsubscribe removes pending deliveries. Delivery checks that the originating
OAuth grant still exists and has the required scope; every MCP request also
checks the current grant. Once revocation is visible in the provider store, it
prevents further sends and reads. Classic KV propagation limits apply. Stable event IDs/body bytes survive retries. Retry
network failures, 408, 425, 429 and 5xx with bounded exponential backoff; drop the
individual delivery on permanent rejection, including 410 and 413. Never follow
callback redirects. Expose aggregate delivery status without tokens or message
contents. Bound subscription count, event size, stored dedup retention and retry
attempts.

Callbacks must be HTTPS with no credentials, fragments or nonstandard ports and
match an exact deployment-configured hostname allowlist (OpenAI defaults). Use
Cloudflare's public-network fetch restriction. Testing injects an external
transport rather than permitting private callback destinations in production.

## Replies and compatibility

Use Ember's supported room bot API. Threaded responses use the documented
`?thread=` API; never silently flatten an unsupported thread into the channel.
Webhook receipt and model execution are asynchronous. The gateway never waits
for a Dot response within Ember's webhook request.

Slack incoming compatibility is deliberately scoped to documented text payloads
and supported text fallbacks. The existing Slack Web API facade remains D1-only
until persistent cross-backend ID translation is built. No Slack OAuth, Events
API, Socket Mode or complete Block Kit compatibility is claimed.

Remote message sends cannot promise exactly-once creation without upstream
idempotency. If an upstream write has an ambiguous result, do not blindly retry
it. Event callback retries remain independent of message-send retries.

## Acceptance evidence

1. Existing baseline checks pass and remain green.
2. Tests use pinned upstream payload fixtures and independent HMAC computation.
3. Real Workers runtime integration verifies OAuth PKCE/consent, webhook
   acceptance, subscription verification, durable delivery/retry/unsubscribe,
   no bot echo, and read/reply routing.
4. Invalid origins, unauthenticated calls, wrong rooms, malformed payloads,
   callback redirects, revoked grants and duplicate events fail as documented.
5. Deployment documentation describes initial setup and actual limitations;
   final report distinguishes local, deployed and actual ChatGPT verification.

## Primary references

- https://developers.openai.com/plugins/build/mcp-events
- https://developers.openai.com/plugins/build/auth
- https://github.com/NYLLON-SOFTWARE/ember-cloudflare
- https://github.com/cloudflare/workers-oauth-provider
- https://www.standardwebhooks.com/
