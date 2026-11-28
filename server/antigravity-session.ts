/**
 * Reads per-session token, cache-hit, context window, and timing metrics from
 * Antigravity CLI's local SQLite conversation store (`~/.gemini/antigravity-cli/conversations/<id>.db`).
 *
 * Zero external dependencies: uses Node 22's built-in `node:sqlite` and a small
 * protobuf wire reader tailored to `gen_metadata` and `steps`.
 */
import { statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ContextWindow, SessionMetricsResponse, TimingSummary, TokenBucket } from "../shared/contracts.ts";
import { computeCacheHitPct } from "../shared/format.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP_USER_PROMPT = 14;
const STEP_TOOL_CALL = 132;
const MIN_DECODE_MS = 250;
const textDecoder = new TextDecoder();

export type WireField = [fieldNumber: number, value: number | Uint8Array];

/** Decodes top-level fields of a protobuf message without requiring a .proto schema. */
export function decodeWireFields(buf: Uint8Array): WireField[] {
  const out: WireField[] = [];
  let pos = 0;

  const readVarint = (): bigint | null => {
    let result = 0n;
    let shift = 0n;
    while (pos < buf.length) {
      const b = buf[pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) return null;
    }
    return null;
  };

  while (pos < buf.length) {
    const tagRaw = readVarint();
    if (tagRaw === null) break;
    const tag = Number(tagRaw);
    const fieldNumber = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNumber <= 0) break;

    if (wireType === 0) {
      const val = readVarint();
      if (val === null) break;
      const num = Number(BigInt.asIntN(64, val));
      out.push([fieldNumber, Number.isSafeInteger(num) ? num : 0]);
    } else if (wireType === 2) {
      const lenRaw = readVarint();
      if (lenRaw === null) break;
      const len = Number(lenRaw);
      if (!Number.isSafeInteger(len) || len < 0 || pos + len > buf.length) break;
      out.push([fieldNumber, buf.subarray(pos, pos + len)]);
      pos += len;
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      pos += 8;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}

function firstField(fields: WireField[], num: number): number | Uint8Array | undefined {
  for (const [k, v] of fields) {
    if (k === num) return v;
  }
  return undefined;
}

function asNonNegInt(val: number | Uint8Array | undefined): number | null {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function asString(val: number | Uint8Array | undefined): string | null {
  if (!(val instanceof Uint8Array)) return null;
  const s = textDecoder.decode(val).trim();
  return s.length > 0 ? s : null;
}

function decodeDurationMs(raw: number | Uint8Array | undefined): number | null {
  if (!(raw instanceof Uint8Array)) return null;
  const fields = decodeWireFields(raw);
  const seconds = asNonNegInt(firstField(fields, 1)) ?? 0;
  const nanos = asNonNegInt(firstField(fields, 2)) ?? 0;
  const ms = seconds * 1000 + nanos / 1_000_000;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function decodeTimestampMs(raw: number | Uint8Array | undefined): number | null {
  if (!(raw instanceof Uint8Array)) return null;
  const fields = decodeWireFields(raw);
  const seconds = asNonNegInt(firstField(fields, 1));
  if (seconds === null || seconds <= 0) return null;
  const nanos = asNonNegInt(firstField(fields, 2)) ?? 0;
  return seconds * 1000 + nanos / 1_000_000;
}

function mergeIntervals(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

export interface DecodedGeneration {
  responseId: string | null;
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number | null;
  contextUsed: number | null;
  contextMax: number | null;
  ttftMs: number | null;
  streamMs: number | null;
  model: string | null;
  modelLabel: string | null;
}

function parseModelUsage(raw: Uint8Array): {
  responseId: string | null;
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number | null;
} | null {
  const fields = decodeWireFields(raw);
  const freshInput = asNonNegInt(firstField(fields, 2)) ?? 0;
  const cacheWrite = asNonNegInt(firstField(fields, 4)) ?? 0;
  const cacheRead = asNonNegInt(firstField(fields, 5)) ?? 0;
  const reasoning = asNonNegInt(firstField(fields, 9));
  const responseOut = asNonNegInt(firstField(fields, 10)) ?? 0;
  const explicitOutput = asNonNegInt(firstField(fields, 3));
  // Field 3 (output_tokens) already includes thinking when reported.
  const output = explicitOutput ?? (reasoning ?? 0) + responseOut;
  const responseId = asString(firstField(fields, 11)) ?? asString(firstField(fields, 7));

  if (freshInput === 0 && cacheRead === 0 && cacheWrite === 0 && output === 0) {
    return null;
  }
  return { responseId, freshInput, cacheRead, cacheWrite, output, reasoning };
}

/** Decodes a single `gen_metadata.data` protobuf blob. */
export function decodeGenerationMetadata(data: Uint8Array): DecodedGeneration | null {
  const top = decodeWireFields(data);
  const innerRaw = firstField(top, 1);
  if (!(innerRaw instanceof Uint8Array)) return null;
  const inner = decodeWireFields(innerRaw);

  let usageRaw = firstField(inner, 4);
  let usage = usageRaw instanceof Uint8Array ? parseModelUsage(usageRaw) : null;

  // Fallback: field 17 (`retry_infos`) -> field 2 (`ModelUsageStats`) when field 4 is absent.
  if (!usage) {
    for (const [f, v] of inner) {
      if (f === 17 && v instanceof Uint8Array) {
        const retryFields = decodeWireFields(v);
        const retryUsage = firstField(retryFields, 2);
        if (retryUsage instanceof Uint8Array) {
          usage = parseModelUsage(retryUsage);
          if (usage) break;
        }
      }
    }
  }
  if (!usage) return null;

  let contextUsed: number | null = null;
  let contextMax: number | null = null;
  const chatStartRaw = firstField(inner, 9);
  if (chatStartRaw instanceof Uint8Array) {
    const chatStart = decodeWireFields(chatStartRaw);
    const ctxRaw = firstField(chatStart, 10);
    if (ctxRaw instanceof Uint8Array) {
      const ctx = decodeWireFields(ctxRaw);
      contextUsed = asNonNegInt(firstField(ctx, 1));
      contextMax = asNonNegInt(firstField(ctx, 4));
    }
  }

  return {
    ...usage,
    contextUsed,
    contextMax,
    ttftMs: decodeDurationMs(firstField(inner, 11)),
    streamMs: decodeDurationMs(firstField(inner, 12)),
    model: asString(firstField(inner, 19)),
    modelLabel: asString(firstField(inner, 21)),
  };
}

export function extractAntigravityConversationId(handle: string | null | undefined): string | null {
  if (!handle) return null;
  const trimmed = handle.trim();
  if (UUID_RE.test(trimmed)) return trimmed;
  if (trimmed.startsWith("plugin:")) {
    try {
      const parsed = JSON.parse(trimmed.slice("plugin:".length)) as {
        data?: { sessionId?: unknown; conversationId?: unknown };
      };
      const candidate = parsed?.data?.sessionId ?? parsed?.data?.conversationId;
      if (typeof candidate === "string" && UUID_RE.test(candidate)) return candidate;
    } catch {
      return null;
    }
  }
  return null;
}

function makeBucket(input: {
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number | null;
}): TokenBucket {
  return {
    input: input.freshInput + input.cacheRead + input.cacheWrite,
    freshInput: input.freshInput,
    cacheRead: input.cacheRead,
    cacheWrite: input.cacheWrite,
    output: input.output,
    reasoning: input.reasoning,
    cacheHitPct: computeCacheHitPct({
      freshInput: input.freshInput,
      cacheRead: input.cacheRead,
      cacheWrite: input.cacheWrite,
    }),
  };
}

export function summarizeAntigravityDb(db: DatabaseSync, fallbackModel?: string | null): SessionMetricsResponse {
  let turns = 0;
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS count FROM steps WHERE step_type = ${STEP_USER_PROMPT}`)
      .get() as { count?: number } | undefined;
    turns = typeof row?.count === "number" ? row.count : 0;
  } catch {
    turns = 0;
  }

  const toolIntervals: Array<[number, number]> = [];
  try {
    const toolRows = db
      .prepare(`SELECT metadata FROM steps WHERE step_type = ${STEP_TOOL_CALL}`)
      .all() as Array<{ metadata?: Uint8Array }>;
    for (const row of toolRows) {
      if (!(row.metadata instanceof Uint8Array)) continue;
      const meta = decodeWireFields(row.metadata);
      const start = decodeTimestampMs(firstField(meta, 32));
      const end = decodeTimestampMs(firstField(meta, 8));
      if (start !== null && end !== null && end >= start) {
        toolIntervals.push([start, end]);
      }
    }
  } catch {
    // Steps table may be absent on empty conversations.
  }

  let genRows: Array<{ idx: number; data: Uint8Array }> = [];
  try {
    genRows = db
      .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx")
      .all() as Array<{ idx: number; data: Uint8Array }>;
  } catch {
    return {
      status: "empty",
      provider: "antigravity",
      reason: "Waiting for first Antigravity model step.",
    };
  }

  const seenResponses = new Set<string>();
  let steps = 0;
  let totalFresh = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let hasReasoning = false;
  let lastStep: TokenBucket | null = null;
  let latestContext: ContextWindow | null = null;
  let latestModel: string | null = fallbackModel ?? null;
  let latestModelLabel: string | null = null;

  let ttftSum = 0;
  let ttftCount = 0;
  let lastTtftMs: number | null = null;
  let streamMsSum = 0;
  let decodeOutputSum = 0;
  let decodeMsSum = 0;

  for (const row of genRows) {
    if (!(row.data instanceof Uint8Array)) continue;
    const decoded = decodeGenerationMetadata(row.data);
    if (!decoded) continue;

    const dedupeKey = decoded.responseId ?? `idx:${row.idx}`;
    if (seenResponses.has(dedupeKey)) continue;
    seenResponses.add(dedupeKey);

    steps += 1;
    totalFresh += decoded.freshInput;
    totalCacheRead += decoded.cacheRead;
    totalCacheWrite += decoded.cacheWrite;
    totalOutput += decoded.output;
    if (decoded.reasoning !== null) {
      totalReasoning += decoded.reasoning;
      hasReasoning = true;
    }

    lastStep = makeBucket({
      freshInput: decoded.freshInput,
      cacheRead: decoded.cacheRead,
      cacheWrite: decoded.cacheWrite,
      output: decoded.output,
      reasoning: decoded.reasoning,
    });

    if (decoded.contextUsed !== null && decoded.contextMax !== null && decoded.contextMax > 0) {
      latestContext = {
        used: decoded.contextUsed,
        max: decoded.contextMax,
        usedPct: Math.min(100, Math.round((decoded.contextUsed / decoded.contextMax) * 100)),
      };
    }

    if (decoded.model) latestModel = decoded.model;
    if (decoded.modelLabel) latestModelLabel = decoded.modelLabel;

    if (decoded.ttftMs !== null) {
      ttftSum += decoded.ttftMs;
      ttftCount += 1;
      lastTtftMs = decoded.ttftMs;
    }
    if (decoded.streamMs !== null && decoded.streamMs > 0) {
      streamMsSum += decoded.streamMs;
      if (decoded.streamMs >= MIN_DECODE_MS && decoded.output > 0) {
        decodeMsSum += decoded.streamMs;
        decodeOutputSum += decoded.output;
      }
    }
  }

  if (steps === 0) {
    return {
      status: "empty",
      provider: "antigravity",
      reason: "No completed Antigravity model calls recorded yet.",
    };
  }

  const toolMs = toolIntervals.length > 0 ? mergeIntervals(toolIntervals) : null;
  const timing: TimingSummary | null =
    ttftCount > 0 || streamMsSum > 0 || toolMs !== null
      ? {
          avgTtftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
          lastTtftMs,
          outputTokensPerSec: decodeMsSum >= MIN_DECODE_MS ? decodeOutputSum / (decodeMsSum / 1000) : null,
          modelMs: streamMsSum > 0 ? streamMsSum : null,
          toolMs,
        }
      : null;

  return {
    status: "available",
    provider: "antigravity",
    model: latestModel,
    modelLabel: latestModelLabel,
    turns: Math.max(turns, 1),
    steps,
    context: latestContext,
    totals: makeBucket({
      freshInput: totalFresh,
      cacheRead: totalCacheRead,
      cacheWrite: totalCacheWrite,
      output: totalOutput,
      reasoning: hasReasoning ? totalReasoning : null,
    }),
    lastStep,
    timing,
    observedAt: new Date().toISOString(),
  };
}

function statOrNull(filePath: string): Stats | null {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

interface CachedSummary {
  fingerprint: string;
  response: SessionMetricsResponse;
}

export class AntigravitySessionReader {
  private readonly conversationsDir: string;
  private readonly summaries = new Map<string, CachedSummary>();

  constructor(baseDir = join(homedir(), ".gemini", "antigravity-cli")) {
    this.conversationsDir = join(baseDir, "conversations");
  }

  read(handle: string | null | undefined, fallbackModel?: string | null): SessionMetricsResponse {
    const conversationId = extractAntigravityConversationId(handle);
    if (!conversationId) {
      return {
        status: "empty",
        provider: "antigravity",
        reason: "Antigravity conversation ID not available yet.",
      };
    }

    const dbPath = join(this.conversationsDir, `${conversationId}.db`);
    const dbStat = statOrNull(dbPath);
    if (!dbStat) {
      this.summaries.delete(conversationId);
      return {
        status: "empty",
        provider: "antigravity",
        reason: "Waiting for Antigravity session database.",
      };
    }

    // SQLite WAL mode lands new rows in `<db>-wal` before checkpointing into the main file,
    // so both files must be unchanged for the previous summary to still be current.
    const walStat = statOrNull(`${dbPath}-wal`);
    const fingerprint = [
      dbStat.ino,
      dbStat.mtimeMs,
      dbStat.size,
      walStat?.ino ?? 0,
      walStat?.mtimeMs ?? 0,
      walStat?.size ?? 0,
      fallbackModel ?? "",
    ].join(":");
    const cached = this.summaries.get(conversationId);
    if (cached?.fingerprint === fingerprint) {
      return cached.response;
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const response = summarizeAntigravityDb(db, fallbackModel);
      this.summaries.set(conversationId, { fingerprint, response });
      return response;
    } catch (err) {
      return {
        status: "empty",
        provider: "antigravity",
        reason: `Could not read Antigravity session DB: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors on read-only handles.
      }
    }
  }

  clear(): void {
    this.summaries.clear();
  }
}
