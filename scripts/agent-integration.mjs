import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Boundary fixtures come from Ember's source and OpenAI's MCP Events guide.
// External systems are emulated, while routing, OAuth, SQLite and alarms use workerd.
const directory = await mkdtemp(join(tmpdir(), 'chat-agent-integration-'));
const origin = 'https://gateway.example.com';
const callback = 'https://chatgpt.com/mcp-events/integration';
const ownerKey = 'test-owner-access-key-at-least-thirty-two-characters';
const hookKey = 'test-ember-hook-key-at-least-thirty-two-characters';
const slackKey = 'test-slack-hook-key-at-least-thirty-two-characters';
const botKey = 'bridge-abc123abc123';
const generatedBotKey = 'bridge-' + 'ab'.repeat(16);
const secret = 'whsec_' + randomBytes(32).toString('base64');
const deliveries = [];
const posted = [];
let callbackStatus = 204;
let challengeWrong = false;
let postFailure = false;
let holdChallenge;
let releaseChallenge;
const receiverSecrets = new Set([secret]);

const workerCode = await readFile(new URL('../apps/worker/dist/index.js', import.meta.url), 'utf8');
await writeFile(join(directory, 'worker.js'), workerCode);
// Test-only observation entrypoints are not part of the production Worker bundle.
await writeFile(join(directory, 'wrapper.js'), `import worker, { EventBroker as Broker } from './worker.js';
export default worker;
export class EventBroker extends Broker {
  paused = false;
  grantFailure = false;
  holdGrant = null;
  held = false;
  releaseGrant = null;
  async active(principal) {
    if (this.grantFailure) throw new Error('Test-only transient grant store failure');
    const result = await super.active(principal);
    if (this.holdGrant === principal.grantId) {
      this.held = true;
      await new Promise(resolve => { this.releaseGrant = resolve; });
      this.held = false;
    }
    return result;
  }
  async alarm() { if (!this.paused) return super.alarm(); }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/test/control') {
      const value = await request.json();
      for (const key of ['paused', 'grantFailure', 'holdGrant']) if (key in value) this[key] = value[key];
      for (const key of ['EMBER_ROOMS_JSON', 'MCP_SOURCE_ID']) if (key in value) this.env[key] = value[key];
      if (value.release) { this.holdGrant = null; this.releaseGrant?.(); }
      return Response.json({ok:true});
    }
    if (url.pathname === '/test/state') return Response.json({held:this.held});
    if (url.pathname === '/test/exhaust') { this.sql.exec('UPDATE jobs SET attempts = 6'); return Response.json({ok:true}); }
    if (url.pathname === '/test/expire') { this.sql.exec('UPDATE subscriptions SET expires = ?', Date.now()-1); await this.alarm(); return Response.json({ok:true}); }
    if (url.pathname === '/test/retry') { this.sql.exec('UPDATE jobs SET next_attempt = ?', Date.now()); await super.alarm(); return Response.json({ok:true}); }
    if (url.pathname === '/test/fill-jobs') {
      const { count } = await request.json();
      const sub = this.sql.exec('SELECT id FROM subscriptions LIMIT 1').toArray()[0]?.id ?? 'sub-filler';
      for (let i = 0; i < count; i++) {
        this.sql.exec('INSERT OR REPLACE INTO jobs VALUES (?, ?, ?, 0, ?, NULL)', 'filler-' + i, sub, '{}', Date.now() + 3600000);
      }
      return Response.json({ok:true});
    }
    if (url.pathname === '/test/clear-fillers') {
      this.sql.exec("DELETE FROM jobs WHERE id LIKE 'filler-%'");
      return Response.json({ok:true});
    }
    return super.fetch(request);
  }
}`);

const options = convertV4MiniflareOptions({
  name: 'agent-gateway', modulesRoot: directory,
  modules: [{ type: 'ESModule', path: join(directory, 'wrapper.js') }, { type: 'ESModule', path: join(directory, 'worker.js') }],
  compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
  kvNamespaces: ['OAUTH_KV'], durableObjects: { EVENTS: { className: 'EventBroker', useSQLite: true } },
  bindings: {
    MCP_ENABLED: 'true', MCP_SOURCE_ID: 'ember-fixture-v1', PUBLIC_ORIGIN: origin, OAUTH_OWNER_ID: 'owner-fixture', OWNER_LOGIN_KEY: ownerKey,
    CHAT_API_TOKEN: 'test-legacy-service-token', CHAT_BACKEND: 'ember', EMBER_URL: 'https://ember.example.com',
    EMBER_BOT_ID: 'bridge', EMBER_ALLOWED_AUTHOR_IDS: 'person-1', EMBER_WEBHOOK_TOKEN: hookKey, EMBER_ROOMS_JSON: JSON.stringify([{ id: 'room-1', name: 'general', key: botKey }]),
    SLACK_WEBHOOK_TOKEN: slackKey, SLACK_WEBHOOK_CONVERSATION: 'room-1',
  },
  outboundService: async request => {
    const url = new URL(request.url);
    if (url.hostname === 'ember.example.com') {
      assert.equal(url.pathname, '/rooms/room-1/' + botKey + '/messages');
      if (request.method === 'POST') {
        posted.push({ text: await request.text(), thread: url.searchParams.get('thread') });
        if (postFailure) return new Response('upstream-failure', { status: 503 });
        const thread = url.searchParams.get('thread');
        return new Response(null, { status: 201, headers: { Location: '/rooms/room-1/' + (thread ? 'threads/' + thread + '/' : '') + '@sent-' + posted.length } });
      }
      return Response.json([{ id: 'root-1', created_at: '2026-12-01T00:00:00.000Z', creator: { id: 'person-1', name: 'Fixture User', role: 'member', avatar_url: 'https://ember.example.com/avatar/person-1' }, room: { id: 'room-1' }, body: { plain_text: 'Investigate CI', html: '<p>Investigate CI</p>' }, url: 'https://ember.example.com/rooms/room-1/@root-1' }]);
    }
    assert.equal(request.url, callback);
    const body = await request.text();
    const id = request.headers.get('webhook-id');
    const timestamp = request.headers.get('webhook-timestamp');
    const signatures = request.headers.get('webhook-signature').split(' ');
    assert.ok([...receiverSecrets].some(s => signatures.includes('v1,' + createHmac('sha256', Buffer.from(s.slice(6), 'base64')).update(`${id}.${timestamp}.${body}`).digest('base64'))));
    assert.ok(request.headers.get('x-mcp-subscription-id'));
    const data = JSON.parse(body);
    if (data.type === 'verification') {
      if (holdChallenge) { const held = holdChallenge; holdChallenge = undefined; held(); await new Promise(r => { releaseChallenge = r; }); }
      return Response.json({ challenge: challengeWrong ? 'not-the-challenge' : data.challenge });
    }
    assert.equal(id, data.eventId);
    deliveries.push({ body, data, signatures });
    return new Response(null, { status: callbackStatus });
  },
});
const mf = new Miniflare(options);
const send = (path, init) => mf.dispatchFetch(origin + path, { redirect: 'manual', ...init });
const rpc = async (token, method, params = {}) => {
  const response = await send('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; }
  catch {
    if (response.ok) throw new Error(`Unexpected RPC response ${response.status} for ${method}: ${text.slice(0, 400)}`);
    data = null; // OAuth HTTP errors are plain text, not JSON-RPC responses.
  }
  return { status: response.status, data };
};
async function beginConsentPage(clientId, redirect, verifier) {
  const response = await send('/authorize?' + new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: 'chat:access', state: 'test-state', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: origin + '/mcp' }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  const html = await response.text();
  assert.ok(!html.includes('ChatGPT <test>'), 'OAuth client names must be escaped');
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];
  const cookie = response.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const approve = (key, browserCookie = cookie) => send('/authorize', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: browserCookie, Origin: origin }, body: new URLSearchParams({ handle, owner_key: key, decision: 'approve' }) });
  return { handle, cookie, approve };
}
async function authenticate() {
  const redirect = 'https://chatgpt.com/oauth/callback';
  let response = await send('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'ChatGPT <test>', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
  assert.equal(response.status, 201, await response.clone().text());
  const client = await response.json();
  const verifier = randomBytes(32).toString('base64url');
  const first = await beginConsentPage(client.client_id, redirect, verifier);
  assert.equal((await first.approve(ownerKey, '')).status, 400);
  assert.equal((await first.approve('incorrect')).status, 401);
  assert.equal((await first.approve(ownerKey)).status, 400, 'failed owner key consumes the consent handle');
  const second = await beginConsentPage(client.client_id, redirect, verifier);
  response = await second.approve(ownerKey);
  assert.equal(response.status, 302, await response.clone().text());
  const url = new URL(response.headers.get('location'));
  assert.equal(url.searchParams.get('state'), 'test-state');
  assert.equal((await second.approve(ownerKey)).status, 400);
  response = await send('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code'), client_id: client.client_id, redirect_uri: redirect, code_verifier: verifier, resource: origin + '/mcp' }) });
  assert.equal(response.status, 200, await response.clone().text());
  return { ...await response.json(), client_id: client.client_id };
}

function emberPayload(id, author = 'person-1') {
  return { user: { id: author, name: 'Fixture User' }, room: { id: 'room-1', name: 'general', path: '/rooms/room-1/' + generatedBotKey + '/messages?thread=root-1' }, message: { id, body: { html: '<p>investigate CI</p>', plain: 'investigate CI' }, path: '/rooms/room-1/threads/root-1/@' + id } };
}
const ingest = payload => send('/hooks/ember/' + hookKey, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
const params = { name: 'chat.message.created', arguments: { conversation_id: 'room-1' }, delivery: { mode: 'webhook', url: callback, secret }, ttlMs: 86400000 };
const unsubscribe = { ...params, delivery: { mode: 'webhook', url: callback } }; delete unsubscribe.ttlMs;
async function waitFor(predicate, label, timeout = 8000) {
  const until = Date.now() + timeout;
  while (!predicate() && Date.now() < until) await new Promise(r => setTimeout(r, 30));
  assert.ok(predicate(), label);
}

try {
  assert.equal((await mf.dispatchFetch('https://wrong.example.com/health')).status, 421);
  const metadata = await (await send('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource, origin + '/mcp');
  assert.equal((await rpc(null, 'tools/list')).status, 401);
  assert.equal((await rpc('test-legacy-service-token', 'tools/list')).status, 401);
  assert.equal((await send('/hooks/ember/wrong', { method: 'POST', body: '{}' })).status, 404);
  const auth = await authenticate();
  let token = auth.access_token;
  assert.equal((await rpc(token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).data.result.protocolVersion, '2025-11-25');
  assert.equal((await rpc(token, 'events/list')).data.result.events[0].name, 'chat.message.created');
  const subscribed = await rpc(token, 'events/subscribe', params);
  assert.ok(subscribed.data.result?.id, JSON.stringify(subscribed));
  assert.equal((await rpc(token, 'events/subscribe', params)).data.result.id, subscribed.data.result.id);
  assert.equal((await ingest(emberPayload('source-1'))).status, 204);
  await waitFor(() => deliveries.length === 1, 'accepted callback delivered');
  assert.equal(deliveries[0].data.data.thread_id, 'root-1');
  assert.ok(!deliveries[0].body.includes(generatedBotKey), 'source capabilities never enter events');
  assert.equal((await ingest(emberPayload('source-1'))).status, 204);
  assert.equal((await ingest(emberPayload('bot-echo', 'bridge'))).status, 204);
  assert.equal((await ingest(emberPayload('unlisted-human', 'person-other'))).status, 204);
  assert.equal((await ingest(emberPayload('unlisted-bot', 'bot-other'))).status, 204);
  const sent = await rpc(token, 'tools/call', { name: 'send_message', arguments: { conversation_id: 'room-1', thread_id: 'root-1', text: 'Here is the CI analysis.', idempotency_key: 'reply-1' } });
  assert.equal(sent.data.result?.structuredContent?.id, 'sent-1', JSON.stringify({ sent, posted }));
  assert.deepEqual(posted[0], { text: 'Here is the CI analysis.', thread: 'root-1' });
  const replay = await rpc(token, 'tools/call', { name: 'send_message', arguments: { conversation_id: 'room-1', thread_id: 'root-1', text: 'Here is the CI analysis.', idempotency_key: 'reply-1' } });
  assert.equal(replay.data.result.structuredContent.id, 'sent-1');
  assert.equal(posted.length, 1, 'same write key does not post twice');
  const conflict = await rpc(token, 'tools/call', { name: 'send_message', arguments: { conversation_id: 'room-1', text: 'different body', idempotency_key: 'reply-1' } });
  assert.ok(conflict.data.result?.isError || conflict.data.error);
  assert.ok((await rpc(token, 'tools/call', { name: 'read_conversation', arguments: { conversation_id: 'room-other' } })).data.result?.isError);
  postFailure = true;
  const failedParams = { name: 'send_message', arguments: { conversation_id: 'room-1', text: 'uncertain send', idempotency_key: 'uncertain-1' } };
  assert.ok((await rpc(token, 'tools/call', failedParams)).data.result.isError);
  const failedPosts = posted.length;
  assert.ok((await rpc(token, 'tools/call', failedParams)).data.result.isError);
  assert.equal(posted.length, failedPosts, 'uncertain write is not automatically repeated');
  postFailure = false;
  callbackStatus = 425;
  await ingest(emberPayload('retry-1'));
  await waitFor(() => deliveries.length >= 2, 'retryable first attempt');
  const retryBody = deliveries.at(-1).body;
  callbackStatus = 204;
  await waitFor(() => deliveries.length >= 3, '425 retried');
  assert.equal(deliveries.at(-1).body, retryBody, 'retries preserve exact event bytes');
  callbackStatus = 410;
  await ingest(emberPayload('gone-1'));
  await waitFor(() => deliveries.length >= 4, '410 attempted');
  callbackStatus = 204;
  await ingest(emberPayload('after-410'));
  await waitFor(() => deliveries.length >= 5, '410 did not delete subscription');
  challengeWrong = true;
  const newSecret = 'whsec_' + randomBytes(32).toString('base64'); receiverSecrets.add(newSecret);
  const failedRotation = await rpc(token, 'events/subscribe', { ...params, delivery: { ...params.delivery, secret: newSecret } });
  assert.equal(failedRotation.data.error.code, -32015);
  challengeWrong = false;
  assert.equal((await rpc(token, 'events/subscribe', { ...params, delivery: { ...params.delivery, secret: newSecret } })).data.result.id, subscribed.data.result.id);
  await ingest(emberPayload('rotated-1'));
  await waitFor(() => deliveries.length >= 6, 'rotated callback delivered');
  assert.equal(deliveries.at(-1).signatures.length, 2, 'rotation includes both signatures during grace');
  await rpc(token, 'events/unsubscribe', unsubscribe);
  const stopped = deliveries.length;
  await ingest(emberPayload('after-unsubscribe'));
  const namespace = await mf.getDurableObjectNamespace('EVENTS');
  const broker = namespace.get(namespace.idFromName('chat-gateway-v1'));
  await broker.fetch('https://internal/test/retry');
  assert.equal(deliveries.length, stopped, 'unsubscribed event not queued');
  const slackResponse = await send('/hooks/slack/' + slackKey, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'slack-1' }, body: JSON.stringify({ text: 'Build failed' }) });
  assert.equal(slackResponse.status, 200, await slackResponse.clone().text());
  assert.equal(await slackResponse.text(), 'ok');
  assert.equal(posted.at(-1).text, 'Build failed');
  await rpc(token, 'events/subscribe', params);
  await broker.fetch('https://internal/test/expire');
  await ingest(emberPayload('after-expiry'));
  await broker.fetch('https://internal/test/retry');
  assert.equal(deliveries.length, stopped, 'expired subscription not delivered');

  const control = value => broker.fetch('https://internal/test/control', { method: 'POST', body: JSON.stringify(value) });
  const retry = () => broker.fetch('https://internal/test/retry');
  const status = async () => (await send('/v1/integration/status', { headers: { Authorization: 'Bearer test-legacy-service-token' } })).json();

  // Configuration changes revoke queued room access and old upstream identities.
  await control({ paused: true });
  await rpc(token, 'events/subscribe', params);
  await ingest(emberPayload('room-revoked'));
  assert.equal((await status()).pending_deliveries, 1);
  await control({ EMBER_ROOMS_JSON: '[]' });
  await retry();
  assert.equal((await status()).subscriptions, 0);
  assert.equal(deliveries.length, stopped, 'removed room never reaches callback');
  await control({ EMBER_ROOMS_JSON: JSON.stringify([{ id: 'room-1', name: 'general', key: botKey }]) });
  await rpc(token, 'events/subscribe', params);
  await ingest(emberPayload('source-replaced'));
  await control({ MCP_SOURCE_ID: 'different-upstream' });
  await retry();
  assert.equal((await status()).subscriptions, 0);
  assert.equal(deliveries.length, stopped, 'old source never reaches callback');
  await control({ MCP_SOURCE_ID: 'ember-fixture-v1' });

  // A transient grant-store outage defers delivery without consuming the six send attempts.
  await rpc(token, 'events/subscribe', params);
  await ingest(emberPayload('grant-store-recovery'));
  await control({ grantFailure: true });
  for (let i = 0; i < 8; i++) await retry();
  assert.equal((await status()).pending_deliveries, 1, 'repeated grant-store outages do not exhaust send attempts');
  assert.equal((await status()).subscriptions, 1);
  assert.equal(deliveries.length, stopped);
  await control({ grantFailure: false });
  await retry();
  assert.equal(deliveries.length, stopped + 1);

  // REST POST /v1/conversations/:id/messages supports Idempotency-Key on Ember and emits events atomically.
  const beforeRestPosts = posted.length;
  const beforeRestDeliveries = deliveries.length;
  const restPost = () => send('/v1/conversations/room-1/messages', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-legacy-service-token', 'Content-Type': 'application/json', 'Idempotency-Key': 'rest-ember-1' },
    body: JSON.stringify({ text: 'REST via broker', threadId: 'root-1' }),
  });
  const rest1 = await restPost();
  assert.equal(rest1.status, 201, await rest1.clone().text());
  const restMsg1 = await rest1.json();
  const rest2 = await restPost();
  assert.equal(rest2.status, 201);
  assert.equal((await rest2.json()).id, restMsg1.id, 'REST Idempotency-Key deduplicates Ember writes');
  assert.equal(posted.length, beforeRestPosts + 1);
  await retry();
  assert.equal(deliveries.length, beforeRestDeliveries + 1, 'REST write emits a matching MCP event');
  assert.match(deliveries.at(-1).data.eventId, /^rest_[a-f0-9]{64}$/);
  assert.equal(deliveries.at(-1).data.data.text, 'REST via broker');

  // /hooks/slack/ fails fast before posting upstream when the event backlog is full.
  await broker.fetch('https://internal/test/fill-jobs', { method: 'POST', body: JSON.stringify({ count: 2000 }) });
  const beforeFullBacklog = posted.length;
  const fullResp = await send('/hooks/slack/' + slackKey, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Should not post when full' }),
  });
  assert.equal(fullResp.status, 503);
  assert.equal(posted.length, beforeFullBacklog, 'full event backlog refuses /hooks/slack/ before upstream post');
  await broker.fetch('https://internal/test/clear-fillers');

  // Each alarm drains a bounded batch (5) and reschedules remaining due jobs automatically.
  const beforeBatch = deliveries.length;
  for (let i = 0; i < 7; i++) await ingest(emberPayload('batch-' + i));
  assert.equal((await status()).pending_deliveries, 7);
  await retry();
  assert.equal(deliveries.length, beforeBatch + 5, 'single alarm caps work at batch size 5');
  assert.equal((await status()).pending_deliveries, 2);
  await control({ paused: false });
  await waitFor(() => deliveries.length === beforeBatch + 7, 'remaining due jobs drain via rescheduled alarm');
  await control({ paused: true });

  // A process loss after attempt six cannot result in a seventh network send.
  await ingest(emberPayload('exhausted-before-recovery'));
  await broker.fetch('https://internal/test/exhaust');
  const beforeExhausted = deliveries.length;
  await retry();
  assert.equal((await status()).pending_deliveries, 0);
  assert.equal(deliveries.length, beforeExhausted);

  // SQL state, receipts and subscriptions survive object eviction/recreation.
  await ingest(emberPayload('durable-restart'));
  await mf.unsafeEvictDurableObject('agent-gateway', 'EventBroker', { name: 'chat-gateway-v1' });
  await retry();
  await waitFor(() => deliveries.length === beforeExhausted + 1, 'restart resumes durable outbox');
  const replayAfterRestart = await rpc(token, 'tools/call', { name: 'send_message', arguments: { conversation_id: 'room-1', thread_id: 'root-1', text: 'Here is the CI analysis.', idempotency_key: 'reply-1' } });
  assert.equal(replayAfterRestart.data.result.structuredContent.id, 'sent-1');
  assert.equal(posted.filter(item => item.text === 'Here is the CI analysis.').length, 1);

  // Unsubscribe winning while a verification request is in flight prevents resurrection.
  const challengeReached = new Promise(resolve => { holdChallenge = resolve; });
  const inFlight = rpc(token, 'events/subscribe', params);
  await challengeReached;
  await rpc(token, 'events/unsubscribe', unsubscribe);
  releaseChallenge();
  assert.equal((await inFlight).data.error.code, -32000);
  assert.equal((await status()).subscriptions, 0);

  // A stale negative grant result must not erase a renewal using a new OAuth grant.
  await rpc(token, 'events/subscribe', params);
  const replacement = await authenticate();
  await control({ paused: true });
  await ingest(emberPayload('reconnected-grant'));
  const oldGrant = token.split(':')[1];
  const kv = await mf.getKVNamespace('OAUTH_KV');
  await kv.delete('grant:owner-fixture:' + oldGrant);
  await control({ holdGrant: oldGrant });
  const pendingAlarm = retry();
  let held = false;
  for (let i = 0; i < 100 && !held; i++) {
    held = (await (await broker.fetch('https://internal/test/state')).json()).held;
    if (!held) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(held, 'alarm reached old grant result');
  token = replacement.access_token;
  assert.ok((await rpc(token, 'events/subscribe', params)).data.result?.id);
  await control({ release: true });
  await pendingAlarm;
  assert.equal((await status()).subscriptions, 1, 'renewed grant survives stale result');
  const beforeReconnected = deliveries.length;
  await retry();
  assert.equal(deliveries.length, beforeReconnected + 1);

  // Revoking the current grant cancels queued work without callback delivery.
  await ingest(emberPayload('grant-revoked'));
  await kv.delete('grant:owner-fixture:' + token.split(':')[1]);
  await retry();
  assert.equal((await status()).subscriptions, 0);
  assert.equal((await status()).pending_deliveries, 0);
  assert.equal(deliveries.length, beforeReconnected + 1);
  assert.equal((await rpc(token, 'tools/list')).status, 401);

  // Repeated invalid OWNER_LOGIN_KEY submissions across fresh consent handles hit the DO rate limit (429).
  const verifier = randomBytes(32).toString('base64url');
  for (let i = 0; i < 10; i++) {
    const attempt = await beginConsentPage(auth.client_id, 'https://chatgpt.com/oauth/callback', verifier);
    assert.equal((await attempt.approve('wrong-key-' + i)).status, 401);
  }
  const locked = await beginConsentPage(auth.client_id, 'https://chatgpt.com/oauth/callback', verifier);
  const lockedRes = await locked.approve(ownerKey);
  assert.equal(lockedRes.status, 429, '11th attempt is rate-limited even with the valid owner key');
  assert.ok(Number(lockedRes.headers.get('retry-after')) >= 1);
  console.log('PASS: Workers OAuth, rate-limited consent, Ember ingest/replies, atomic REST/Slack broker sends, bounded alarm batches, signed events, retries, rotation, deduplication, unsubscribe races, expiry, configuration/grant revocation, grant-store recovery and durable restart');
} finally {
  await mf.dispose();
  await rm(directory, { recursive: true, force: true });
}
