/**
 * Incrementally reads per-session token, cache-hit, reasoning, and context metrics
 * from Codex's local rollout JSONL logs (`~/.codex/sessions/**` and `~/.codex/archived_sessions/**`).
 *
 * OpenAI/Codex `input_tokens` includes `cached_input_tokens` and `cache_write_input_tokens`,
 * so fresh input is `max(0, input_tokens - cached_input_tokens - cache_write_input_tokens)`.
 * Repeated cumulative `total_token_usage.total_tokens` events (e.g. rate-limit-only updates)
 * are deduplicated so steps are never over-counted.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ContextWindow, SessionMetricsResponse, TokenBucket } from "../shared/contracts.ts";
import { computeCacheHitPct } from "../shared/format.ts";

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const ROLLOUT_ID_RE = /rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const INDEX_TTL_MS = 15_000;

interface CodexUsageFields {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

interface CodexFoldState {
  model: string | null;
  turns: number;
  steps: number;
  lastCumulativeTotal: number | null;
  contextMax: number | null;
  contextUsed: number | null;
  totals: TokenBucket | null;
  lastStep: TokenBucket | null;
}

interface CachedRollout {
  ino: number;
  offset: number;
  tail: string;
  decoder: StringDecoder;
  state: CodexFoldState;
  busy: Promise<void> | null;
}

function nonNegInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.round(val) : 0;
}

function toCodexBucket(raw: CodexUsageFields | undefined): TokenBucket | null {
  if (!raw || typeof raw !== "object") return null;
  const totalInput = nonNegInt(raw.input_tokens);
  const cacheRead = nonNegInt(raw.cached_input_tokens);
  const cacheWrite = nonNegInt(raw.cache_write_input_tokens);
  const output = nonNegInt(raw.output_tokens);
  const hasReasoning =
    typeof raw.reasoning_output_tokens === "number" && Number.isFinite(raw.reasoning_output_tokens);
  const reasoning = hasReasoning ? nonNegInt(raw.reasoning_output_tokens) : null;
  const freshInput = Math.max(0, totalInput - cacheRead - cacheWrite);

  if (totalInput === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null;

  return {
    input: freshInput + cacheRead + cacheWrite,
    freshInput,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    cacheHitPct: computeCacheHitPct({ freshInput, cacheRead, cacheWrite }),
  };
}

export function createEmptyCodexFold(): CodexFoldState {
  return {
    model: null,
    turns: 0,
    steps: 0,
    lastCumulativeTotal: null,
    contextMax: null,
    contextUsed: null,
    totals: null,
    lastStep: null,
  };
}

/** Processes a single JSONL line from a Codex rollout file into `state`. */
export function foldCodexLine(state: CodexFoldState, line: string): void {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== "{") return;

  let record: Record<string, unknown>;
  try {
    record = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  const type = record.type;
  const payload = record.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object") return;

  if (type === "turn_context") {
    if (typeof payload.model === "string" && payload.model.trim()) {
      state.model = payload.model.trim();
    }
    return;
  }

  if (type !== "event_msg") return;
  const eventType = payload.type;

  if (eventType === "user_message") {
    state.turns += 1;
    return;
  }

  if (eventType !== "token_count") return;
  const info = payload.info as Record<string, unknown> | undefined;
  if (!info || typeof info !== "object") return;

  const modelContextWindow = nonNegInt(info.model_context_window);
  if (modelContextWindow > 0) {
    state.contextMax = modelContextWindow;
  }

  const totalRaw = info.total_token_usage as CodexUsageFields | undefined;
  const lastRaw = info.last_token_usage as CodexUsageFields | undefined;
  const cumulativeTotal =
    typeof totalRaw?.total_tokens === "number" && Number.isFinite(totalRaw.total_tokens)
      ? totalRaw.total_tokens
      : null;

  // Skip repeated cumulative snapshots (rate-limit-only updates).
  if (cumulativeTotal !== null && cumulativeTotal === state.lastCumulativeTotal) {
    return;
  }

  const totalsBucket = toCodexBucket(totalRaw);
  const lastBucket = toCodexBucket(lastRaw);
  if (!totalsBucket && !lastBucket) return;

  if (cumulativeTotal !== null) {
    state.lastCumulativeTotal = cumulativeTotal;
  }
  state.steps += 1;

  if (totalsBucket) {
    state.totals = totalsBucket;
  }
  if (lastBucket) {
    state.lastStep = lastBucket;
    const lastTotalTokens = nonNegInt(lastRaw?.total_tokens);
    state.contextUsed = lastTotalTokens > 0 ? lastTotalTokens : lastBucket.input + lastBucket.output;
  }
}

export function codexFoldToResponse(
  state: CodexFoldState,
  fallbackModel?: string | null,
): SessionMetricsResponse {
  if (!state.totals && !state.lastStep) {
    return {
      status: "empty",
      provider: "codex",
      reason: "No Codex token usage recorded yet.",
    };
  }

  const totals = state.totals ?? state.lastStep!;
  let context: ContextWindow | null = null;
  if (state.contextUsed !== null && state.contextMax !== null && state.contextMax > 0) {
    context = {
      used: state.contextUsed,
      max: state.contextMax,
      usedPct: Math.min(100, Math.round((state.contextUsed / state.contextMax) * 100)),
    };
  }

  return {
    status: "available",
    provider: "codex",
    model: state.model ?? fallbackModel ?? null,
    modelLabel: null,
    turns: Math.max(state.turns, state.steps > 0 ? 1 : 0),
    steps: state.steps,
    context,
    totals,
    lastStep: state.lastStep,
    timing: null,
    observedAt: new Date().toISOString(),
  };
}

export class CodexSessionReader {
  private readonly codexHome: string;
  private readonly pathIndex = new Map<string, string>();
  private readonly fileCache = new Map<string, CachedRollout>();
  private lastIndexedAt = 0;
  private indexing: Promise<void> | null = null;

  constructor(codexHome = process.env.CODEX_HOME || join(homedir(), ".codex")) {
    this.codexHome = codexHome;
  }

  private async isFile(filePath: string): Promise<boolean> {
    try {
      return (await stat(filePath)).isFile();
    } catch {
      return false;
    }
  }

  private async scanDir(rootDir: string): Promise<void> {
    let entries: string[];
    try {
      entries = (await readdir(rootDir, { recursive: true })) as string[];
    } catch {
      return;
    }
    for (const rel of entries) {
      const match = ROLLOUT_ID_RE.exec(rel);
      if (match?.[1]) {
        this.pathIndex.set(match[1], join(rootDir, rel));
      }
    }
  }

  private async ensureIndexed(force = false): Promise<void> {
    if (this.indexing) return this.indexing;
    if (!force && Date.now() - this.lastIndexedAt < INDEX_TTL_MS) return;

    this.indexing = (async () => {
      await this.scanDir(join(this.codexHome, "sessions"));
      await this.scanDir(join(this.codexHome, "archived_sessions"));
      this.lastIndexedAt = Date.now();
    })();

    try {
      await this.indexing;
    } finally {
      this.indexing = null;
    }
  }

  async locate(sessionId: string): Promise<string | null> {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const cached = this.pathIndex.get(sessionId);
    if (cached && (await this.isFile(cached))) return cached;

    await this.ensureIndexed(true);
    const found = this.pathIndex.get(sessionId);
    if (found && (await this.isFile(found))) return found;
    return null;
  }

  private async advance(filePath: string, entry: CachedRollout): Promise<void> {
    const info = await stat(filePath);
    if (info.ino !== entry.ino || info.size < entry.offset) {
      entry.ino = info.ino;
      entry.offset = 0;
      entry.tail = "";
      entry.decoder = new StringDecoder("utf8");
      entry.state = createEmptyCodexFold();
    }
    if (info.size === entry.offset) return;

    const start = entry.offset;
    const end = info.size - 1;
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(filePath, { start, end });
      stream.on("data", (chunk) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        entry.offset += buf.length;
        const text = entry.tail + entry.decoder.write(buf);
        const lines = text.split(/\r?\n/);
        entry.tail = lines.pop() ?? "";
        for (const line of lines) {
          foldCodexLine(entry.state, line);
        }
      });
      stream.on("error", reject);
      stream.on("end", resolve);
    });

    // If the file ends on a complete JSON object without trailing newline, try parsing tail on next flush only if valid.
    if (entry.tail.trim().endsWith("}")) {
      try {
        JSON.parse(entry.tail);
        foldCodexLine(entry.state, entry.tail);
        entry.tail = "";
      } catch {
        // Partial line still being written; keep in tail.
      }
    }
  }

  async read(sessionId: string | null | undefined, fallbackModel?: string | null): Promise<SessionMetricsResponse> {
    if (!sessionId) {
      return {
        status: "empty",
        provider: "codex",
        reason: "Codex session ID not available yet.",
      };
    }

    const filePath = await this.locate(sessionId);
    if (!filePath) {
      return {
        status: "empty",
        provider: "codex",
        reason: "Waiting for Codex rollout log.",
      };
    }

    let entry = this.fileCache.get(filePath);
    if (!entry) {
      entry = {
        ino: -1,
        offset: 0,
        tail: "",
        decoder: new StringDecoder("utf8"),
        state: createEmptyCodexFold(),
        busy: null,
      };
      this.fileCache.set(filePath, entry);
    }

    if (entry.busy) {
      await entry.busy;
    } else {
      const work = this.advance(filePath, entry).finally(() => {
        if (entry) entry.busy = null;
      });
      entry.busy = work;
      await work;
    }

    return codexFoldToResponse(entry.state, fallbackModel);
  }

  clear(): void {
    this.pathIndex.clear();
    this.fileCache.clear();
    this.lastIndexedAt = 0;
  }
}
