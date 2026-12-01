import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { runSmoke } from "./smoke.mjs";

// The unchanged production bundle and D1 implementation run in workerd.
// Reuse the native smoke assertions without starting Wrangler's development UI.
const workerPath = fileURLToPath(new URL("../apps/worker/dist/index.js", import.meta.url));
const token = "native-integration-local-service-token";
const mf = new Miniflare(convertV4MiniflareOptions({
  name: "native-gateway",
  modulesRoot: dirname(workerPath),
  modules: [{ type: "ESModule", path: workerPath }],
  compatibilityDate: "2026-11-01",
  compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
  d1Databases: ["DB"],
  bindings: { CHAT_BACKEND: "d1", CHAT_ACTOR_ID: "U_GATEWAY", CHAT_API_TOKEN: token, MCP_ENABLED: "false" },
  outboundService: async () => { throw new Error("Native smoke must not contact an external service"); },
}));

try {
  const db = await mf.getD1Database("DB");
  const migration = await readFile(new URL("../apps/worker/migrations/0001_init.sql", import.meta.url), "utf8");
  // This migration has no embedded semicolons; include its tables, indexes and seed.
  for (const statement of migration.split(";").map(value => value.trim()).filter(Boolean)) {
    await db.prepare(statement).run();
  }
  await runSmoke({
    origin: "http://127.0.0.1:8799", token,
    fetcher: (url, init) => mf.dispatchFetch(url, init),
  });
} finally {
  await mf.dispose();
}
