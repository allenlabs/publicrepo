import { describe, expect, it } from "vitest";
import { ChatError } from "@allenlabs/chat-contracts";
import { boundedRequest } from "../src/http";

function streamedRequest(chunks: Uint8Array[], headers: HeadersInit = {}, method = "POST") {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
    cancel() { cancelled = true; },
  });
  // Node requires duplex for a synthetic streaming request; Workers accepts the same stream.
  const request = new Request("https://gateway.example/oauth/token?test=1", {
    method, headers, body, duplex: "half",
  } as RequestInit & { duplex: "half" });
  return { request, wasCancelled: () => cancelled };
}

describe("bounded OAuth request bodies", () => {
  it.each([-1, 1.5, Infinity, NaN])("rejects an invalid byte cap: %s", async maxBytes => {
    const { request } = streamedRequest([new Uint8Array(1)]);
    await expect(boundedRequest(request, maxBytes)).rejects.toBeInstanceOf(RangeError);
  });

  it("rejects an oversized stream without Content-Length and cancels the unread remainder", async () => {
    const { request, wasCancelled } = streamedRequest([
      new Uint8Array(32_768), new Uint8Array(32_768), new Uint8Array(1), new Uint8Array(100),
    ]);
    await expect(boundedRequest(request)).rejects.toMatchObject({
      name: "ChatError", code: "invalid_arguments", status: 413, message: "Request too large",
    });
    expect(wasCancelled()).toBe(true);
  });

  it("counts actual bytes even when Content-Length claims a smaller body", async () => {
    const { request } = streamedRequest([new Uint8Array(64 * 1024), new Uint8Array(1)], { "Content-Length": "1" });
    await expect(boundedRequest(request)).rejects.toMatchObject({ status: 413 });
  });

  it("rejects an explicitly chunked stream that exceeds the configured cap", async () => {
    const { request } = streamedRequest([new Uint8Array(3), new Uint8Array(2)], { "Transfer-Encoding": "chunked" });
    await expect(boundedRequest(request, 4)).rejects.toMatchObject({ status: 413 });
  });

  it("preserves every binary byte, the method, URL and headers in a fresh readable request", async () => {
    const bytes = new Uint8Array([0, 255, 195, 40, 13, 10, 127, 128]);
    const { request } = streamedRequest([bytes.slice(0, 3), bytes.slice(3)], {
      "Content-Type": "application/octet-stream", "Content-Length": "8", "X-Request-Test": "preserved",
    }, "PUT");
    const result = await boundedRequest(request, 8);
    expect(request.bodyUsed).toBe(true);
    expect(result).not.toBe(request);
    expect(result.bodyUsed).toBe(false);
    expect(result.url).toBe("https://gateway.example/oauth/token?test=1");
    expect(result.method).toBe("PUT");
    expect([...result.headers]).toEqual([...request.headers]);
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes);
  });

  it("preserves URL-encoded form semantics", async () => {
    const request = new Request("https://gateway.example/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code&code=a%2Bb&extra=a+b",
    });
    const form = await (await boundedRequest(request)).formData();
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("a+b");
    expect(form.get("extra")).toBe("a b");
  });

  it("preserves multipart boundaries and binary file content", async () => {
    const bytes = new Uint8Array([0, 255, 128, 195, 40]);
    const form = new FormData();
    form.set("grant_type", "authorization_code");
    form.set("payload", new Blob([bytes], { type: "application/octet-stream" }), "sample.bin");
    const request = new Request("https://gateway.example/oauth/token", { method: "POST", body: form });
    const originalType = request.headers.get("Content-Type");
    const bounded = await boundedRequest(request);
    expect(bounded.headers.get("Content-Type")).toBe(originalType);
    const decoded = await bounded.formData();
    expect(decoded.get("grant_type")).toBe("authorization_code");
    const payload = decoded.get("payload") as File;
    expect(payload.name).toBe("sample.bin");
    expect(new Uint8Array(await payload.arrayBuffer())).toEqual(bytes);
  });

  it.each(["-1", "+1", "1.5", "1e2", "2, 2", "not-a-number"])(
    "rejects an invalid or conflicting Content-Length value: %s", async value => {
      const { request } = streamedRequest([new Uint8Array(2)], { "Content-Length": value });
      await expect(boundedRequest(request)).rejects.toMatchObject({ status: 400 });
    },
  );

  it("rejects a simultaneous Content-Length and Transfer-Encoding", async () => {
    const { request } = streamedRequest([new Uint8Array(2)], { "Content-Length": "2", "Transfer-Encoding": "chunked" });
    await expect(boundedRequest(request)).rejects.toMatchObject({ status: 400 });
  });

  it.each(["1", "3"])("rejects a declared length that differs from the received body: %s", async length => {
    const { request } = streamedRequest([new Uint8Array(2)], { "Content-Length": length });
    await expect(boundedRequest(request)).rejects.toMatchObject({ status: 400 });
  });

  it("rejects a declared oversized body before reading it", async () => {
    const { request } = streamedRequest([new Uint8Array(1)], { "Content-Length": "65537" });
    await expect(boundedRequest(request)).rejects.toMatchObject({ status: 413 });
    expect(request.bodyUsed).toBe(false);
  });

  it.each(["GET", "HEAD"])("leaves %s requests untouched", async method => {
    const request = new Request("https://gateway.example/.well-known/oauth-authorization-server", { method });
    expect(await boundedRequest(request)).toBe(request);
    expect(request.bodyUsed).toBe(false);
  });

  it("preserves an absent body and accepts a real empty body at a zero-byte cap", async () => {
    const absent = new Request("https://gateway.example/oauth/revoke", { method: "POST" });
    expect((await boundedRequest(absent, 0)).body).toBeNull();
    const { request } = streamedRequest([new Uint8Array(0)], { "Content-Length": "0" });
    expect((await (await boundedRequest(request, 0)).arrayBuffer()).byteLength).toBe(0);
  });

  it("redacts stream failures into a controlled client error", async () => {
    const request = new Request("https://gateway.example/oauth/token", {
      method: "POST", duplex: "half",
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("private-url?token=secret")); } }),
    } as RequestInit & { duplex: "half" });
    await expect(boundedRequest(request)).rejects.toEqual(new ChatError("invalid_arguments", "Invalid request body", 400));
  });
});
