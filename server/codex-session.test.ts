import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CodexSessionReader,
  codexFoldToResponse,
  createEmptyCodexFold,
  foldCodexLine,
} from "./codex-session.ts";

test("foldCodexLine deduplicates repeated totals and separates cached input from fresh input", () => {
  const state = createEmptyCodexFold();
  const lines = [
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "hello" } }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 258400,
          total_token_usage: {
            input_tokens: 20000,
            cached_input_tokens: 15000,
            cache_write_input_tokens: 0,
            output_tokens: 500,
            reasoning_output_tokens: 100,
            total_tokens: 20500,
          },
          last_token_usage: {
            input_tokens: 20000,
            cached_input_tokens: 15000,
            cache_write_input_tokens: 0,
            output_tokens: 500,
            reasoning_output_tokens: 100,
            total_tokens: 20500,
          },
        },
      },
    }),
    // Duplicate cumulative total (rate-limit-only update): must not increment steps
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 258400,
          total_token_usage: {
            input_tokens: 20000,
            cached_input_tokens: 15000,
            cache_write_input_tokens: 0,
            output_tokens: 500,
            reasoning_output_tokens: 100,
            total_tokens: 20500,
          },
          last_token_usage: {
            input_tokens: 20000,
            cached_input_tokens: 15000,
            cache_write_input_tokens: 0,
            output_tokens: 500,
            reasoning_output_tokens: 100,
            total_tokens: 20500,
          },
        },
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 258400,
          total_token_usage: {
            input_tokens: 120000,
            cached_input_tokens: 114000,
            cache_write_input_tokens: 0,
            output_tokens: 1500,
            reasoning_output_tokens: 400,
            total_tokens: 121500,
          },
          last_token_usage: {
            input_tokens: 100000,
            cached_input_tokens: 99000,
            cache_write_input_tokens: 0,
            output_tokens: 1000,
            reasoning_output_tokens: 300,
            total_tokens: 101000,
          },
        },
      },
    }),
  ];

  for (const line of lines) foldCodexLine(state, line);
  const res = codexFoldToResponse(state);

  assert.equal(res.status, "available");
  assert.equal(res.provider, "codex");
  assert.equal(res.model, "gpt-6-astra");
  assert.equal(res.turns, 1);
  assert.equal(res.steps, 2);
  assert.equal(res.totals.input, 120000);
  assert.equal(res.totals.freshInput, 6000);
  assert.equal(res.totals.cacheRead, 114000);
  assert.equal(res.totals.output, 1500);
  assert.equal(res.totals.reasoning, 400);
  assert.equal(res.totals.cacheHitPct, 95);
  assert.equal(res.lastStep?.cacheHitPct, 99);
  assert.equal(res.context?.used, 101000);
  assert.equal(res.context?.max, 258400);
  assert.equal(res.context?.usedPct, 39);
});

test("CodexSessionReader incrementally reads rollout files from sessions directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-metrics-test-"));
  try {
    const sid = "01a21feb-d73d-7313-a822-f64ce57fd594";
    const dir = join(root, "sessions", "2026", "11", "28");
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, `rollout-2026-11-28T02-11-19-${sid}.jsonl`);

    const line1 = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 258400,
          total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200, total_tokens: 10200 },
          last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200, total_tokens: 10200 },
        },
      },
    });
    await writeFile(filePath, `${line1}\n`, "utf8");

    const reader = new CodexSessionReader(root);
    const first = await reader.read(sid);
    assert.equal(first.status, "available");
    assert.equal(first.steps, 1);
    assert.equal(first.totals.cacheHitPct, 80);

    const line2 = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 258400,
          total_token_usage: { input_tokens: 30000, cached_input_tokens: 27000, output_tokens: 600, total_tokens: 30600 },
          last_token_usage: { input_tokens: 20000, cached_input_tokens: 19000, output_tokens: 400, total_tokens: 20400 },
        },
      },
    });
    await writeFile(filePath, `${line1}\n${line2}\n`, "utf8");

    const second = await reader.read(sid);
    assert.equal(second.status, "available");
    assert.equal(second.steps, 2);
    assert.equal(second.totals.cacheHitPct, 90);
    assert.equal(second.lastStep?.cacheHitPct, 95);
    reader.clear();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
