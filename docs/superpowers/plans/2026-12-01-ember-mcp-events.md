# Ember MCP Events Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or
> superpowers:executing-plans. The user requested execution in this conversation.

**Goal:** Deliver the accepted Ember → durable MCP event → read/reply gateway.

**Architecture:** Keep upstream Ember independent. Add portable protocol and
webhook packages; compose OAuth and a SQLite event broker in the existing Worker.

**Tech Stack:** TypeScript, pnpm 10, Cloudflare Workers/Durable Objects/KV/D1,
workers-oauth-provider, Vitest and real Workers runtime integration.

**Spec:** `docs/superpowers/specs/2026-12-01-ember-mcp-events-design.md`

## Global Constraints

- Preserve existing native REST and D1-only Slack Web API behavior.
- Target Streamable HTTP `2025-11-25` and OpenAI's `capabilities.events` profile.
- OAuth owner identity and fixed room configuration bound all MCP access.
- No deployment identifiers, credentials or actual conversations in public code.
- Every webhook ACK follows durable acceptance; never fetch payload-supplied URLs.
- Keep new modules focused; no Ember source vendoring or full messenger UI.

## Review Focus

- Challenge verification failure/rotation must not corrupt a live subscription.
- Duplicate messages, process restart and transient HTTP errors cannot silently
  lose accepted deliveries; repeated sends have stable IDs and bodies.
- No secret from room.path or OAuth may appear in MCP outputs, logs or errors.
- Bot echoes, mismatched room/thread metadata and cross-room reads are rejected.
- Revocation and unsubscribe must remove pending work without implying an
  already-sent request can be recalled.

## Task 1: Portable MCP event profile

**Files:** `packages/mcp-events/{package.json,src/index.ts,test/events.test.ts}`.

**Interfaces:** `ChatEvent`, `EventSubscription`, canonical identity and argument
validation; callback URL/key validation, signed verification and delivery helpers.
Produce typed functions consumed by the broker. Agree exported names in a task
report before integration; do not import Cloudflare storage or OAuth.

- [x] Pin test fixtures to official OpenAI wire examples and independent HMAC.
- [x] Observe expected failures for invalid callback/key/argument and verification.
- [x] Implement list/subscribe/unsubscribe payload validation, full recursive
  canonicalization, Standard Webhooks delivery and challenge verification.
- [x] Verify retry classification including 425 and 410 and secret rotation.
- [x] Review portable package and record its integration interface.

## Task 2: Ember webhook and threaded adapter

**Files:** `packages/adapter-ember/src/index.ts`, its tests, and
`packages/api-webhooks/{package.json,src/index.ts,test/webhooks.test.ts}`.

**Interfaces:** normalized Ember callback -> `ChatEvent`; `EmberBackend` preserves
existing ChatBackend interface and adds verified thread capability. Webhook input
uses configured room credentials and bridge bot ID; output contains no secrets.

- [x] Write pinned-source payload tests for root/thread/DM callbacks, wrong room,
  wrong bot key, malicious room.path, self echoes and malformed inputs.
- [x] Observe failures, implement validation and normalization without network.
- [x] Implement thread reads/replies against supported upstream endpoints with
  tests for pagination, upstream errors and post-creation response handling.
- [x] Implement documented Slack text/block fallback normalization.
- [x] Review adapter and webhook package; no Worker router edits in this task.

## Task 3: OAuth and MCP tools

**Files:** `apps/worker/src/{oauth.ts,config.ts,http.ts}`, focused tests;
`packages/api-mcp` for the portable handler.

**Interfaces:** OAuth-protected MCP handler receives `{owner,grantId}`; dispatch
event methods to broker and tools to `ChatService`. OAuth module exports options,
owner consent handling and active-grant validation usable by delivery alarms.

- [x] Write failing tests for unauthenticated calls, wrong identity, bad scope,
  schema validation and legacy initialization version.
- [x] Implement code+PKCE discovery/registration/consent with provider 1.2.1.
- [x] Implement typed tool schemas and per-call trusted room checks; no generic
  arbitrary URL tools or user-supplied principals.
- [x] Verify actual OAuth authorization/token exchange in Workers runtime.

## Task 4: Durable broker and Worker composition

**Files:** `apps/worker/src/{events.ts,index.ts}`, Wrangler config, app dependency
manifest, local variables example, integration tests and smoke script.

**Interfaces:** broker internal `/rpc` handles event subscriptions from the
authenticated MCP handler; `/ingest` accepts a validated `ChatEvent`; alarm sends
due deliveries after grant and expiration checks. Internal routes are accessible
only via the Worker binding. Existing REST stays in its own handler.

- [x] Write failing real runtime scenarios for subscribe/ingest/retry/unsubscribe,
  dedup, restart, revoked grants and callback ownership failure.
- [x] Implement atomic SQLite persistence and bounded alarm delivery.
- [x] Route secret Ember callbacks to durable ingest and return 204; route fixed
  Slack incoming webhook to existing backend and return plain text `ok`.
- [x] Integrate OAuth `/mcp` and existing routes with origin/body limits.
- [x] Run full checks, actual Wrangler/D1 smoke and protocol integration suite.

## Task 5: Review, documentation and delivery

**Files:** README, `docs/ember-dots.md`, CI updates and verified configuration.

- [x] Document tested compatibility, source version, setup, callback directions,
  owner authentication and actual Dot connection steps.
- [x] Independent whole-branch review, fix concrete findings and reverify.
- [ ] Commit and push feature branch; create a reviewable pull request.
- [ ] Deploy/test isolated resources if Cloudflare connection is available; keep
  actual configuration private and do not claim an actual Dot subscription
  without evidence from ChatGPT.
