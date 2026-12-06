import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalJson,
  EventError,
  parseSubscribe,
  parseUnsubscribe,
  retryDelay,
  sendWebhook,
  signWebhook,
  subscriptionId,
  verifyCallback,
} from "../src/index";

// Wire fields follow https://developers.openai.com/plugins/build/mcp-events.
// All identifiers, callback paths and key bytes are generated test fixtures.
const hosts = ["chatgpt.com"];
const callback = "https://chatgpt.com/mcp-events/fixture";
const secret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const request = () => ({
  name: "chat.message.created",
  arguments: { conversation_id: "room-fixture" },
  delivery: { mode: "webhook", url: callback, secret },
  cursor: null,
});

describe("Standard Webhooks delivery", () => {
  it("signs the exact UTF-8 body and attempt metadata with an independent HMAC", async () => {
    const body = '{"eventId":"evt_fixture","data":{"text":"안녕 🌳"}}\n';
    const headers = new Headers(await signWebhook(secret, "evt_fixture", body, 1_800_000_000));
    const expected = createHmac("sha256", Buffer.alloc(32, 7))
      .update("evt_fixture.1800000000.").update(body).digest("base64");
    expect(headers.get("webhook-signature")).toBe(`v1,${expected}`);
    expect(headers.get("webhook-id")).toBe("evt_fixture");
    expect(headers.get("webhook-timestamp")).toBe("1800000000");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it.each(["", "id.with-delimiter", "id\nheader:injected"])("rejects an unsafe message ID %#", async (id) => {
    await expect(signWebhook(secret, id, "{}", 1)).rejects.toBeInstanceOf(EventError);
  });

  it("enforces the 256 KiB limit on bytes rather than characters", async () => {
    await expect(signWebhook(secret, "evt_fixture", "é".repeat(131_072), 1)).resolves.toBeDefined();
    await expect(signWebhook(secret, "evt_fixture", "é".repeat(131_072) + "a", 1)).rejects.toMatchObject({ code: -32602 });
  });

  it("rejects invalid signing inputs without producing headers", async () => {
    await expect(signWebhook("whsec_invalid", "evt_fixture", "{}", 1)).rejects.toBeInstanceOf(EventError);
    await expect(signWebhook(secret, "evt_fixture", "{}", -1)).rejects.toBeInstanceOf(EventError);
    await expect(signWebhook(secret, "evt_fixture", "{}", 1.5)).rejects.toBeInstanceOf(EventError);
  });

  it("delivers unchanged bytes with both rotation keys and refuses redirects", async () => {
    const body = '{"eventId":"evt_fixture","name":"chat.message.created","data":{"text":"한글"}}';
    const old = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
    let delivered: Request | undefined;
    const response = new Response(null, { status: 204 });
    const fetcher: typeof fetch = async (input, init) => {
      delivered = new Request(input, init);
      const sent = await delivered.text();
      expect(sent).toBe(body);
      const timestamp = delivered.headers.get("webhook-timestamp");
      const signatures = delivered.headers.get("webhook-signature")?.split(" ");
      for (const byte of [7, 3]) {
        const expected = createHmac("sha256", Buffer.alloc(32, byte)).update(`evt_fixture.${timestamp}.${sent}`).digest("base64");
        expect(signatures).toContain(`v1,${expected}`);
      }
      return response;
    };
    expect(await sendWebhook(callback, secret, "evt_fixture", body, "sub_fixture", fetcher, old)).toBe(response);
    expect(delivered?.method).toBe("POST");
    expect(delivered?.url).toBe(callback);
    expect(delivered?.redirect).toBe("manual");
    expect(delivered?.headers.get("x-mcp-subscription-id")).toBe("sub_fixture");
  });

  it.each([301, 302, 303, 304, 307, 308])("rejects a %s response without following its Location", async (status) => {
    const destinations: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      destinations.push(String(input));
      expect(init?.redirect).toBe("manual");
      return new Response(null, { status, headers: { Location: "https://private.example/hidden-token" } });
    };
    await expect(sendWebhook(callback, secret, "evt_fixture", "{}", "sub_fixture", fetcher))
      .rejects.toMatchObject({ code: -32602, message: "Webhook redirects are not allowed", data: { status } });
    expect(destinations).toEqual([callback]);
  });

  it("refreshes attempt timestamps without changing event bytes or ID", async () => {
    const values: Array<{ body: string; id: string | null; timestamp: string | null }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const sent = new Request(input, init);
      values.push({ body: await sent.text(), id: sent.headers.get("webhook-id"), timestamp: sent.headers.get("webhook-timestamp") });
      return new Response(null, { status: 503 });
    };
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(1_800_000_000_000);
      await sendWebhook(callback, secret, "evt_fixture", "{}", "sub_fixture", fetcher);
      clock.mockReturnValue(1_800_000_005_000);
      await sendWebhook(callback, secret, "evt_fixture", "{}", "sub_fixture", fetcher);
    } finally { clock.mockRestore(); }
    expect(values).toEqual([
      { body: "{}", id: "evt_fixture", timestamp: "1800000000" },
      { body: "{}", id: "evt_fixture", timestamp: "1800000005" },
    ]);
  });
});

describe("callback ownership verification", () => {
  it("sends signed unique verification envelopes and accepts the echoed challenge", async () => {
    const seen: Array<{ id: string; challenge: string }> = [];
    const receiver: typeof fetch = async (input, init) => {
      const sent = new Request(input, init);
      const body = await sent.text();
      const id = sent.headers.get("webhook-id")!;
      const timestamp = sent.headers.get("webhook-timestamp");
      const expected = createHmac("sha256", Buffer.alloc(32, 7)).update(`${id}.${timestamp}.${body}`).digest("base64");
      expect(sent.headers.get("webhook-signature")).toBe(`v1,${expected}`);
      expect(sent.headers.get("x-mcp-subscription-id")).toBe("sub_fixture");
      expect(sent.redirect).toBe("manual");
      const envelope = JSON.parse(body) as { type: string; challenge: string };
      expect(envelope.type).toBe("verification");
      expect(envelope).not.toHaveProperty("eventId");
      expect(id).toMatch(/^msg_verification_/);
      seen.push({ id, challenge: envelope.challenge });
      return Response.json({ challenge: envelope.challenge });
    };
    const params = parseSubscribe(request(), hosts);
    await verifyCallback(params, "sub_fixture", receiver);
    await verifyCallback(params, "sub_fixture", receiver);
    expect(seen[0]?.challenge).not.toBe(seen[1]?.challenge);
    expect(seen[0]?.id).not.toBe(seen[1]?.id);
  });

  it.each([
    [200, { challenge: "wrong" }, "challenge_failed"],
    [200, { challenge: 123 }, "challenge_failed"],
    [200, {}, "challenge_failed"],
    [302, {}, "challenge_failed"],
    [401, {}, "http_4xx"],
    [503, {}, "http_5xx"],
  ])("rejects callback status/body mismatch %# without echoing endpoint data", async (status, body, reason) => {
    const receiver: typeof fetch = async () => Response.json(body, { status: Number(status) });
    await expect(verifyCallback(parseSubscribe(request(), hosts), "sub_fixture", receiver))
      .rejects.toMatchObject({ code: -32015, data: { reason } });
  });

  it("bounds a streaming challenge response even when Content-Length is omitted", async () => {
    const receiver: typeof fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(" ".repeat(16_385)));
        controller.close();
      },
    }));
    await expect(verifyCallback(parseSubscribe(request(), hosts), "sub_fixture", receiver))
      .rejects.toMatchObject({ code: -32015, data: { reason: "challenge_failed" } });
  });

  it("returns a categorized timeout if the response body stalls", async () => {
    vi.useFakeTimers();
    let begin!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const receiver: typeof fetch = async () => {
      begin();
      return new Response(new ReadableStream());
    };
    try {
      const pending = verifyCallback(parseSubscribe(request(), hosts), "sub_fixture", receiver)
        .then(() => ({ error: null }), (error: unknown) => ({ error }));
      await Promise.race([started, pending]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await pending).error).toMatchObject({ code: -32015, data: { reason: "timeout" } });
    } finally { vi.useRealTimers(); }
  });

  it("does not expose raw transport errors in protocol errors", async () => {
    const receiver: typeof fetch = async () => { throw new Error("private callback token from response body"); };
    try {
      await verifyCallback(parseSubscribe(request(), hosts), "sub_fixture", receiver);
      expect.fail("unreachable callback was accepted");
    } catch (error) {
      expect(error).toMatchObject({ code: -32015, data: { reason: "connection_refused" } });
      expect(String(error)).not.toContain("private callback token");
    }
  });
});

describe("delivery retry policy", () => {
  it.each([undefined, 408, 425, 429, 500, 503, 599])("retries transient failure %s across a multi-minute schedule", (status) => {
    expect([0, 1, 2, 3, 4].map((attempt) => retryDelay(status, attempt))).toEqual([1000, 5_000, 30_000, 120_000, 300_000]);
  });

  it.each([200, 204, 302, 400, 401, 403, 404, 410, 413, 422])("drops only the completed/permanently rejected delivery %s", (status) => {
    expect(retryDelay(status, 0)).toBeNull();
  });

  it("stops after six sends rather than retrying indefinitely", () => {
    expect(retryDelay(503, 5)).toBeNull();
    expect(retryDelay(undefined, 500)).toBeNull();
  });

  it("honors bounded Retry-After hints without shortening scheduled backoff", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    expect(retryDelay(429, 0, "15", now)).toBe(15_000);
    expect(retryDelay(503, 0, "Tue, 01 Dec 2026 12:00:20 GMT", now)).toBe(20_000);
    expect(retryDelay(503, 0, "900", now)).toBe(300_000);
    expect(retryDelay(503, 4, "1", now)).toBe(300_000);
    expect(retryDelay(503, 0, "garbage", now)).toBe(1000);
    expect(retryDelay(503, 0, "Tue, 01 Dec 2026 11:00:00 GMT", now)).toBe(1000);
  });
});

describe("subscription boundary", () => {
  it("accepts the documented webhook shape and grants a finite default lifetime", () => {
    expect(parseSubscribe(request(), hosts)).toEqual({ ...request(), ttlMs: 86_400_000 });
  });

  it.each([
    [60_000, 60_000],
    [86_400_000, 86_400_000],
    [900_000_000, 604_800_000],
    [null, 604_800_000],
  ])("bounds requested lifetime %s to %s milliseconds", (ttlMs, granted) => {
    expect(parseSubscribe({ ...request(), ttlMs }, hosts).ttlMs).toBe(granted);
  });

  it.each([0, 59_999, -1, 60_000.5, Number.NaN, Number.POSITIVE_INFINITY, "60000"])(
    "rejects an invalid or shorter-than-minimum lifetime %s",
    (ttlMs) => expect(() => parseSubscribe({ ...request(), ttlMs }, hosts)).toThrow(EventError),
  );

  it.each([
    null,
    [],
    { ...request(), name: "comment.created" },
    { ...request(), arguments: null },
    { ...request(), arguments: [] },
    { ...request(), arguments: {} },
    { ...request(), arguments: { conversation_id: "" } },
    { ...request(), arguments: { conversation_id: " " } },
    { ...request(), arguments: { conversation_id: 12 } },
    { ...request(), arguments: { conversation_id: "x".repeat(129) } },
    { ...request(), arguments: { conversation_id: "room-fixture", owner: "different-owner" } },
    { ...request(), delivery: { ...request().delivery, mode: "poll" } },
    { ...request(), cursor: "unavailable-history" },
  ])("rejects malformed arguments, event types and unsupported replay %#", (input) => {
    try {
      parseSubscribe(input, hosts);
      expect.fail("invalid subscription was accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(EventError);
      expect(error).toMatchObject({ code: -32602 });
    }
  });

  it.each([
    "http://chatgpt.com/hook",
    "https://chatgpt.com.evil.example/hook",
    "https://sub.chatgpt.com/hook",
    "https://chatgpt.com./hook",
    "https://user:secret@chatgpt.com/hook",
    "https://chatgpt.com:8443/hook",
    "https://chatgpt.com/hook#fragment",
    "https://chatgpt.com/hook#",
    "https://chatgpt.com/\nhook",
    " https://chatgpt.com/hook",
    "https://127.0.0.1/hook",
    "https://[::1]/hook",
  ])("rejects an untrusted callback %s", (url) => {
    expect(() => parseSubscribe({ ...request(), delivery: { mode: "webhook", url, secret } }, hosts))
      .toThrow(EventError);
  });

  it("does not turn a wildcard or a private-IP allowlist entry into authorization", () => {
    expect(() => parseSubscribe(request(), ["*.chatgpt.com"])).toThrow(EventError);
    expect(() => parseSubscribe({ ...request(), delivery: { mode: "webhook", secret, url: "https://127.0.0.1/hook" } }, ["127.0.0.1"]))
      .toThrow(EventError);
  });

  it.each([
    "not-a-key",
    "whsec_%%%",
    `whsec_${Buffer.alloc(23).toString("base64")}`,
    `whsec_${Buffer.alloc(65).toString("base64")}`,
    "whsec_" + "A".repeat(43) + "B=",
  ])("rejects malformed signing material %#", (signingSecret) => {
    expect(() => parseSubscribe({ ...request(), delivery: { ...request().delivery, secret: signingSecret } }, hosts))
      .toThrow(EventError);
  });

  it("accepts the permitted signing-key size boundaries", () => {
    for (const size of [24, 64]) {
      const signingSecret = `whsec_${Buffer.alloc(size, 4).toString("base64")}`;
      expect(parseSubscribe({ ...request(), delivery: { ...request().delivery, secret: signingSecret } }, hosts).delivery.secret)
        .toBe(signingSecret);
    }
  });

  it("unsubscribes by the validated tuple without requiring or returning a secret", () => {
    expect(parseUnsubscribe({ ...request(), delivery: { mode: "webhook", url: callback } }, hosts))
      .toEqual({ name: "chat.message.created", arguments: { conversation_id: "room-fixture" }, delivery: { mode: "webhook", url: callback } });
    expect(parseUnsubscribe(request(), hosts).delivery).not.toHaveProperty("secret");
  });
});

describe("canonical subscription identity", () => {
  it("sorts recursively without reordering arrays or changing primitive values", () => {
    expect(canonicalJson({ z: [{ b: 2, a: "é" }, 1], a: { y: false, x: null } }))
      .toBe('{"a":{"x":null,"y":false},"z":[{"a":"é","b":2},1]}');
    expect(canonicalJson(JSON.parse('{"__proto__":{"b":2,"a":1},"x":0}')))
      .toBe('{"__proto__":{"a":1,"b":2},"x":0}');
  });

  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, { x: undefined }, new Date(), [undefined]])(
    "rejects values JSON cannot represent faithfully %#",
    (value) => expect(() => canonicalJson(value)).toThrow(EventError),
  );

  it("rejects cycles but permits a repeated ordinary object", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonicalJson(circular)).toThrow(EventError);
    const shared = { a: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]');
  });

  it("derives stable routing IDs from all four identity components", async () => {
    const tuple = parseUnsubscribe(request(), hosts);
    const expected = "sub_" + createHash("sha256")
      .update('["owner-fixture","https://chatgpt.com/mcp-events/fixture","chat.message.created",{"conversation_id":"room-fixture"}]')
      .digest("hex");
    expect(await subscriptionId("owner-fixture", tuple)).toBe(expected);
    expect(await subscriptionId("owner-fixture", parseUnsubscribe({ delivery: request().delivery, arguments: request().arguments, name: request().name }, hosts)))
      .toBe(expected);
    expect(await subscriptionId("another-owner", tuple)).not.toBe(expected);
    expect(await subscriptionId("owner-fixture", { ...tuple, arguments: { conversation_id: "another-room" } })).not.toBe(expected);
    expect(await subscriptionId("owner-fixture", { ...tuple, delivery: { mode: "webhook", url: callback + "-other" } })).not.toBe(expected);
  });
});
