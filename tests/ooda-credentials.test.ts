import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { OodaHostContext } from "@unblocklabs/ooda-sdk";
import { eventually, oodaMemory } from "./fixtures/ooda-memory.js";
import { DEFAULTS } from "../src/defaults.js";

const ENDPOINT = DEFAULTS.decisionModel.endpoint;
const WARNING = /memory_whisperer is enabled but no decision-model credential resolves/u;

/** Isolates the ambient Codex key: each case sets exactly the environment it is about. */
function codexEnv(t: TestContext, value: string | undefined) {
  const previous = process.env.CODEX_LB_API_KEY;
  if (value === undefined) delete process.env.CODEX_LB_API_KEY;
  else process.env.CODEX_LB_API_KEY = value;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_LB_API_KEY;
    else process.env.CODEX_LB_API_KEY = previous;
  });
}

/** Records every decision request's bearer token; answers every question with a low, well-formed score. */
function decisionTokens(t: TestContext) {
  const tokens: string[] = [];
  t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    tokens.push(new Headers(init?.headers).get("authorization") ?? "");
    const body = JSON.parse(String(init?.body)) as { questions?: Record<string, { type: string }> };
    const model = "liquid/d1.2-ultra-20261116";
    if (String(url).endsWith("/v1/extractions")) return Response.json({ model, answers: { topics: { type: "list", value: [] } } });
    return Response.json({ model, answers: Object.fromEntries(Object.keys(body.questions ?? {}).map(key => [
      key, { type: "noul", noul: 0.05 },
    ])) });
  });
  return tokens;
}

/** An OODA host with (or, when `lookup` is omitted, without) the optional `resolveProviderCredential` capability. */
async function host(t: TestContext, decisionModel: Record<string, unknown>,
  lookup?: (options: { provider?: string; baseUrl?: string }) => string | undefined) {
  const warnings: string[] = [], lookups: unknown[] = [];
  const overrides = {
    logger: { debug() {}, info() {}, error() { assert.fail("Unexpected error log"); },
      warn(message: string) { warnings.push(message); } },
    ...(lookup ? { resolveProviderCredential(options: { provider?: string; baseUrl?: string }) {
      lookups.push(options);
      return lookup(options);
    } } : {}),
  } as Partial<OodaHostContext>;
  const h = await oodaMemory(t, {
    decisionModel: { enabled: true, ...decisionModel },
    memoryWhisperer: { enabled: true, corpora: ["memory"], mode: "v2", cooldownTurns: 0 },
  }, "slack", overrides);
  writeFileSync(join(h.workspace, "MEMORY.md"), "# Source\n\nThe cobalt lantern needs a velvet fuse.\n");
  return { h, warnings, lookups };
}

/** Every decision request carried exactly this bearer key (and at least one request was made). */
function onlyBearer(tokens: readonly string[], key: string) {
  assert.ok(tokens.length > 0, "the memory whisperer reached the decision model");
  assert.deepEqual([...new Set(tokens)], [`Bearer ${key}`]);
}

const keyDir = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "unblock-ooda-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("OODA resolves decision credentials through host.resolveProviderCredential({ baseUrl }) when nothing explicit or ambient is set", async t => {
  codexEnv(t, undefined);
  const tokens = decisionTokens(t);
  const { h, warnings, lookups } = await host(t, {}, ({ baseUrl }) => baseUrl === ENDPOINT ? "host-provider-key" : undefined);
  await h.service.start();
  await h.wake("Where is the cobalt lantern velvet fuse?", { runId: "host-key" });
  onlyBearer(tokens, "host-provider-key");
  assert.ok(lookups.length > 0);
  assert.ok(lookups.every(options => JSON.stringify(options) === JSON.stringify({ baseUrl: ENDPOINT })), JSON.stringify(lookups));
  assert.deepEqual(warnings.filter(message => WARNING.test(message)), [], "a host-resolved key never warns at startup");
  assert.ok(warnings.every(message => !message.includes("host-provider-key")), "the host key is never logged");
});

test("an existing ambient CODEX_LB_API_KEY outranks OODA host credentials, which never get consulted", async t => {
  codexEnv(t, "ambient-codex-key");
  const tokens = decisionTokens(t);
  const ambient = await host(t, {}, () => "host-provider-key");
  await ambient.h.service.start();
  await ambient.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "env-over-host" });
  onlyBearer(tokens, "ambient-codex-key");
  assert.deepEqual(ambient.lookups, [], "a resolved ambient key never consults the host");
  assert.deepEqual(ambient.warnings.filter(message => WARNING.test(message)), []);
});

test("OODA memory_search and review tools use the same host credential as automatic recall", async t => {
  codexEnv(t, undefined);
  const tokens = decisionTokens(t);
  const hosted = await host(t, {}, ({ baseUrl }) => baseUrl === ENDPOINT ? "host-provider-key" : undefined);
  await hosted.h.service.start();
  // The fake judge scores every passage low, so success is the decision ranking reaching the model with the host key.
  const search = await eventually(() => hosted.h.call("memory_search", { query: "cobalt lantern velvet fuse", corpora: ["memory"] }),
    () => tokens.length > 0);
  assert.equal(search.rankingMode, "decision", JSON.stringify(search));
  onlyBearer(tokens, "host-provider-key");
  const cluster = await hosted.h.call("memory_review_cluster", { clusterId: "a0a0a0a0a0" });
  assert.doesNotMatch(String(cluster.reason), /API key not configured/u, "review tools see the host credential");
  assert.match(String(cluster.reason), /Cluster missing or stale/u, JSON.stringify(cluster));
  assert.equal((await hosted.h.call("memory_audit_quality", { after: { documentId: 0, seq: 0 } })).status, "ok");
  await hosted.h.service.stop();

  // Without any credential the same tools report it missing instead of judging.
  tokens.length = 0;
  const none = await host(t, {}, () => undefined);
  await none.h.service.start();
  assert.match(String((await none.h.call("memory_review_cluster", { clusterId: "a0a0a0a0a0" })).reason), /API key not configured/u);
  const unjudged = await none.h.call("memory_search", { query: "cobalt lantern velvet fuse", corpora: ["memory"] });
  assert.notEqual(unjudged.rankingMode, "decision", JSON.stringify(unjudged));
  assert.deepEqual(tokens, [], "no credential never reaches the decision model");
});

test("explicit OODA apiKey and apiKeyFile take precedence over the host, and a missing explicit file stays fail-closed", async t => {
  codexEnv(t, "ambient-codex-key");
  const tokens = decisionTokens(t);
  const inline = await host(t, { apiKey: "inline-config-key" }, () => "host-provider-key");
  await inline.h.service.start();
  await inline.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "inline" });
  onlyBearer(tokens, "inline-config-key");
  assert.deepEqual(inline.lookups, [], "an inline key never consults the host");
  await inline.h.service.stop();

  tokens.length = 0;
  const dir = keyDir(t), apiKeyFile = join(dir, "decision.key");
  writeFileSync(apiKeyFile, "file-config-key\n");
  const file = await host(t, { apiKeyFile }, () => "host-provider-key");
  await file.h.service.start();
  await file.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "file" });
  onlyBearer(tokens, "file-config-key");
  assert.deepEqual(file.lookups, [], "an explicit key file never consults the host");
  await file.h.service.stop();

  tokens.length = 0;
  const missing = await host(t, { apiKeyFile: join(dir, "absent.key") }, () => "host-provider-key");
  await missing.h.service.start();
  const warning = (await eventually(() => missing.warnings.filter(message => WARNING.test(message)), found => found.length > 0))[0]!;
  assert.match(warning, /decisionModel\.apiKeyFile is set but missing, empty or unreadable and never falls back/u);
  assert.ok(!warning.includes("absent.key") && !warning.includes(dir), "the key file path is never logged");
  await missing.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "missing-file" });
  assert.deepEqual(tokens, [], "a missing explicit key file never selects the host or ambient key");
  assert.deepEqual(missing.lookups, []);
  assert.equal(missing.warnings.filter(message => WARNING.test(message)).length, 1, "the warning is startup-only, not per turn");
});

test("an enabled OODA memory_whisperer warns once at startup when no credential resolves, naming only supported routes", async t => {
  codexEnv(t, undefined);
  const tokens = decisionTokens(t);
  // An older host without the capability, no explicit key and no ambient key.
  const legacy = await host(t, {});
  await legacy.h.service.start();
  const warning = (await eventually(() => legacy.warnings.filter(message => WARNING.test(message)), found => found.length > 0))[0]!;
  for (const hint of ["decisionModel.apiKeyFile", "CODEX_LB_API_KEY", new URL(ENDPOINT).origin]) {
    assert.ok(warning.includes(hint), `${hint} missing from: ${warning}`);
  }
  assert.ok(!warning.includes("runtime.providers"), "a host without resolveProviderCredential is never told to configure it");
  await legacy.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "no-key" });
  assert.deepEqual(tokens, []);
  assert.equal(legacy.warnings.filter(message => WARNING.test(message)).length, 1, "per-turn skips stay quiet");
  await legacy.h.service.stop();

  // A host whose capability throws is treated as unavailable: still a warning, never the thrown text.
  const throwing = await host(t, {}, () => { throw new Error("sk-leaked-secret"); });
  await throwing.h.service.start();
  const capable = (await eventually(() => throwing.warnings.filter(message => WARNING.test(message)), found => found.length > 0))[0]!;
  assert.ok(capable.includes("runtime.providers"), `a host with the capability names its route: ${capable}`);
  assert.ok(throwing.warnings.every(message => !message.includes("sk-leaked-secret")));
  await throwing.h.service.stop();

  // The same older host is quiet once the ambient Codex key exists.
  codexEnv(t, "ambient-codex-key");
  const ambient = await host(t, {});
  await ambient.h.service.start();
  await ambient.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "ambient" });
  await nextTurn();
  onlyBearer(tokens, "ambient-codex-key");
  assert.deepEqual(ambient.warnings.filter(message => WARNING.test(message)), []);
});
