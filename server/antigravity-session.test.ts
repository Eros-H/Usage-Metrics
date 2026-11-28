import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  AntigravitySessionReader,
  extractAntigravityConversationId,
  summarizeAntigravityDb,
} from "./antigravity-session.ts";

function varint(n: number): Uint8Array {
  const bytes: number[] = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Uint8Array.from(bytes);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function fVarint(field: number, value: number): Uint8Array {
  return concat(varint((field << 3) | 0), varint(value));
}

function fBytes(field: number, payload: Uint8Array): Uint8Array {
  return concat(varint((field << 3) | 2), varint(payload.length), payload);
}

function fStr(field: number, value: string): Uint8Array {
  return fBytes(field, new TextEncoder().encode(value));
}

function buildGenMetadata(opts: {
  id: string;
  fresh: number;
  cacheRead: number;
  cacheWrite?: number;
  output: number;
  reasoning: number;
  ctxUsed: number;
  ctxMax: number;
  ttftSec: number;
  streamSec: number;
  model: string;
  label: string;
}): Uint8Array {
  const usage = concat(
    fVarint(2, opts.fresh),
    fVarint(3, opts.output),
    opts.cacheWrite ? fVarint(4, opts.cacheWrite) : new Uint8Array(0),
    fVarint(5, opts.cacheRead),
    fVarint(9, opts.reasoning),
    fVarint(10, opts.output - opts.reasoning),
    fStr(11, opts.id),
  );
  const ctx = concat(fVarint(1, opts.ctxUsed), fVarint(4, opts.ctxMax));
  const chatStart = fBytes(10, ctx);
  const inner = concat(
    fBytes(4, usage),
    fBytes(9, chatStart),
    fBytes(11, fVarint(1, opts.ttftSec)),
    fBytes(12, fVarint(1, opts.streamSec)),
    fStr(19, opts.model),
    fStr(21, opts.label),
  );
  return fBytes(1, inner);
}

test("extractAntigravityConversationId handles raw UUID and plugin handles", () => {
  const uuid = "8897303a-cee0-47d2-b7f2-ffdcffc28014";
  assert.equal(extractAntigravityConversationId(uuid), uuid);
  assert.equal(
    extractAntigravityConversationId(`plugin:${JSON.stringify({ version: 1, data: { sessionId: uuid } })}`),
    uuid,
  );
  assert.equal(extractAntigravityConversationId("not-a-uuid"), null);
});

test("summarizeAntigravityDb decodes protobuf generations, deduplicates, and computes cache hit", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);

  // Two user turns + two overlapping tool calls (1000..1004 and 1002..1006 -> 6s union)
  db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)").run(1, 14, new Uint8Array(0));
  db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)").run(2, 14, new Uint8Array(0));
  const tool1 = concat(fBytes(32, fVarint(1, 1000)), fBytes(8, fVarint(1, 1004)));
  const tool2 = concat(fBytes(32, fVarint(1, 1002)), fBytes(8, fVarint(1, 1006)));
  db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)").run(3, 132, tool1);
  db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)").run(4, 132, tool2);

  const g1 = buildGenMetadata({
    id: "resp-1",
    fresh: 2000,
    cacheRead: 8000,
    output: 500,
    reasoning: 200,
    ctxUsed: 10500,
    ctxMax: 512000,
    ttftSec: 1,
    streamSec: 2,
    model: "gemini-4-neon",
    label: "Gemini 4 Neon (High)",
  });
  const g2 = buildGenMetadata({
    id: "resp-2",
    fresh: 1000,
    cacheRead: 99000,
    output: 1000,
    reasoning: 600,
    ctxUsed: 102400,
    ctxMax: 512000,
    ttftSec: 2,
    streamSec: 4,
    model: "gemini-4-neon",
    label: "Gemini 4 Neon (High)",
  });

  // Insert g1 twice to verify responseId deduplication
  db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, g1);
  db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(2, g1);
  db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(3, g2);

  const summary = summarizeAntigravityDb(db);
  db.close();

  assert.equal(summary.status, "available");
  assert.equal(summary.provider, "antigravity");
  assert.equal(summary.turns, 2);
  assert.equal(summary.steps, 2);
  assert.equal(summary.model, "gemini-4-neon");
  assert.equal(summary.modelLabel, "Gemini 4 Neon (High)");
  assert.equal(summary.totals.freshInput, 3000);
  assert.equal(summary.totals.cacheRead, 107000);
  assert.equal(summary.totals.input, 110000);
  assert.equal(summary.totals.output, 1500);
  assert.equal(summary.totals.reasoning, 800);
  assert.equal(summary.totals.cacheHitPct, 97);
  assert.equal(summary.lastStep?.cacheHitPct, 99);
  assert.equal(summary.context?.used, 102400);
  assert.equal(summary.context?.max, 512000);
  assert.equal(summary.context?.usedPct, 20);
  assert.equal(summary.timing?.avgTtftMs, 1500);
  assert.equal(summary.timing?.lastTtftMs, 2000);
  assert.equal(summary.timing?.modelMs, 6000);
  assert.equal(summary.timing?.toolMs, 6000);
  assert.equal(summary.timing?.outputTokensPerSec, 250);
});

test("AntigravitySessionReader stat-caches unchanged DB and invalidates on WAL writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "agy-session-cache-test-"));
  const convId = "8897303a-cee0-47d2-b7f2-ffdcffc28014";
  const convDir = join(root, "conversations");
  await mkdir(convDir, { recursive: true });
  const dbPath = join(convDir, `${convId}.db`);

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)").run(1, 14, new Uint8Array(0));
    db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
      1,
      buildGenMetadata({
        id: "resp-1",
        fresh: 1000,
        cacheRead: 4000,
        output: 200,
        reasoning: 50,
        ctxUsed: 5200,
        ctxMax: 512000,
        ttftSec: 1,
        streamSec: 2,
        model: "gemini-4-neon",
        label: "Gemini 4 Neon",
      }),
    );

    const reader = new AntigravitySessionReader(root);
    const first = reader.read(convId);
    assert.equal(first.status, "available");
    assert.equal(first.steps, 1);

    // Unchanged DB + WAL returns the exact cached response object without re-parsing
    const second = reader.read(convId);
    assert.strictEqual(second, first);

    // Append another generation in WAL mode (without closing/checkpointing) -> must invalidate
    db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
      2,
      buildGenMetadata({
        id: "resp-2",
        fresh: 500,
        cacheRead: 9500,
        output: 300,
        reasoning: 100,
        ctxUsed: 10300,
        ctxMax: 512000,
        ttftSec: 1,
        streamSec: 2,
        model: "gemini-4-neon",
        label: "Gemini 4 Neon",
      }),
    );

    const third = reader.read(convId);
    assert.equal(third.status, "available");
    assert.equal(third.steps, 2);
    assert.notStrictEqual(third, first);
    reader.clear();
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
