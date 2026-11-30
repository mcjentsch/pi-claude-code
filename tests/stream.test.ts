import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeClaudeProcesses } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { streamClaudeCode } from "../src/stream.ts";
import { prepareFrames, TOOL_PREFIX } from "../src/transcript.ts";

test("hands Pi a tool call for a tool it never declared", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const content = [{type: "tool_use", id: "tool_fake", name: "mcp__pi__aggregate_rum_events", input: {query: "*"}}];
  const events = [
    {type: "message_start", message: {id: "m_fake", model: "claude-opus-5-6", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "tool_use", id: "tool_fake", name: "mcp__pi__aggregate_rum_events", input: {}}},
    {type: "content_block_delta", index: 0, delta: {type: "input_json_delta", partial_json: '{"query":"*"}'}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "tool_use"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_fake", role: "assistant", content, stop_reason: "tool_use", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  try {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
    const stream = streamClaudeCode(
      model,
      {
        systemPrompt: "system",
        messages: [{ role: "user", content: [{ type: "text", text: "count errors" }], timestamp: 0 }],
        tools: [{ name: "mcp__datadog__aggregate_rum_events", description: "Aggregate RUM", parameters: { type: "object" } }],
      } as never,
      { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" } as never,
    );
    const message = await stream.result();
    assert.equal(message.stopReason, "toolUse", message.errorMessage);
    // Replay tags turns with the model that answered, not the requested alias.
    assert.equal(message.responseModel, "claude-opus-5-6");
    assert.deepEqual(
      message.content.map((block) => (block.type === "toolCall" ? [block.name, block.arguments] : block.type)),
      [["aggregate_rum_events", { query: "*" }]],
    );
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

test("passes the output budget to Claude Code, defaulting to the model's maxTokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  if (frame.type !== "user") continue;
  const text = String(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS);
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const content = [{type: "text", text}];
  const events = [
    {type: "message_start", message: {id: "m_fake", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
    {type: "content_block_delta", index: 0, delta: {type: "text_delta", text}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "end_turn"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_fake", role: "assistant", content, stop_reason: "end_turn", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage, uuid: frame.uuid}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  const budgetSeen = async (maxTokens: number | undefined): Promise<string> => {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
    const stream = streamClaudeCode(
      model,
      { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }] } as never,
      { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none", maxTokens } as never,
    );
    const message = await stream.result();
    assert.equal(message.stopReason, "stop", message.errorMessage);
    return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  };

  try {
    // Without a caller budget, Claude Code would fall back to its own, much smaller default.
    assert.equal(await budgetSeen(undefined), "128000");
    assert.equal(await budgetSeen(4096), "4096");
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

test("spawns Claude Code in the session cwd named by Pi's system prompt", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-code-cwd-")));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  if (frame.type !== "user") continue;
  const text = process.cwd();
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const events = [
    {type: "message_start", message: {id: "m_cwd", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
    {type: "content_block_delta", index: 0, delta: {type: "text_delta", text}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "end_turn"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_cwd", role: "assistant", content: [{type: "text", text}], stop_reason: "end_turn", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);
  const first = join(root, "first");
  const second = join(root, "second");
  await Promise.all([mkdir(first), mkdir(second)]);

  const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
  const ask = async (sections: Record<string, string> | undefined, sessionId: string) => {
    const message = await streamClaudeCode(
      model,
      {
        messages: [
          // A later section that quotes a <cwd> block must not redirect the worker.
          { role: "system", content: "", sections: { preamble: "system", ...sections, notes: "<cwd>\n/\n</cwd>" }, timestamp: 0 },
          { role: "user", content: [{ type: "text", text: "where am I" }], timestamp: 0 },
        ],
      } as never,
      { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, sessionId } as never,
    ).result();
    assert.equal(message.stopReason, "stop", message.errorMessage);
    const text = message.content.find((block) => block.type === "text");
    return { cwd: text?.type === "text" ? text.text : undefined, diagnostics: message.diagnostics ?? [] };
  };
  const fallbackDiagnostic = (diagnostics: { type: string; details?: unknown }[]) =>
    diagnostics.find((diagnostic) => diagnostic.type === "claude-code.cwd-fallback")?.details;

  try {
    // Two sessions in one Pi process each get their own directory.
    assert.equal((await ask({ cwd: `<cwd>\n${first}\n</cwd>` }, "first")).cwd, first);
    assert.equal((await ask({ cwd: `<cwd>\n${second}\n</cwd>` }, "second")).cwd, second);

    // Without a cwd section, the worker keeps Pi's process cwd and nothing is reported.
    const unnamed = await ask(undefined, "unnamed");
    assert.equal(unnamed.cwd, await realpath(process.cwd()));
    assert.equal(fallbackDiagnostic(unnamed.diagnostics), undefined);

    // A named but unusable cwd falls back and leaves a diagnostic on the message.
    const missing = join(root, "missing");
    const gone = await ask({ cwd: `<cwd>\n${missing}\n</cwd>` }, "gone");
    assert.equal(gone.cwd, await realpath(process.cwd()));
    assert.deepEqual(fallbackDiagnostic(gone.diagnostics), {
      cwd: missing,
      reason: "not-a-directory",
      fallback: process.cwd(),
    });
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

// Fake `claude` that answers with one tool_use named TOOL_NAME with input TOOL_INPUT (JSON).
const toolUseFake = `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
const fs = await import("node:fs");
if (process.env.SPAWN_LOG) fs.appendFileSync(process.env.SPAWN_LOG, "spawn\\n");
const spawns = process.env.SPAWN_LOG ? fs.readFileSync(process.env.SPAWN_LOG, "utf8").trim().split("\\n").length : 0;
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  if (frame.type !== "user") continue;
  // EXIT_SPAWNS=n: spawns 1..n exit silently. EXIT_AFTER_EVENT: every spawn streams one event, then exits.
  if (spawns > 0 && spawns <= Number(process.env.EXIT_SPAWNS ?? 0)) process.exit(0);
  if (process.env.EXIT_AFTER_EVENT) {
    console.log(JSON.stringify({type: "stream_event", event: {type: "message_start", message: {id: "m", role: "assistant", content: [], usage: {input_tokens: 3, output_tokens: 1}}}}));
    process.exit(0);
  }
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const block = {type: "tool_use", id: "toolu_1", name: process.env.TOOL_NAME, input: {}};
  const json = process.env.TOOL_INPUT;
  for (const event of [
    {type: "message_start", message: {id: "m", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: block},
    {type: "content_block_delta", index: 0, delta: {type: "input_json_delta", partial_json: json}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "tool_use"}, usage},
    {type: "message_stop"}]) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m", role: "assistant", content: [{...block, input: JSON.parse(json)}], stop_reason: "tool_use", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, usage}));
}
`;

async function withToolUseFake(body: (run: (env: Record<string, string>, messages: unknown[]) => Promise<AssistantMessage>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-tool-use-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(executable, toolUseFake, "utf8");
  await chmod(executable, 0o755);
  const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
  try {
    await body(async (env, messages) => {
      const message = await streamClaudeCode(
        model,
        { messages } as never,
        { env: { PI_CLAUDE_CODE_COMMAND: executable, ...env }, timeoutMs: 5_000, cacheRetention: "none" } as never,
      ).result();
      assert.equal(message.stopReason, "toolUse", message.errorMessage);
      return message;
    });
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
}

test("replays a response that ended before any output once on a fresh worker, and not after output", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-retry-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(executable, toolUseFake, "utf8");
  await chmod(executable, 0o755);
  const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
  const run = async (sessionId: string, env: Record<string, string>, messages: unknown[] = [{ role: "user", content: "hi", timestamp: 0 }]) => {
    const log = join(root, `${sessionId}.log`);
    const message = await streamClaudeCode(
      model,
      { messages } as never,
      {
        sessionId,
        env: { PI_CLAUDE_CODE_COMMAND: executable, SPAWN_LOG: log, TOOL_NAME: "x", TOOL_INPUT: "{}", ...env },
        timeoutMs: 5_000,
        cacheRetention: "none",
      } as never,
    ).result();
    return { message, spawns: (await readFile(log, "utf8")).trim().split("\n").length };
  };
  try {
    const retried = await run("exit-first", { EXIT_SPAWNS: "1" });
    assert.equal(retried.message.stopReason, "toolUse", retried.message.errorMessage);
    assert.equal(retried.spawns, 2);

    // A failed turn still reports the tools Claude Code could not see.
    const parameters = { type: "object", properties: {} };
    const broken = await run("exit-always", { EXIT_SPAWNS: "9" }, [
      { role: "system", content: "system", toolsAdded: [{ name: "x".repeat(56), description: "Long", parameters }], timestamp: 0 },
      { role: "user", content: "hi", timestamp: 0 },
    ]);
    assert.equal(broken.message.stopReason, "error");
    assert.equal(broken.spawns, 2);
    assert.ok(broken.message.diagnostics?.some((diagnostic) => diagnostic.type === "claude-code.skipped-tools"));

    const streamed = await run("exit-after-event", { EXIT_AFTER_EVENT: "1" });
    assert.equal(streamed.message.stopReason, "error");
    assert.equal(streamed.spawns, 1);
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

test("reports a tool Claude Code cannot declare in a skipped-tools diagnostic", async () => {
  const parameters = { type: "object", properties: {} };
  const long = "x".repeat(56);
  await withToolUseFake(async (stream) => {
    const message = await stream({ TOOL_NAME: "mcp__pi__bash", TOOL_INPUT: "{}" }, [
      { role: "system", content: "system", toolsAdded: [{ name: "bash", description: "Run", parameters }, { name: long, description: "Long", parameters }], timestamp: 0 },
      { role: "user", content: "hi", timestamp: 0 },
    ]);
    const skipped = message.diagnostics?.find((diagnostic) => diagnostic.type === "claude-code.skipped-tools");
    assert.ok(JSON.stringify(skipped?.details).includes(long));
  });
});

test("maps bare or re-cased names of declared tools to Pi's tool and replays the declared name", async () => {
  const bash = { name: "bash", description: "Run", parameters: { type: "object", properties: { command: { type: "string" } } } };
  await withToolUseFake(async (stream) => {
    const run = async (name: string) => {
      const message = await stream({ TOOL_NAME: name, TOOL_INPUT: '{"command":"ls"}' }, [
        { role: "system", content: "system", toolsAdded: [bash], timestamp: 0 },
        { role: "user", content: "list files", timestamp: 0 },
      ]);
      const replayed = prepareFrames([
        { role: "user", content: "list files", timestamp: 0 },
        message,
        { role: "toolResult", toolCallId: "toolu_1", toolName: "bash", content: [{ type: "text", text: "a" }], isError: false, timestamp: 1 },
      ]);
      return [
        message.content.map((block) => (block.type === "toolCall" ? block.name : block.type)),
        (replayed[1]!.message.content as Array<{ name?: string }>).map((block) => block.name),
      ];
    };
    for (const name of ["bash", "Bash", "mcp__pi__Bash", "mcp__pi__bash"]) {
      assert.deepEqual(await run(name), [["bash"], [`${TOOL_PREFIX}bash`]], name);
    }
    // An unknown name passes through unchanged, so Pi answers "not found" and the model can recover.
    assert.deepEqual(await run("powershell"), [["powershell"], ["powershell"]]);
  });
});

test("parses an array argument the model sent as a JSON string", async () => {
  const ask = { name: "ask", description: "Ask", parameters: { type: "object", properties: { questions: { type: "array" } } } };
  await withToolUseFake(async (stream) => {
    const message = await stream({ TOOL_NAME: "mcp__pi__ask", TOOL_INPUT: JSON.stringify({ questions: '[{"header":"h"}]' }) }, [
      { role: "system", content: "system", toolsAdded: [ask], timestamp: 0 },
      { role: "user", content: "ask me", timestamp: 0 },
    ]);
    const call = message.content.find((block) => block.type === "toolCall");
    assert.deepEqual(call?.arguments, { questions: [{ header: "h" }] });
  });
});
