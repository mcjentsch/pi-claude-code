import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

const opus = getBuiltinModels("anthropic").find((model) => model.id === "claude-opus-5-5")!;

/** Loads a fresh catalog module against an agent directory and a default ~/.pi/agent holding these models-store.json files. */
async function loadCatalog(store: string | undefined, defaultStore?: string): Promise<typeof import("../src/model-catalog.ts")> {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-catalog-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME;
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.HOME = root;
  try {
    if (store !== undefined) await writeFile(join(root, "models-store.json"), store);
    if (defaultStore !== undefined) {
      await mkdir(join(root, ".pi/agent"), { recursive: true });
      await writeFile(join(root, ".pi/agent/models-store.json"), defaultStore);
    }
    return await import(`../src/model-catalog.ts?${root}`);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
}

const row = (id: string) => ({ value: id, resolvedModel: id, displayName: "Test", description: "Test" });

test("models newer than Pi's bundled catalog take their details from Pi's stored catalog", async () => {
  const catalog = await loadCatalog(JSON.stringify({
    anthropic: {
      models: [
        { ...opus, id: "claude-test-new", name: "Claude Test New", contextWindow: 1_000_000, maxTokens: 128_000 },
        { ...opus, contextWindow: 1 },
      ],
    },
  }));
  // Before any discovery, as when Pi restores its cached model list.
  assert.equal(catalog.supportsNativeToolChanges("claude-test-new"), true);
  const model = catalog.modelFromDiscovery(row("claude-test-new"));
  assert.equal(model.name, "Claude Test New");
  assert.equal(model.provider, "claude-code");
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.maxTokens, 128_000);
  assert.deepEqual(model.cost, opus.cost);
  // The bundled entry wins, so a stale store cannot override a newer Pi.
  assert.equal(catalog.modelFromDiscovery(row("claude-opus-5-5")).contextWindow, opus.contextWindow);
});

test("an agent directory without an Anthropic catalog uses the default agent directory's", async () => {
  const stored = (contextWindow: number) =>
    JSON.stringify({ anthropic: { models: [{ ...opus, id: "claude-test-new", contextWindow }] } });
  for (const [own, expected] of [['{"claude-code":{"models":[]}}', 500_000], [stored(700_000), 700_000]] as const) {
    const catalog = await loadCatalog(own, stored(500_000));
    assert.equal(catalog.modelFromDiscovery(row("claude-test-new")).contextWindow, expected);
  }
});

test("a missing or unusable stored catalog falls back to generic details", async () => {
  for (const store of [
    undefined,
    "{not json",
    "null",
    "{}",
    '{"anthropic":{}}',
    '{"anthropic":{"models":{}}}',
    '{"anthropic":{"models":[null]}}',
  ]) {
    const catalog = await loadCatalog(store);
    assert.equal(catalog.modelFromDiscovery(row("claude-test-new")).contextWindow, 200_000, String(store));
  }
});
