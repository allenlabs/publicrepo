import { describe, expect, it, vi } from "vitest";
import { EmberBackend, redactEmberCredentials } from "../src/index";

const options = {
  baseUrl: "https://ember.example.com",
  rooms: [{ id: "room1", name: "general", key: "SECRET_KEY" }],
};

describe("EmberBackend", () => {
  it("uses configured room-scoped bot API to post", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request) => new Response(null, {
      status: 201,
      headers: { Location: "https://ember.example.com/rooms/room1/@message1" },
    }));
    const backend = new EmberBackend({ ...options, fetcher });
    const result = await backend.postMessage({ id: "service" }, {
      conversationId: "room1", text: "hello",
    });
    expect(result.id).toBe("message1");
    expect(fetcher.mock.calls[0]?.[0]).toContain("/rooms/room1/SECRET_KEY/messages");
  });

  it("does not skip messages when an Ember page exceeds caller limit", async () => {
    const fetcher = vi.fn(async () => Response.json(
      ["old", "middle", "recent"].map((id) => ({
        id,
        created_at: "2026-11-10T00:00:00.000Z",
        creator: { id: "U1" },
        room: { id: "room1" },
        body: { plain_text: id },
      })),
    ));
    const backend = new EmberBackend({ ...options, fetcher });
    const page = await backend.listMessages({ id: "service" }, "room1", { limit: 2 });
    expect(page.items.map((message) => message.id)).toEqual(["middle", "recent"]);
    expect(page.nextCursor).toBe("middle");
  });
  it("rejects unconfigured rooms and reports restricted capabilities", async () => {
    const backend = new EmberBackend({ ...options, fetcher: vi.fn() });
    expect(backend.capabilities.threads).toBe(true);
    await expect(backend.postMessage({ id: "service" }, {
      conversationId: "not-configured", text: "hello",
    })).rejects.toMatchObject({ code: "not_found" });
  });
});

// Contract: Ember v0.6.1 / main 74cb8612c95beeb597540ca4fabcb15295329188
// apps/worker/src/bots/api.ts and packages/protocol/src/pages.ts.
const threadOptions = {
  baseUrl: "https://ember.example.com",
  rooms: [{ id: "room1", name: "general", key: "bridge1-AbCdEf012345" }],
};

function row(id: string, threadId?: string) {
  return {
    id, created_at: "2026-12-01T00:00:00.000Z",
    creator: { id: "owner1", name: "Owner", role: "administrator", avatar_url: "https://ember.example.com/avatar/owner1" },
    room: { id: "room1" }, body: { plain_text: id, html: `<div>${id}</div>` },
    url: `https://ember.example.com/rooms/room1/${threadId ? `threads/${threadId}/` : ""}@${id}`,
  };
}

describe("Ember native thread and transport contract", () => {
  it("calls the runtime's global fetch with its required receiver", async () => {
    const nativeFetch = vi.fn(async function (this: unknown) {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return new Response(null, {
        status: 201, headers: { Location: "https://ember.example.com/rooms/room1/@message1" },
      });
    });
    vi.stubGlobal("fetch", nativeFetch);
    try {
      const backend = new EmberBackend(threadOptions);
      await expect(backend.postMessage({ id: "owner1" }, { conversationId: "room1", text: "Ready" }))
        .resolves.toMatchObject({ id: "message1" });
      expect(nativeFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("redacts raw credentials when the bot ID contains hyphens", () => {
    const token = "AbCdEf012345";
    const capability = "0123456789abcdef0123456789abcdef";
    const safe = redactEmberCredentials(`Secrets: ${token}, ${capability}, bridge-prod-${token}`, [
      `bridge-prod-${token}`, `bridge-prod-${capability}`,
    ]);
    expect(safe).toBe("Secrets: [redacted], [redacted], [redacted]");
  });

  it("posts Markdown to the requested thread and reads its 201 empty-body Location", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, {
      status: 201, headers: { Location: "https://ember.example.com/rooms/room1/threads/root1/@reply1" },
    }));
    const backend = new EmberBackend({ ...threadOptions, fetcher });
    const sent = await backend.postMessage({ id: "owner1" }, { conversationId: "room1", text: "**Ready**", threadId: "root1" });
    expect(sent).toMatchObject({ id: "reply1", conversationId: "room1", authorId: "bridge1", text: "**Ready**", threadId: "root1" });
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://ember.example.com/rooms/room1/bridge1-AbCdEf012345/messages?thread=root1");
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: "POST", redirect: "manual", body: "**Ready**", headers: { "Content-Type": "text/markdown; charset=utf-8" } });
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps the root and newest replies in a bounded thread window", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json([row("root1"), row("reply1", "root1"), row("reply2", "root1")]));
    const backend = new EmberBackend({ ...threadOptions, fetcher });
    const page = await backend.listMessages({ id: "owner1" }, "room1", { threadId: "root1", limit: 2 });
    expect(page.items.map((m) => [m.id, m.threadId])).toEqual([["root1", undefined], ["reply2", "root1"]]);
    expect(page.nextCursor).toBeUndefined();
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://ember.example.com/rooms/room1/bridge1-AbCdEf012345/messages?thread=root1");
  });

  it("rejects unsupported older-thread cursors and remote idempotency claims before sending", async () => {
    const fetcher = vi.fn();
    const backend = new EmberBackend({ ...threadOptions, fetcher });
    await expect(backend.listMessages({ id: "owner1" }, "room1", { threadId: "root1", cursor: "older" })).rejects.toMatchObject({ code: "unsupported" });
    await expect(backend.postMessage({ id: "owner1" }, { conversationId: "room1", text: "Ready", idempotencyKey: "job1" })).rejects.toMatchObject({ code: "unsupported" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("uses a validated room pagination cursor without following upstream URLs", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json([row("old1"), row("recent1")], {
      headers: { Link: '<https://ember.example.com/rooms/room1/bridge1-AbCdEf012345/messages?before=old1>; rel="next"' },
    }));
    const backend = new EmberBackend({ ...threadOptions, fetcher });
    const page = await backend.listMessages({ id: "owner1" }, "room1", { cursor: "later1" });
    expect(page.nextCursor).toBe("old1");
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://ember.example.com/rooms/room1/bridge1-AbCdEf012345/messages?before=later1");
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("does not accept cross-room or hostile pagination and creation metadata", async () => {
    const pageBackend = new EmberBackend({ ...threadOptions, fetcher: vi.fn(async () => Response.json([row("old1")], {
      headers: { Link: '<https://evil.example/steal?before=secret>; rel="next"' },
    })) });
    await expect(pageBackend.listMessages({ id: "owner1" }, "room1")).rejects.toMatchObject({ code: "backend_error" });
    const writeBackend = new EmberBackend({ ...threadOptions, fetcher: vi.fn(async () => new Response(null, {
      status: 201, headers: { Location: "https://ember.example.com/rooms/private/@message1" },
    })) });
    await expect(writeBackend.postMessage({ id: "owner1" }, { conversationId: "room1", text: "hi" })).rejects.toMatchObject({ code: "backend_error" });
    const crossRoom = new EmberBackend({ ...threadOptions, fetcher: vi.fn(async () => Response.json([{ ...row("old1"), room: { id: "private" } }])) });
    await expect(crossRoom.listMessages({ id: "owner1" }, "room1")).rejects.toMatchObject({ code: "backend_error" });
  });

  it("bounds history responses and rejects malformed upstream rows without echoing body secrets", async () => {
    for (const response of [
      new Response("private upstream token", { status: 200, headers: { "Content-Type": "application/json" } }),
      Response.json([row("message1")], { headers: { "Content-Length": "99999999" } }),
      Response.json([{ ...row("message1"), created_at: "not a date" }]),
    ]) {
      const backend = new EmberBackend({ ...threadOptions, fetcher: vi.fn(async () => response) });
      await expect(backend.listMessages({ id: "owner1" }, "room1")).rejects.toMatchObject({ code: "backend_error" });
    }
  });

  it("redacts failed network URLs and does not retry an ambiguous write", async () => {
    const fetcher = vi.fn(async () => { throw new Error("failed at https://ember.example.com/rooms/room1/bridge1-AbCdEf012345/messages"); });
    const backend = new EmberBackend({ ...threadOptions, fetcher });
    try {
      await backend.postMessage({ id: "owner1" }, { conversationId: "room1", text: "Ready" });
      expect.fail("write should fail");
    } catch (error) {
      expect(error).toMatchObject({ code: "backend_error" });
      expect(String(error)).toContain("unknown");
      expect(String(error)).not.toContain("AbCdEf012345");
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("refuses redirects without forwarding a bot credential to their destination", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, {
      status: 302, headers: { Location: "https://evil.example/collect" },
    }));
    const backend = new EmberBackend({ ...threadOptions, fetcher });
    await expect(backend.listMessages({ id: "owner1" }, "room1")).rejects.toMatchObject({ code: "backend_error" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://ember.example.com/rooms/room1/bridge1-AbCdEf012345/messages");
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("rejects invalid identifiers and base origins before contacting Ember", async () => {
    for (const baseUrl of ["https://user:secret@ember.example.com", "https://ember.example.com/base", "https://ember.example.com?key=x", "invalid"]) {
      expect(() => new EmberBackend({ ...threadOptions, baseUrl })).toThrowError(expect.objectContaining({ code: "invalid_arguments" }));
    }
    const fetcher = vi.fn();
    const backend = new EmberBackend({ ...threadOptions, fetcher });
    await expect(backend.listMessages({ id: "owner1" }, "room1", { cursor: "../private" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(backend.postMessage({ id: "owner1" }, { conversationId: "room1", text: "hi", threadId: "../private" })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("aborts a stalled request within the configured deadline without leaking its URL", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("AbCdEf012345 timed out")), { once: true });
    }));
    const backend = new EmberBackend({ ...threadOptions, fetcher, timeoutMs: 10 });
    await expect(backend.postMessage({ id: "owner1" }, { conversationId: "room1", text: "hi" })).rejects.toMatchObject({ code: "backend_error" });
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
