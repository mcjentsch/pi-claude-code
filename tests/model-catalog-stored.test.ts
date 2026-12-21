import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

const opus = getBuiltinModels("anthropic").find((model) => model.id === "claude-opus-5-5")!;

/** Loads a fresh catalog module against an agent directory holding this models-store.json. */
async function loadCatalog(store: string | undefined): Promise<typeof import("../src/model-catalog.ts")> {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-catalog-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    if (store !== undefined) await writeFile(join(root, "models-store.json"), store);
    return await import(`../src/model-catalog.ts?${root}`);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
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
