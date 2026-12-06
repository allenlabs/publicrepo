import { describe, expect, it, vi } from "vitest";
import { ChatService } from "../../chat-core/src/index";
import { ChatError, type ChatBackend, type ChatErrorCode, type ChatMessage, type PostMessageInput } from "../../chat-contracts/src/index";
import { handleMcpRequest, type McpContext } from "../src/index";

function context(threads = true): McpContext {
  const messages: ChatMessage[] = [];
  const backend: ChatBackend = {
    id: "fixture",
    capabilities: { threads, edits: false, reactions: false, attachments: false, realtime: false },
    async listConversations() { return { items: [{ id: "room-1", name: "general", kind: "channel" }] }; },
    async listMessages(_principal, room, options) {
      return { items: messages.filter(m => m.conversationId === room && (!options?.threadId || m.threadId === options.threadId)) };
    },
    async postMessage(principal, input) {
      const m = { id: "m-1", conversationId: input.conversationId, authorId: principal.id,
        text: input.text, createdAt: "2026-12-01T00:00:00.000Z", ...(input.threadId ? { threadId: input.threadId } : {}) };
      messages.push(m);
      return m;
    },
  };
  const service = new ChatService(backend);
  return { service, principal: { id: "owner-1" }, allowedOrigin: "https://gateway.example.com",
    async authorizeConversation() {},
    async events(method, params) { return { method, params }; },
    send(input: PostMessageInput) { return service.send({ id: "owner-1" }, input); },
  };
}

function rpc(method: string, params: unknown = {}, extraHeaders: Record<string, string> = {}) {
  return new Request("https://gateway.example.com/mcp", { method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) });
}

describe("stateless MCP chat transport", () => {
  it("negotiates the supported legacy transport with tools and events", async () => {
    const res = await handleMcpRequest(rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }), context());
    expect(await res.json()).toMatchObject({ jsonrpc: "2.0", id: 7, result: {
      protocolVersion: "2025-11-25", capabilities: { tools: {}, events: {} },
    } });
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it("rejects a browser origin outside the trusted gateway", async () => {
    expect((await handleMcpRequest(rpc("tools/list", {}, { Origin: "https://evil.example" }), context())).status).toBe(403);
  });

  it("validates a supplied protocol header and JSON-RPC id", async () => {
    expect((await handleMcpRequest(rpc("tools/list", {}, { "MCP-Protocol-Version": "2026-07-28" }), context())).status).toBe(400);
    const invalid = new Request("https://gateway.example.com/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"jsonrpc":"2.0","id":{},"method":"ping"}' });
    expect(await (await handleMcpRequest(invalid, context())).json()).toMatchObject({ error: { code: -32600 } });
  });

  it("acknowledges initialized notifications without returning an RPC body", async () => {
    const req = new Request("https://gateway.example.com/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
    const res = await handleMcpRequest(req, context());
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("advertises only the thread tool supported by the backend", async () => {
    const a = await (await handleMcpRequest(rpc("tools/list"), context(false))).json() as any;
    expect(a.result.tools.map((x: any) => x.name)).toEqual(["list_conversations", "read_conversation", "send_message"]);
    const b = await (await handleMcpRequest(rpc("tools/list"), context())).json() as any;
    expect(b.result.tools.map((x: any) => x.name)).toContain("read_thread");
  });

  it("sends to the requested room/thread under the authenticated principal and can read it", async () => {
    const c = context();
    const sent = await (await handleMcpRequest(rpc("tools/call", { name: "send_message", arguments: { conversation_id: "room-1", text: "reply", thread_id: "parent-1", idempotency_key: "op-1" } }), c)).json() as any;
    expect(sent.result.structuredContent).toMatchObject({ authorId: "owner-1", text: "reply", conversationId: "room-1", threadId: "parent-1" });
    const history = await (await handleMcpRequest(rpc("tools/call", { name: "read_thread", arguments: { conversation_id: "room-1", thread_id: "parent-1" } }), c)).json() as any;
    expect(history.result.structuredContent.items).toHaveLength(1);
  });

  it.each(["read_conversation", "read_thread"])("awaits conversation authorization before %s reads the backend", async name => {
    const c = context();
    let releaseAuthorization!: () => void;
    let authorizationStarted!: () => void;
    const started = new Promise<void>(resolve => { authorizationStarted = resolve; });
    const authorized = new Promise<void>(resolve => { releaseAuthorization = resolve; });
    c.authorizeConversation = vi.fn(async () => { authorizationStarted(); await authorized; });
    const listMessages = vi.spyOn(c.service.backend, "listMessages");
    const pending = handleMcpRequest(rpc("tools/call", { name, arguments: {
      conversation_id: "room-1", ...(name === "read_thread" ? { thread_id: "parent-1" } : {}),
    } }), c);
    await Promise.race([started, pending]);
    expect(c.authorizeConversation).toHaveBeenCalledWith("room-1");
    expect(listMessages).not.toHaveBeenCalled();
    releaseAuthorization();
    const result = await (await pending).json() as any;
    expect(result.result.structuredContent.items).toEqual([]);
    expect(listMessages).toHaveBeenCalledOnce();
  });

  it.each(["read_conversation", "read_thread"])("denies %s without calling the backend when the room is unauthorized", async name => {
    const c = context();
    c.authorizeConversation = vi.fn(async () => { throw new ChatError("permission_denied", "Conversation is not accessible", 403); });
    const listMessages = vi.spyOn(c.service.backend, "listMessages");
    const result = await (await handleMcpRequest(rpc("tools/call", { name, arguments: {
      conversation_id: "private-room", ...(name === "read_thread" ? { thread_id: "private-thread" } : {}),
    } }), c)).json() as any;
    expect(c.authorizeConversation).toHaveBeenCalledWith("private-room");
    expect(listMessages).not.toHaveBeenCalled();
    expect(result.result).toEqual({ isError: true, content: [{ type: "text", text: "Conversation is not accessible" }] });
  });

  it.each(["read_conversation", "read_thread"])("rejects the entire %s page when an adapter returns another conversation", async name => {
    const c = context();
    c.service.backend.listMessages = async () => ({ items: [
      { id: "visible", conversationId: "room-1", authorId: "owner-1", text: "Allowed text", createdAt: "2026-12-01T00:00:00.000Z" },
      { id: "hidden", conversationId: "another-room", authorId: "other-user", text: "PRIVATE_CROSS_ROOM_CONTENT", createdAt: "2026-12-01T00:00:00.000Z" },
    ] });
    const result = await (await handleMcpRequest(rpc("tools/call", { name, arguments: {
      conversation_id: "room-1", ...(name === "read_thread" ? { thread_id: "foreign-thread" } : {}),
    } }), c)).json() as any;
    expect(result.result).toEqual({ isError: true, content: [{ type: "text", text: "Backend request failed" }] });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_CROSS_ROOM_CONTENT");
    expect(result.result).not.toHaveProperty("structuredContent");
  });

  it.each(["read_conversation", "read_thread"])("redacts adapter failure details from %s tool errors", async name => {
    const c = context();
    c.service.backend.listMessages = async () => { throw new ChatError("backend_error", "Credential SECRET_BACKEND_DETAIL failed", 502); };
    const result = await (await handleMcpRequest(rpc("tools/call", { name, arguments: {
      conversation_id: "room-1", ...(name === "read_thread" ? { thread_id: "parent-1" } : {}),
    } }), c)).json() as any;
    expect(result.result).toEqual({ isError: true, content: [{ type: "text", text: "Backend request failed" }] });
    expect(JSON.stringify(result)).not.toContain("SECRET_BACKEND_DETAIL");
  });

  it("keeps a safe uncertain-write instruction inside a tools/call error result", async () => {
    const c = context();
    c.send = async () => { throw new ChatError("backend_error", "SECRET_UPSTREAM_WRITE_DETAIL", 502); };
    const result = await (await handleMcpRequest(rpc("tools/call", { name: "send_message", arguments: {
      conversation_id: "room-1", text: "hello", idempotency_key: "op-1",
    } }), c)).json() as any;
    expect(result.result).toEqual({ isError: true, content: [{ type: "text", text: "Message delivery could not be confirmed; inspect the conversation before retrying" }] });
    expect(JSON.stringify(result)).not.toContain("SECRET_UPSTREAM_WRITE_DETAIL");
  });

  it("requires a stable operation key for writes and rejects extra identity fields", async () => {
    for (const args of [{ conversation_id: "room-1", text: "hello" }, { conversation_id: "room-1", text: "hello", idempotency_key: "op-1", author_id: "someone-else" }]) {
      const result = await (await handleMcpRequest(rpc("tools/call", { name: "send_message", arguments: args }), context())).json() as any;
      expect(result.error?.code ?? (result.result?.isError ? -32602 : null)).toBe(-32602);
    }
  });

  it("keeps event identity parameters intact and rejects unknown RPC methods", async () => {
    const params = { name: "chat.message.created", arguments: { conversation_id: "room-1" }, delivery: { mode: "webhook", url: "https://chatgpt.com/callback" } };
    const result = await (await handleMcpRequest(rpc("events/unsubscribe", params), context())).json() as any;
    expect(result.result).toEqual({ method: "events/unsubscribe", params });
    expect(await (await handleMcpRequest(rpc("server/discover"), context())).json()).toMatchObject({ error: { code: -32601 } });
  });

  describe.each(["events/list", "events/subscribe", "events/unsubscribe"])("%s errors", method => {
    it.each<[ChatErrorCode, number, string]>([
      ["invalid_arguments", -32602, "Invalid event parameters"],
      ["unsupported", -32602, "Unsupported event"],
      ["unauthorized", -32003, "Access revoked"],
      ["permission_denied", -32003, "Conversation is not accessible"],
      ["not_found", -32004, "Event is unavailable"],
      ["backend_error", -32603, "SECRET_STORAGE_DETAIL"],
    ])("returns a numeric JSON-RPC error for %s", async (code, rpcCode, message) => {
      const c = context();
      c.events = async () => { throw new ChatError(code, message); };
      const result = await (await handleMcpRequest(rpc(method), c)).json() as any;
      expect(result).toEqual({ jsonrpc: "2.0", id: 7, error: {
        code: rpcCode, message: code === "backend_error" ? "Backend request failed" : message,
      } });
      expect(result).not.toHaveProperty("result");
    });

    it("preserves numeric profile errors and their selected public data", async () => {
      const c = context();
      c.events = async () => { throw { code: -32015, message: "Callback verification failed", data: { reason: "challenge_failed" } }; };
      expect(await (await handleMcpRequest(rpc(method), c)).json()).toEqual({ jsonrpc: "2.0", id: 7,
        error: { code: -32015, message: "Callback verification failed", data: { reason: "challenge_failed" } },
      });
    });

    it("redacts unexpected failures into an internal JSON-RPC error", async () => {
      const c = context();
      c.events = async () => { throw new Error("SECRET_UNEXPECTED_DETAIL"); };
      expect(await (await handleMcpRequest(rpc(method), c)).json()).toEqual({ jsonrpc: "2.0", id: 7,
        error: { code: -32603, message: "Internal error" },
      });
    });
  });

  it("rejects malformed JSON, batch calls and oversized bodies", async () => {
    for (const body of ["{", "[]"]) {
      const res = await handleMcpRequest(new Request("https://gateway.example.com/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body }), context());
      expect(res.status).toBe(400);
    }
    const res = await handleMcpRequest(new Request("https://gateway.example.com/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "x".repeat(65537) }), context());
    expect(res.status).toBe(413);
  });
});
