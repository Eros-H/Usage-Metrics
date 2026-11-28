import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ClaudeSessionReader,
  claudeFoldToResponse,
  createEmptyClaudeFold,
  foldClaudeLine,
} from "./claude-session.ts";

test("foldClaudeLine deduplicates multi-block requests, excludes tool_result turns, and computes cache hit", () => {
  const state = createEmptyClaudeFold();
  const lines = [
    JSON.stringify({ type: "user", message: { role: "user", content: "Inspect the repo" } }),
    // Same requestId emitted twice (thinking block + tool_use block)
    JSON.stringify({
      type: "assistant",
      requestId: "req_1",
      message: {
        id: "msg_1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 900,
          cache_read_input_tokens: 9000,
          output_tokens: 200,
          output_tokens_details: { thinking_tokens: 50 },
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      requestId: "req_1",
      message: {
        id: "msg_1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 900,
          cache_read_input_tokens: 9000,
          output_tokens: 250,
          output_tokens_details: { thinking_tokens: 50 },
        },
      },
    }),
    // Tool result user message must NOT increment turns
    JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    }),
    // Second model step
    JSON.stringify({
      type: "assistant",
      requestId: "req_2",
      message: {
        id: "msg_2",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 50,
          cache_creation_input_tokens: 50,
          cache_read_input_tokens: 9900,
          output_tokens: 400,
          output_tokens_details: { thinking_tokens: 100 },
        },
      },
    }),
  ];

  for (const line of lines) foldClaudeLine(state, line);
  const res = claudeFoldToResponse(state, {
    provider: "claude",
    contextWindowMax: 1_000_000,
    costUsd: 1.25,
  });

  assert.equal(res.status, "available");
  assert.equal(res.provider, "claude");
  assert.equal(res.model, "claude-opus-5-5");
  assert.equal(res.turns, 1);
  assert.equal(res.steps, 2);
  assert.equal(res.totals.freshInput, 150);
  assert.equal(res.totals.cacheWrite, 950);
  assert.equal(res.totals.cacheRead, 18900);
  assert.equal(res.totals.input, 20000);
  assert.equal(res.totals.output, 650);
  assert.equal(res.totals.reasoning, 150);
  assert.equal(res.totals.cacheHitPct, 95);
  assert.equal(res.lastStep?.cacheHitPct, 99);
  assert.equal(res.context?.used, 10400);
  assert.equal(res.context?.max, 1_000_000);
  assert.equal(res.costUsd, 1.25);
});

test("ClaudeSessionReader locates transcript by encoded cwd and reads incrementally", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-metrics-test-"));
  try {
    const cwd = "/tmp/my-repo";
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const sid = "3844dfb1-4b4a-4805-9c3a-517e7dc5f2ee";
    const dir = join(root, "projects", encoded);
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, `${sid}.jsonl`);

    const line1 = JSON.stringify({
      type: "assistant",
      requestId: "req_a",
      message: {
        id: "msg_a",
        model: "claude-sonnet-5-5",
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 9000,
          output_tokens: 300,
        },
      },
    });
    await writeFile(filePath, `${line1}\n`, "utf8");

    const reader = new ClaudeSessionReader(root);
    const first = await reader.read(sid, { provider: "claude", cwd });
    assert.equal(first.status, "available");
    assert.equal(first.steps, 1);
    assert.equal(first.totals.cacheHitPct, 90);

    const line2 = JSON.stringify({
      type: "assistant",
      requestId: "req_b",
      message: {
        id: "msg_b",
        model: "claude-sonnet-5-5",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 9900,
          output_tokens: 200,
        },
      },
    });
    await writeFile(filePath, `${line1}\n${line2}\n`, "utf8");

    const second = await reader.read(sid, { provider: "claude", cwd });
    assert.equal(second.status, "available");
    assert.equal(second.steps, 2);
    assert.equal(second.lastStep?.cacheHitPct, 99);
    reader.clear();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
