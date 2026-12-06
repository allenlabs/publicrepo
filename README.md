# Allenlabs Modular Chat Gateway

Cloudflare Workers gateway with portable chat contracts, interchangeable backends, OAuth-protected MCP tools, and durable event delivery for ChatGPT integrations. Ember runs as an independent upstream messenger and remains its own message store; this repository supplies the adapter and agent integration.

For the Ember → event → ChatGPT → reply setup, follow [the Ember and ChatGPT gateway guide](docs/ember-dots.md).

## What works

| Component | State |
| --- | --- |
| Portable chat contracts and adapter registry | Implemented |
| Cloudflare D1: channels, messages, thread replies, pagination, idempotency | Implemented |
| Slack outbound connector (Web API) | Implemented |
| Mattermost outbound connector (REST v4) | Implemented |
| Ember connector (room-scoped bot API) | Configured-room reads, Markdown sends, bounded thread reads and threaded replies |
| Owner OAuth and MCP tools | Authorization code + S256 PKCE; conversation reads and sends; thread reads when supported |
| MCP event subscriptions | `chat.message.created`; signed delivery to verified callbacks; SQLite Durable Object deduplication, retry and subscription state |
| Ember event ingress | Secret callback URL, configured room/bot checks, explicit source-author allowlist and bot-echo suppression |
| Slack-style incoming webhook | Text and supported text fallbacks into one configured conversation |
| Slack Web API facade | D1-only subset: auth.test, api.test, conversations.list, conversations.history, conversations.replies, chat.postMessage |
| Multiuser login/membership, Slack OAuth, Slack Events API, Socket Mode | Not implemented |

## Agent gateway scope

The MCP endpoint is `/mcp`. It targets **Streamable HTTP 2025-11-25** with OpenAI's **`capabilities.events` profile**. It does not advertise the newer MCP or ext-events profiles. Connecting and authorizing an event-triggered task in a ChatGPT account is a separate setup step; local protocol tests do not establish a deployed connection or a live subscription.

The gateway has one configured OAuth owner. The `chat:access` scope permits reads, sends and event subscription management. The owner signs in on the gateway's consent page using `OWNER_LOGIN_KEY`; the existing REST service token does not authorize MCP.

For Ember, `EMBER_ROOMS_JSON` limits accessible rooms, and **`EMBER_ALLOWED_AUTHOR_IDS`** explicitly lists the people whose eligible callbacks may trigger events. An empty author allowlist fails closed. This trigger allowlist does not filter every participant out of room or thread history. Events cover the callbacks Ember sends to the bridge bot, such as mentions and configured bot DMs; they are not a complete feed or historical replay of all room messages.

Set **`MCP_SOURCE_ID`** to a stable, non-secret identifier for the upstream installation. Change it when replacing or repointing that installation so previously queued work cannot cross source boundaries. Keep Ember's deployment and update process separate from this gateway. The [setup guide](docs/ember-dots.md) covers callback authentication, source and author configuration, delivery guarantees, OAuth revocation limits, and actual ChatGPT verification.

## Run locally

Requirements: **Node.js 24** and **pnpm 10.18.3**. The real Workers integration tests use Miniflare 5.

1. Run `corepack enable` and `pnpm install`.
2. Copy `apps/worker/.dev.vars.example` to `apps/worker/.dev.vars` and replace the sample API token. MCP is disabled by default; leave the commented agent settings unset for this local D1 setup.
3. Run `pnpm --filter @allenlabs/chat-worker db:local`.
4. Run `pnpm --filter @allenlabs/chat-worker dev`.
5. Run `pnpm check` to run TypeScript, unit tests and a Worker bundling dry run.
6. Run `pnpm test:integration` after the build to exercise OAuth and event delivery in the real Workers runtime with local test boundaries.

The default D1 migration creates the `general` channel. Example requests:

```bash
curl -H 'Authorization: Bearer YOUR_LOCAL_TOKEN' http://localhost:8787/v1/conversations
curl -X POST http://localhost:8787/v1/conversations/general/messages \
  -H 'Authorization: Bearer YOUR_LOCAL_TOKEN' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: my-request-1' -d '{"text":"hello"}'
curl -X POST http://localhost:8787/api/conversations.history \
  -H 'Authorization: Bearer YOUR_LOCAL_TOKEN' -d 'channel=general'
```

## Select a backend

Configure `CHAT_BACKEND` in Wrangler vars as one of: `d1` (default), `slack`, `mattermost`, `ember`. Remote backend credentials belong in Cloudflare secrets, never public vars.

| Backend | Required settings | Notes |
| --- | --- | --- |
| d1 | DB binding | First-party storage; supports the Slack ingress subset |
| slack | SLACK_BOT_TOKEN | Acts as the configured bot; scopes are enforced by Slack |
| mattermost | MATTERMOST_URL, MATTERMOST_TOKEN, MATTERMOST_TEAM_ID | Acts as the configured service user |
| ember | EMBER_URL, EMBER_ROOMS_JSON | Bot keys per configured room; native bot API supports reads and threaded replies |

Placeholder `EMBER_ROOMS_JSON` secret value: `[{"id":"EXAMPLE_ROOM_ID","name":"general","key":"EXAMPLE_BOT_ID-PRIVATE_BOT_TOKEN"}]`. Agent event ingress also requires the bridge's `EMBER_BOT_ID`, the author allowlist and the settings in [the setup guide](docs/ember-dots.md).

## Deploy to Cloudflare

Use a private Wrangler configuration for your deployment. The checked-in configuration contains placeholder resource IDs. Keep real account/resource IDs, endpoints, bot keys and conversation data out of the public repository.

- For the D1 backend, create and bind the database, then apply `apps/worker/migrations` to it.
- For the agent gateway, provision `OAUTH_KV`, retain the `EVENTS` SQLite Durable Object binding/migration, and configure a canonical public HTTPS origin. Preserve the `nodejs_compat` and `global_fetch_strictly_public` compatibility flags.
- Keep only the bindings required by the selected backend and enabled features in the private configuration; replace all required placeholder IDs before deployment.
- Set `CHAT_API_TOKEN` and backend credentials as secrets. For MCP, generate a separate high-entropy owner login key and independent webhook keys; enable `MCP_ENABLED` only after completing the remaining setup.
- Deploy using that private configuration, then verify the live service and the ChatGPT task separately. See [the Ember gateway guide](docs/ember-dots.md) for the complete sequence.

**Authorization boundary:** native REST and the Slack Web API facade use the single service credential `CHAT_API_TOKEN`; MCP uses the configured owner's OAuth grant. The gateway does not provide multiuser membership authorization. Remote adapter operations run as the configured bot or service account. Incoming webhook URLs contain credentials and must be excluded from request logs.

**Slack compatibility limitation:** `/api/*` operates only with the first-party D1 backend, whose message IDs have a Slack timestamp shape. Other backends need persistent ID translation before exposing that facade. The separate `/hooks/slack/<secret>` route accepts a limited text-oriented incoming payload for a fixed conversation. Neither route implements full Slack API/app compatibility, Slack OAuth, Slack Events API, Socket Mode or general Block Kit support.

Architecture and extension instructions: [docs/architecture.md](docs/architecture.md) and [docs/adapter-guide.md](docs/adapter-guide.md). Agent setup and operating limits: [docs/ember-dots.md](docs/ember-dots.md).

## License

MIT (see [LICENSE](LICENSE)). No third-party chat server source code has been copied into this repository.
