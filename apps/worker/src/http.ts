import { ChatError } from "@allenlabs/chat-contracts";

export async function equalSecret(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const x = new Uint8Array(a); const y = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i]! ^ y[i]!;
  return difference === 0;
}

/** Buffer at most maxBytes before an external parser sees the request. Bytes are never text-decoded. */
export async function boundedRequest(request: Request, maxBytes = 64 * 1024): Promise<Request> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid request byte limit");
  if (request.method === "GET" || request.method === "HEAD") return request;

  const rawLength = request.headers.get("Content-Length");
  let declaredLength: number | undefined;
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength) || request.headers.has("Transfer-Encoding")) {
      throw new ChatError("invalid_arguments", "Invalid Content-Length", 400);
    }
    declaredLength = Number(rawLength);
    if (declaredLength > maxBytes) throw new ChatError("invalid_arguments", "Request too large", 413);
  }
  if (!request.body) {
    if (declaredLength !== undefined && declaredLength !== 0) {
      throw new ChatError("invalid_arguments", "Content-Length does not match request body", 400);
    }
    return request;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); }
      catch { throw new ChatError("invalid_arguments", "Invalid request body", 400); }
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBytes) {
        // A broken cancellation handler must not hide the size error or delay rejection.
        void reader.cancel().catch(() => {});
        throw new ChatError("invalid_arguments", "Request too large", 413);
      }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  if (declaredLength !== undefined && declaredLength !== length) {
    throw new ChatError("invalid_arguments", "Content-Length does not match request body", 400);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new Request(request, { body: bytes });
}

export async function readJson(request: Request, maxBytes = 256 * 1024): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new ChatError("invalid_arguments", "application/json required", 415);
  }
  if (Number(request.headers.get("content-length")) > maxBytes) throw new ChatError("invalid_arguments", "Request too large", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new ChatError("invalid_arguments", "Request body required");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      length += value.byteLength;
      if (length > maxBytes) { await reader.cancel(); throw new ChatError("invalid_arguments", "Request too large", 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ChatError("invalid_arguments", "Invalid JSON body"); }
}
