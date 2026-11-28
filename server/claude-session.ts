/**
 * Incrementally reads per-session token, cache-hit, reasoning, and context metrics
 * from Claude Code's local JSONL transcripts (`~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`).
 *
 * Also handles Claude-backed providers such as `deepseek` and `deepseek-sweeps`.
 * Unlike OpenAI/Codex, Anthropic's `input_tokens` excludes `cache_read_input_tokens`
 * and `cache_creation_input_tokens`. Multi-block assistant entries sharing a `requestId`
 * (or `message.id`) are deduplicated into a single model step.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  ContextWindow,
  SessionMetricsResponse,
  SupportedProvider,
  TokenBucket,
} from "../shared/contracts.ts";
import { computeCacheHitPct } from "../shared/format.ts";

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

interface ClaudeStepRecord {
  key: string;
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number | null;
}

export interface ClaudeFoldState {
  model: string | null;
  turns: number;
  stepsByKey: Map<string, ClaudeStepRecord>;
  lastStepKey: string | null;
}

interface CachedTranscript {
  ino: number;
  offset: number;
  tail: string;
  decoder: StringDecoder;
  state: ClaudeFoldState;
  busy: Promise<void> | null;
}

function nonNegInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.round(val) : 0;
}

function inferClaudeContextMax(model: string | null): number {
  if (!model) return 200_000;
  if (/\[1m\]/i.test(model) || /claude-(?:opus|sonnet)-5/i.test(model) || /deepseek/i.test(model)) {
    return 1_000_000;
  }
  return 200_000;
}

function isToolResultUserMessage(record: Record<string, unknown>): boolean {
  const msg = record.message as Record<string, unknown> | undefined;
  const content = msg?.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(
    (block) => block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_result",
  );
}

export function createEmptyClaudeFold(): ClaudeFoldState {
  return {
    model: null,
    turns: 0,
    stepsByKey: new Map(),
    lastStepKey: null,
  };
}

/** Processes a single JSONL line from a Claude Code session transcript into `state`. */
export function foldClaudeLine(state: ClaudeFoldState, line: string): void {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== "{") return;

  let record: Record<string, unknown>;
  try {
    record = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  if (record.isSidechain === true) return;

  if (record.type === "user") {
    if (record.isMeta !== true && !isToolResultUserMessage(record)) {
      state.turns += 1;
    }
    return;
  }

  if (record.type !== "assistant") return;
  const message = record.message as Record<string, unknown> | undefined;
  if (!message || typeof message !== "object") return;

  if (typeof message.model === "string" && message.model.trim()) {
    state.model = message.model.trim();
  }

  const usage = message.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return;

  const freshInput = nonNegInt(usage.input_tokens);
  const cacheRead = nonNegInt(usage.cache_read_input_tokens);
  const cacheWrite = nonNegInt(usage.cache_creation_input_tokens);
  const output = nonNegInt(usage.output_tokens);

  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  const hasReasoning =
    typeof outputDetails?.thinking_tokens === "number" && Number.isFinite(outputDetails.thinking_tokens);
  const reasoning = hasReasoning ? nonNegInt(outputDetails?.thinking_tokens) : null;

  if (freshInput === 0 && cacheRead === 0 && cacheWrite === 0 && output === 0) return;

  const requestId = typeof record.requestId === "string" && record.requestId.trim() ? record.requestId.trim() : null;
  const messageId = typeof message.id === "string" && message.id.trim() ? message.id.trim() : null;
  const key = requestId ?? messageId ?? `anon:${state.stepsByKey.size}`;

  const existing = state.stepsByKey.get(key);
  if (existing) {
    // Keep the highest values when multiple streamed content blocks share a request/message ID.
    existing.freshInput = Math.max(existing.freshInput, freshInput);
    existing.cacheRead = Math.max(existing.cacheRead, cacheRead);
    existing.cacheWrite = Math.max(existing.cacheWrite, cacheWrite);
    existing.output = Math.max(existing.output, output);
    if (reasoning !== null) {
      existing.reasoning = Math.max(existing.reasoning ?? 0, reasoning);
    }
  } else {
    state.stepsByKey.set(key, {
      key,
      freshInput,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
    });
  }
  state.lastStepKey = key;
}

function makeBucket(step: {
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number | null;
}): TokenBucket {
  return {
    input: step.freshInput + step.cacheRead + step.cacheWrite,
    freshInput: step.freshInput,
    cacheRead: step.cacheRead,
    cacheWrite: step.cacheWrite,
    output: step.output,
    reasoning: step.reasoning,
    cacheHitPct: computeCacheHitPct({
      freshInput: step.freshInput,
      cacheRead: step.cacheRead,
      cacheWrite: step.cacheWrite,
    }),
  };
}

export function claudeFoldToResponse(
  state: ClaudeFoldState,
  options: {
    provider: SupportedProvider;
    fallbackModel?: string | null;
    contextWindowMax?: number | null;
    costUsd?: number | null;
  },
): SessionMetricsResponse {
  if (state.stepsByKey.size === 0) {
    return {
      status: "empty",
      provider: options.provider,
      reason: "No Claude token usage recorded yet.",
    };
  }

  let totalFresh = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let hasReasoning = false;

  for (const step of state.stepsByKey.values()) {
    totalFresh += step.freshInput;
    totalCacheRead += step.cacheRead;
    totalCacheWrite += step.cacheWrite;
    totalOutput += step.output;
    if (step.reasoning !== null) {
      totalReasoning += step.reasoning;
      hasReasoning = true;
    }
  }

  const lastRec = state.lastStepKey ? state.stepsByKey.get(state.lastStepKey) ?? null : null;
  const lastStep = lastRec ? makeBucket(lastRec) : null;
  const model = state.model ?? options.fallbackModel ?? null;

  let context: ContextWindow | null = null;
  if (lastStep) {
    const used = lastStep.input + lastStep.output;
    const max =
      options.contextWindowMax && options.contextWindowMax > 0
        ? options.contextWindowMax
        : inferClaudeContextMax(model);
    if (max > 0) {
      context = {
        used,
        max,
        usedPct: Math.min(100, Math.round((used / max) * 100)),
      };
    }
  }

  return {
    status: "available",
    provider: options.provider,
    model,
    modelLabel: null,
    turns: Math.max(state.turns, 1),
    steps: state.stepsByKey.size,
    context,
    totals: makeBucket({
      freshInput: totalFresh,
      cacheRead: totalCacheRead,
      cacheWrite: totalCacheWrite,
      output: totalOutput,
      reasoning: hasReasoning ? totalReasoning : null,
    }),
    lastStep,
    costUsd:
      typeof options.costUsd === "number" && Number.isFinite(options.costUsd) && options.costUsd > 0
        ? options.costUsd
        : null,
    timing: null,
    observedAt: new Date().toISOString(),
  };
}

export class ClaudeSessionReader {
  private readonly claudeDir: string;
  private readonly pathIndex = new Map<string, string>();
  private readonly fileCache = new Map<string, CachedTranscript>();

  constructor(claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")) {
    this.claudeDir = claudeDir;
  }

  private async isFile(filePath: string): Promise<boolean> {
    try {
      return (await stat(filePath)).isFile();
    } catch {
      return false;
    }
  }

  async locate(sessionId: string, cwd?: string | null): Promise<string | null> {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const cached = this.pathIndex.get(sessionId);
    if (cached && (await this.isFile(cached))) return cached;

    const projectsDir = join(this.claudeDir, "projects");
    if (cwd && isAbsolute(cwd)) {
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
      const direct = join(projectsDir, encoded, `${sessionId}.jsonl`);
      if (await this.isFile(direct)) {
        this.pathIndex.set(sessionId, direct);
        return direct;
      }
    }

    let dirs: string[];
    try {
      dirs = await readdir(projectsDir);
    } catch {
      return null;
    }

    for (const dir of dirs) {
      const candidate = join(projectsDir, dir, `${sessionId}.jsonl`);
      if (await this.isFile(candidate)) {
        this.pathIndex.set(sessionId, candidate);
        return candidate;
      }
    }
    return null;
  }

  private async advance(filePath: string, entry: CachedTranscript): Promise<void> {
    const info = await stat(filePath);
    if (info.ino !== entry.ino || info.size < entry.offset) {
      entry.ino = info.ino;
      entry.offset = 0;
      entry.tail = "";
      entry.decoder = new StringDecoder("utf8");
      entry.state = createEmptyClaudeFold();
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
          foldClaudeLine(entry.state, line);
        }
      });
      stream.on("error", reject);
      stream.on("end", resolve);
    });

    if (entry.tail.trim().endsWith("}")) {
      try {
        JSON.parse(entry.tail);
        foldClaudeLine(entry.state, entry.tail);
        entry.tail = "";
      } catch {
        // Partial line still being written.
      }
    }
  }

  async read(
    sessionId: string | null | undefined,
    options: {
      provider: SupportedProvider;
      cwd?: string | null;
      fallbackModel?: string | null;
      contextWindowMax?: number | null;
      costUsd?: number | null;
    },
  ): Promise<SessionMetricsResponse> {
    if (!sessionId) {
      return {
        status: "empty",
        provider: options.provider,
        reason: "Claude session ID not available yet.",
      };
    }

    const filePath = await this.locate(sessionId, options.cwd);
    if (!filePath) {
      return {
        status: "empty",
        provider: options.provider,
        reason: "Waiting for Claude session transcript.",
      };
    }

    let entry = this.fileCache.get(filePath);
    if (!entry) {
      entry = {
        ino: -1,
        offset: 0,
        tail: "",
        decoder: new StringDecoder("utf8"),
        state: createEmptyClaudeFold(),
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

    return claudeFoldToResponse(entry.state, options);
  }

  clear(): void {
    this.pathIndex.clear();
    this.fileCache.clear();
  }
}
