import { describe, expect, it } from "vitest";
import { parseEmberWebhook, parseSlackWebhook } from "../src/index";

// Wire contract pinned to Ember 74cb8612c95beeb597540ca4fabcb15295329188:
// apps/worker/src/bots/webhooks.ts deliveryOf, packages/protocol/src/pages.ts threadPath.
const callbackKey = "bridge1-0123456789abcdef0123456789abcdef";
const config = {
  baseUrl: "https://ember.example.com",
  botId: "bridge1",
  allowedAuthorIds: ["owner1"],
  rooms: [{ id: "room1", name: "general", key: "bridge1-AbCdEf012345" }],
  now: new Date("2026-12-01T12:00:00.000Z"),
};

function message() {
  return {
    user: { id: "owner1", name: "Owner" },
    room: { id: "room1", name: "general" as string | null, path: `/rooms/room1/${callbackKey}/messages` },
    message: {
      id: "message1",
      body: { html: "<p>Please check the deploy</p>" as string | null, plain: "Please check the deploy" },
      path: "/rooms/room1/@message1",
    },
  };
}

describe("parseEmberWebhook", () => {
  it("normalizes a genuine callback without exposing its scoped or master credential", async () => {
    const event = await parseEmberWebhook(message(), config);
    expect(event).toMatchObject({
      name: "chat.message.created",
      timestamp: "2026-12-01T12:00:00.000Z",
      data: {
        provider: "ember", conversation_id: "room1", message_id: "message1", author_id: "owner1",
        text: "Please check the deploy", permalink: "https://ember.example.com/rooms/room1/@message1",
      },
    });
    expect(JSON.stringify(event)).not.toContain(callbackKey);
    expect(JSON.stringify(event)).not.toContain(config.rooms[0]!.key);
    const retried = await parseEmberWebhook(message(), { ...config, now: new Date("2026-12-02T12:00:00.000Z") });
    expect((retried as { eventId: string }).eventId).toBe((event as { eventId: string }).eventId);
    const other = message();
    other.message.id = "message2";
    other.message.path = "/rooms/room1/@message2";
    expect((await parseEmberWebhook(other, config) as { eventId: string }).eventId).not.toBe((event as { eventId: string }).eventId);
  });

  it("preserves a thread in a DM and generates its permalink from the trusted origin", async () => {
    const payload = message();
    payload.room.name = null;
    payload.room.path += "?thread=root1";
    payload.message.path = "/rooms/room1/threads/root1/@message1";
    expect(await parseEmberWebhook(payload, config)).toMatchObject({
      data: { thread_id: "root1", permalink: "https://ember.example.com/rooms/room1/threads/root1/@message1" },
    });
  });

  it("accepts file callbacks without exporting signed attachment capabilities", async () => {
    const payload = message();
    payload.message.body = { html: null, plain: "brief.pdf" };
    Object.assign(payload.message, { attachment: {
      filename: "brief.pdf", content_type: "application/pdf", byte_size: 123,
      path: "/files/private-file?signature=do-not-export",
    } });
    const event = await parseEmberWebhook(payload, config);
    expect(event).toMatchObject({ data: { text: "brief.pdf" } });
    expect(JSON.stringify(event)).not.toContain("do-not-export");
  });

  it("redacts capability keys even when a message quotes a bot API URL", async () => {
    const payload = message();
    payload.message.body.plain = `Do not publish ${payload.room.path} or ${config.rooms[0]!.key}`;
    const serialized = JSON.stringify(await parseEmberWebhook(payload, config));
    expect(serialized).not.toContain(callbackKey);
    expect(serialized).not.toContain(config.rooms[0]!.key);
    expect(serialized).toContain("[redacted]");
  });

  it("can pin a received capability independently from the administrator's bot key", async () => {
    const pinned = { ...config, rooms: [{ ...config.rooms[0]!, webhookKey: callbackKey }] };
    expect(await parseEmberWebhook(message(), pinned)).toMatchObject({ name: "chat.message.created" });
    const payload = message();
    payload.room.path = payload.room.path.replace("0123456789abcdef0123456789abcdef", "ffffffffffffffffffffffffffffffff");
    await expect(parseEmberWebhook(payload, pinned)).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("ignores the configured bot's own echo and distinct non-message callbacks", async () => {
    const payload = message();
    payload.user.id = config.botId;
    expect(await parseEmberWebhook(payload, { ...config, allowedAuthorIds: [config.botId] })).toBeNull();
    expect(await parseEmberWebhook({ type: "block_actions", actions: [] }, config)).toBeNull();
  });

  it("suppresses unallowlisted authors, including other webhook bots", async () => {
    for (const author of ["another-member", "another-bot"]) {
      const payload = message();
      payload.user.id = author;
      expect(await parseEmberWebhook(payload, config)).toBeNull();
    }
    const payload = message();
    payload.user.id = "second-owner";
    expect(await parseEmberWebhook(payload, { ...config, allowedAuthorIds: ["owner1", "second-owner"] }))
      .toMatchObject({ data: { author_id: "second-owner" } });
  });

  it.each([undefined, [], [""], ["../owner"], [42], "owner1"].map((allowedAuthorIds) => ({ allowedAuthorIds })))("requires an explicit nonempty valid author allowlist: $allowedAuthorIds", async ({ allowedAuthorIds }) => {
    await expect(parseEmberWebhook(message(), { ...config, allowedAuthorIds } as unknown as Parameters<typeof parseEmberWebhook>[1]))
      .rejects.toMatchObject({ code: "invalid_arguments" });
  });

  it.each([
    "/rooms/other/bridge1-0123456789abcdef0123456789abcdef/messages",
    "/rooms/room1/another-0123456789abcdef0123456789abcdef/messages",
    "/rooms/room1/bridge1-not-a-derived-token/messages",
    "https://evil.example/rooms/room1/key/messages",
    "//evil.example/rooms/room1/key/messages",
    "/rooms/room1/bridge1-0123456789abcdef0123456789abcdef/messages?thread=..",
    "/rooms/room1/bridge1-0123456789abcdef0123456789abcdef/messages?thread=a&thread=b",
    "/rooms/room1/bridge1-0123456789abcdef0123456789abcdef/messages?token=secret",
    "/rooms/room1/bridge1-0123456789abcdef0123456789abcdef/messages#fragment",
    "/rooms/room1/bridge1-0123456789abcdef0123456789abcdef/messages/../messages",
    "/rooms/room1/bridge1-0123456789abcdef0123456789abcdef/messages?thread=%2Fprivate",
  ])("rejects a mismatched or unsafe capability path: %s", async (path) => {
    const payload = message();
    payload.room.path = path;
    await expect(parseEmberWebhook(payload, config)).rejects.toMatchObject({ name: "ChatError" });
    try { await parseEmberWebhook(payload, config); } catch (error) {
      expect(String(error)).not.toContain(path);
      expect(String(error)).not.toContain(callbackKey);
    }
  });

  it("refuses unconfigured DM rooms and contradictory message/thread paths", async () => {
    await expect(parseEmberWebhook(message(), { ...config, rooms: [] })).rejects.toMatchObject({ code: "permission_denied" });
    const payload = message();
    payload.room.path += "?thread=root1";
    await expect(parseEmberWebhook(payload, config)).rejects.toMatchObject({ code: "invalid_arguments" });
    payload.message.path = "/rooms/room2/threads/root1/@message1";
    await expect(parseEmberWebhook(payload, config)).rejects.toMatchObject({ code: "invalid_arguments" });
  });

  it.each([null, [], {}, { type: 2 }, { user: {}, room: {}, message: {} }])("rejects malformed payloads", async (payload) => {
    await expect(parseEmberWebhook(payload, config)).rejects.toMatchObject({ code: "invalid_arguments" });
  });

  it("rejects invalid or credential-bearing trusted base URLs", async () => {
    for (const baseUrl of ["https://user:secret@ember.example.com", "https://ember.example.com/base", "https://ember.example.com?key=x", "http://evil.example", "not a URL"]) {
      await expect(parseEmberWebhook(message(), { ...config, baseUrl })).rejects.toMatchObject({ code: "invalid_arguments" });
    }
  });
});

describe("parseSlackWebhook", () => {
  it("takes an explicit text fallback and a destination thread ID", () => {
    expect(parseSlackWebhook({ text: "Deployment *ready*", thread_ts: "root1", blocks: [{ type: "image", image_url: "https://example.com/a.png", alt_text: "a" }] }))
      .toEqual({ text: "Deployment *ready*", threadId: "root1" });
  });

  it("preserves dotted Slack and D1 timestamps as backend thread IDs", () => {
    expect(parseSlackWebhook({ text: "Ready", thread_ts: "1796126400.123456" }))
      .toEqual({ text: "Ready", threadId: "1796126400.123456" });
  });

  it("extracts all supported textual blocks and attachment fallbacks without following URLs", () => {
    expect(parseSlackWebhook({ blocks: [
      { type: "header", text: { type: "plain_text", text: "Deploy" } },
      { type: "section", text: { type: "mrkdwn", text: "*Ready*" }, fields: [{ type: "plain_text", text: "v2" }] },
      { type: "divider" },
      { type: "context", elements: [{ type: "mrkdwn", text: "by CI" }] },
    ], attachments: [{ fallback: "Tests passed" }] })).toEqual({ text: "Deploy\n*Ready*\nv2\nby CI\nTests passed" });
    expect(parseSlackWebhook({ attachments: [{ title: "Incident", text: "Resolved", fields: [{ title: "Region", value: "EU" }] }] }))
      .toEqual({ text: "Incident\nResolved\nRegion: EU" });
  });

  it.each([
    {}, null, [], { text: 42 }, { text: "  " },
    { blocks: [{ type: "image", alt_text: "image" }] },
    { blocks: [{ type: "section", text: { type: "plain_text", text: "Visible" }, accessory: { type: "button", text: { type: "plain_text", text: "Act" } } }] },
    { blocks: [{ type: "section", text: { type: "plain_text", text: "Visible" } }, { type: "unknown" }] },
    { attachments: [{ image_url: "https://example.com/a.png" }] },
    { text: "hi", thread_ts: "" }, { text: "hi", thread_ts: "  " }, { text: "hi", thread_ts: "bad\nthread" },
    { text: "hi", thread_ts: "bad\u007fthread" }, { text: "hi", thread_ts: "x".repeat(129) }, { text: "hi", thread_ts: 2 },
    { text: "hi", channel: "another-room" }, { text: "hi", username: "somebody" },
    { text: "x".repeat(10_001) },
  ])("refuses unsupported, ambiguous or unsafe input", (payload) => {
    expect(() => parseSlackWebhook(payload)).toThrowError(expect.objectContaining({ code: "invalid_arguments" }));
  });
});
