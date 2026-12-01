import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Exercise the production bundle with real workerd D1, OAuth KV and SQLite DOs.
// Only the remote ChatGPT callback is a fixture; no D1 methods are mocked.
const directory = await mkdtemp(join(tmpdir(), 'chat-d1-agent-integration-'));
const origin = 'https://gateway.example.com';
const callback = 'https://chatgpt.com/mcp-events/d1-integration';
const owner = 'owner-d1-fixture';
const sourceId = 'd1-fixture-v1';
const ownerKey = 'test-d1-owner-access-key-at-least-thirty-two-characters';
const hookKey = 'test-d1-slack-hook-key-at-least-thirty-two-characters';
const serviceToken = 'test-d1-service-token';
const secret = 'whsec_' + randomBytes(32).toString('base64');
const deliveries = [];
const verifications = [];

await writeFile(join(directory, 'worker.js'), await readFile(new URL('../apps/worker/dist/index.js', import.meta.url), 'utf8'));
const mf = new Miniflare(convertV4MiniflareOptions({
  name: 'd1-agent-gateway',
  modulesRoot: directory,
  modules: [{ type: 'ESModule', path: join(directory, 'worker.js') }],
  compatibilityDate: '2026-11-01',
  compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
  d1Databases: ['DB'],
  kvNamespaces: ['OAUTH_KV'],
  durableObjects: { EVENTS: { className: 'EventBroker', useSQLite: true } },
  bindings: {
    MCP_ENABLED: 'true', MCP_SOURCE_ID: sourceId, PUBLIC_ORIGIN: origin,
    OAUTH_OWNER_ID: owner, OWNER_LOGIN_KEY: ownerKey,
    CHAT_API_TOKEN: serviceToken, CHAT_BACKEND: 'd1',
    SLACK_WEBHOOK_TOKEN: hookKey, SLACK_WEBHOOK_CONVERSATION: 'general',
  },
  outboundService: async request => {
    assert.equal(request.url, callback, 'the fixture accepts only the configured callback');
    assert.equal(request.method, 'POST');
    const body = await request.text();
    const id = request.headers.get('webhook-id');
    const timestamp = request.headers.get('webhook-timestamp');
    const subscriptionId = request.headers.get('x-mcp-subscription-id');
    assert.ok(id);
    assert.match(timestamp ?? '', /^\d+$/);
    assert.ok(subscriptionId);
    const signature = 'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
      .update(`${id}.${timestamp}.${body}`).digest('base64');
    assert.ok((request.headers.get('webhook-signature') ?? '').split(' ').includes(signature), 'HMAC covers the exact callback body');
    const event = JSON.parse(body);
    if (event.type === 'verification') {
      assert.equal(typeof event.challenge, 'string');
      verifications.push({ subscriptionId });
      return Response.json({ challenge: event.challenge });
    }
    assert.equal(id, event.eventId);
    assert.match(id, /^incoming_[a-f0-9]{64}$/, 'native dotted message IDs must become safe hashed event IDs');
    deliveries.push({ event, body, subscriptionId });
    return new Response(null, { status: 204 });
  },
}));

const send = (path, init) => mf.dispatchFetch(origin + path, { redirect: 'manual', ...init });
async function rpc(token, method, params = {}) {
  const response = await send('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200, `HTTP status for ${method}`);
  return response.json();
}

async function authenticate() {
  const redirect = 'https://chatgpt.com/oauth/callback';
  let response = await send('/oauth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'D1 integration', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(response.status, 201, 'OAuth client registration');
  const client = await response.json();
  const verifier = randomBytes(32).toString('base64url');
  response = await send('/authorize?' + new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope: 'chat:access',
    state: 'd1-test-state', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', resource: origin + '/mcp',
  }));
  assert.equal(response.status, 200, 'OAuth owner consent page');
  const html = await response.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(handle, 'browser-bound consent handle');
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  response = await send('/authorize', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: origin },
    body: new URLSearchParams({ handle, owner_key: ownerKey, decision: 'approve' }),
  });
  assert.equal(response.status, 302, 'owner approves the client');
  const authorized = new URL(response.headers.get('location'));
  assert.equal(authorized.searchParams.get('state'), 'd1-test-state');
  response = await send('/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: authorized.searchParams.get('code'), client_id: client.client_id,
      redirect_uri: redirect, code_verifier: verifier, resource: origin + '/mcp',
    }),
  });
  assert.equal(response.status, 200, 'PKCE authorization code exchange');
  const token = (await response.json()).access_token;
  assert.equal(typeof token, 'string');
  return token;
}

async function incoming(key, payload) {
  const response = await send('/hooks/slack/' + hookKey, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200, 'Slack incoming webhook accepted');
  assert.equal(await response.text(), 'ok');
}

async function status() {
  const response = await send('/v1/integration/status', { headers: { Authorization: `Bearer ${serviceToken}` } });
  assert.equal(response.status, 200);
  return response.json();
}

async function waitForDeliveries(count) {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const current = await status();
    if (deliveries.length === count && current.pending_deliveries === 0 && current.counters.delivered === count) return;
    assert.ok(deliveries.length <= count, 'unexpected additional callback');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail(`Expected ${count} completed signed deliveries; received ${deliveries.length}`);
}

function assertEvent(delivery, row, subscriptionId) {
  const source = JSON.stringify([sourceId, 'd1', null, null]);
  const eventId = 'incoming_' + createHash('sha256').update(JSON.stringify(['incoming', source, 'general', row.id])).digest('hex');
  assert.equal(delivery.subscriptionId, subscriptionId);
  assert.deepEqual(delivery.event, {
    eventId, name: 'chat.message.created', timestamp: row.created_at, cursor: null,
    data: {
      provider: 'd1', conversation_id: 'general', message_id: row.id, author_id: owner, text: row.body,
      ...(row.thread_id ? { thread_id: row.thread_id } : {}),
    },
  });
}

try {
  const db = await mf.getD1Database('DB');
  const migration = await readFile(new URL('../apps/worker/migrations/0001_init.sql', import.meta.url), 'utf8');
  // This migration has no embedded semicolons; run its complete SQL, including indexes and seed.
  for (const statement of migration.split(';').map(value => value.trim()).filter(Boolean)) await db.prepare(statement).run();
  assert.deepEqual(await db.prepare('SELECT id, name, kind FROM conversations').all().then(result => result.results), [
    { id: 'general', name: 'general', kind: 'channel' },
  ]);
  const rows = async () => (await db.prepare('SELECT id, conversation_id, author_id, body, created_at, thread_id, idempotency_key FROM messages ORDER BY created_at, id').all()).results;
  const token = await authenticate();
  const params = {
    name: 'chat.message.created', arguments: { conversation_id: 'general' },
    delivery: { mode: 'webhook', url: callback, secret }, ttlMs: 86400000,
  };
  const forbidden = await rpc(token, 'events/subscribe', { ...params, arguments: { conversation_id: 'not-accessible' } });
  assert.equal(forbidden.error?.code, -32003, 'authorization failures use a numeric JSON-RPC error');
  assert.equal(Object.hasOwn(forbidden, 'result'), false, 'event errors never masquerade as tool results');
  assert.equal(verifications.length, 0, 'unauthorized subscriptions never contact the callback');
  const subscribed = await rpc(token, 'events/subscribe', params);
  const subscriptionId = subscribed.result?.id;
  assert.equal(typeof subscriptionId, 'string', JSON.stringify(subscribed));
  assert.deepEqual(verifications, [{ subscriptionId }]);

  const sent = await rpc(token, 'tools/call', {
    name: 'send_message', arguments: { conversation_id: 'general', text: 'MCP body', idempotency_key: 'request-1' },
  });
  const root = sent.result?.structuredContent;
  assert.equal(root?.text, 'MCP body', JSON.stringify(sent));
  assert.match(root.id, /^\d+\.\d{6}$/);
  await incoming('request-1', { text: 'Webhook body' });
  const initialRows = await rows();
  assert.equal(initialRows.length, 2, 'the same external key in MCP and webhook namespaces creates two D1 posts');
  assert.deepEqual(initialRows.map(row => row.body).sort(), ['MCP body', 'Webhook body']);
  const mcpRow = initialRows.find(row => row.body === 'MCP body');
  const webhookRow = initialRows.find(row => row.body === 'Webhook body');
  assert.equal(mcpRow.id, root.id);
  assert.notEqual(webhookRow.id, root.id);
  assert.equal(mcpRow.author_id, owner);
  assert.equal(webhookRow.author_id, owner);
  assert.notEqual(mcpRow.idempotency_key, webhookRow.idempotency_key, 'D1 receives distinct upstream operation keys');
  assert.match(webhookRow.id, /^\d+\.\d{6}$/);
  await waitForDeliveries(1);
  assertEvent(deliveries[0], webhookRow, subscriptionId);

  await incoming('request-1', { text: 'Webhook body' });
  assert.equal((await rows()).length, 2, 'duplicate webhook does not create another message');
  const afterDuplicate = await status();
  assert.equal(afterDuplicate.pending_deliveries, 0);
  assert.equal(afterDuplicate.counters.accepted, 1, 'duplicate webhook does not enqueue another event');
  assert.equal(afterDuplicate.counters.delivered, 1);
  assert.equal(deliveries.length, 1, 'duplicate webhook does not send another callback');

  await incoming('thread-request-1', { text: 'Thread body', thread_ts: root.id });
  const finalRows = await rows();
  assert.equal(finalRows.length, 3);
  const reply = finalRows.find(row => row.body === 'Thread body');
  assert.equal(reply?.thread_id, root.id, 'the dotted native root ID survives Slack thread_ts parsing and D1 storage');
  await waitForDeliveries(2);
  assertEvent(deliveries[1], reply, subscriptionId);
  console.log('PASS: real Workers D1 schema, owner OAuth, numeric subscription denial, MCP/webhook write isolation, signed hashed events, webhook deduplication and dotted thread replies');
} finally {
  await mf.dispose();
  await rm(directory, { recursive: true, force: true });
}
