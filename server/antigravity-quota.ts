/**
 * Native Paseo UsageSource for Antigravity CLI (`agy`).
 *
 * Reads plan quota via `agy -p "/quota" --output-format json` so the plugin
 * never accesses OAuth credentials directly. Keeps an in-memory SWR cache
 * because cold-starting `agy` takes several seconds.
 */
import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { AgyQuotaInputSchema, type AgyQuotaInput } from "../shared/contracts.ts";

const execFileAsync = promisify(execFile);

const FETCH_TIMEOUT_MS = 18_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const BACKGROUND_REFRESH_AFTER_MS = 5 * 60 * 1000;
const MAX_REPORT_AGE_MS = 60 * 60 * 1000;

interface ParsedQuotaBucket {
  id: string;
  group: string;
  label: string;
  shortLabel: string;
  usedPct: number;
  resetsAt: string | null;
  order: number;
  summary: boolean;
}

interface CacheEntry {
  report: UsageReport;
  fetchedAt: number;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function validResetIso(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  // Antigravity emits 1970-01-01T00:00:00Z when a quota pool is completely unused.
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function describeBucket(rawId: string | undefined, groupName: string, bucketName: string, windowHint?: string): {
  id: string;
  label: string;
  shortLabel: string;
  order: number;
  summary: boolean;
} {
  const id = rawId?.trim();
  switch (id) {
    case "gemini-5h":
      return { id, label: "Gemini · 5h", shortLabel: "Gemini 5h", order: 0, summary: true };
    case "gemini-weekly":
      return { id, label: "Gemini · Weekly", shortLabel: "Gemini wk", order: 1, summary: true };
    case "3p-5h":
      return { id, label: "Claude & GPT · 5h", shortLabel: "3P 5h", order: 2, summary: true };
    case "3p-weekly":
      return { id, label: "Claude & GPT · Weekly", shortLabel: "3P wk", order: 3, summary: true };
    case "gemini-argon-wtu-weekly":
      return { id, label: "Gemini 4 Argon · Weekly", shortLabel: "Argon wk", order: 4, summary: false };
    default:
      break;
  }

  const isGemini = /gemini/i.test(groupName);
  const is3p = /claude/i.test(groupName) && /gpt/i.test(groupName);
  const groupLabel = isGemini ? "Gemini" : is3p ? "Claude & GPT" : groupName.trim() || "Quota";
  const groupShort = isGemini ? "Gemini" : is3p ? "3P" : groupLabel;
  const groupOrder = isGemini ? 0 : is3p ? 2 : 5;

  const w = `${windowHint ?? ""} ${bucketName}`;
  if (/5h|five[ _-]?hour|5[ _-]?hour/i.test(w)) {
    return {
      id: id || `${slugify(groupLabel)}-5h`,
      label: `${groupLabel} · 5h`,
      shortLabel: `${groupShort} 5h`,
      order: groupOrder,
      summary: true,
    };
  }
  if (/week|weekly/i.test(w)) {
    return {
      id: id || `${slugify(groupLabel)}-weekly`,
      label: `${groupLabel} · Weekly`,
      shortLabel: `${groupShort} wk`,
      order: groupOrder + 1,
      summary: true,
    };
  }
  return {
    id: id || `${slugify(groupLabel)}-${slugify(bucketName) || "limit"}`,
    label: `${groupLabel} · ${bucketName.trim() || "Limit"}`,
    shortLabel: groupShort,
    order: groupOrder + 10,
    summary: false,
  };
}

/** Parses `agy -p "/quota" --output-format json` stdout into structured buckets. */
export function parseAgyQuotaJson(stdout: string): ParsedQuotaBucket[] | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  const record = doc as Record<string, unknown>;
  const command = record.command as Record<string, unknown> | undefined;
  const data = command?.data as Record<string, unknown> | undefined;
  const groups = Array.isArray(data?.groups) ? data.groups : null;
  if (!groups) return null;

  const parsed: ParsedQuotaBucket[] = [];
  const seen = new Set<string>();

  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const g = rawGroup as Record<string, unknown>;
    const groupName = typeof g.name === "string" ? g.name : "Quota";
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    for (const rawBucket of buckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const b = rawBucket as Record<string, unknown>;
      const remaining = typeof b.remaining_fraction === "number" ? b.remaining_fraction : null;
      if (remaining === null || !Number.isFinite(remaining)) continue;
      const meta = describeBucket(
        typeof b.id === "string" ? b.id : undefined,
        groupName,
        typeof b.name === "string" ? b.name : "",
        typeof b.window === "string" ? b.window : undefined,
      );
      if (seen.has(meta.id)) continue;
      seen.add(meta.id);
      const usedPct = clampPct((1 - remaining) * 100);
      parsed.push({
        id: meta.id,
        group: groupName,
        label: meta.label,
        shortLabel: meta.shortLabel,
        usedPct,
        resetsAt: validResetIso(b.reset_time),
        order: meta.order,
        summary: meta.summary,
      });
    }
  }

  return parsed.length > 0 ? parsed : null;
}

/** Fallback parser for plain tab-separated `agy -p "/quota"` output. */
export function parseAgyQuotaText(stdout: string): ParsedQuotaBucket[] {
  const parsed: ParsedQuotaBucket[] = [];
  const seen = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const parts = rawLine.split("\t").map((p) => p.trim());
    if (parts.length < 3) continue;
    const [groupName, bucketName, pctText, resetText] = parts;
    if (!groupName || !bucketName || !pctText) continue;
    const match = /(-?\d+(?:\.\d+)?)\s*%/.exec(pctText);
    if (!match?.[1]) continue;
    const remainingPct = Number(match[1]);
    if (!Number.isFinite(remainingPct)) continue;

    const meta = describeBucket(undefined, groupName, bucketName);
    if (seen.has(meta.id)) continue;
    seen.add(meta.id);
    parsed.push({
      id: meta.id,
      group: groupName,
      label: meta.label,
      shortLabel: meta.shortLabel,
      usedPct: clampPct(100 - remainingPct),
      resetsAt: validResetIso(resetText),
      order: meta.order,
      summary: meta.summary,
    });
  }
  return parsed;
}

export function buildUsageReport(stdout: string, observedAt = new Date().toISOString()): UsageReport {
  const buckets = parseAgyQuotaJson(stdout) ?? parseAgyQuotaText(stdout);
  if (buckets.length === 0) {
    return unavailable({
      kind: "no_quota",
      detail: "Antigravity CLI did not return any quota windows.",
    });
  }

  const ordered = [...buckets].sort((a, b) => a.order - b.order);
  const windows: UsageWindow[] = ordered.map((bucket) =>
    windowFromUsedPct({
      id: bucket.id,
      label: bucket.label,
      shortLabel: bucket.shortLabel,
      summary: bucket.summary,
      utilizationPct: Math.round(bucket.usedPct * 10) / 10,
      resetsAt: bucket.resetsAt,
      tone: toneFromUsedPct(bucket.usedPct),
    }),
  );

  const details: UsageDetail[] = [
    {
      id: "source",
      label: "Source",
      value: "Antigravity CLI (/quota)",
    },
  ];

  return {
    status: "available",
    observedAt,
    windows,
    details,
  };
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveAgyBinary(launchCommand?: string): Promise<string | null> {
  const candidates: string[] = [];
  if (launchCommand && launchCommand.trim()) {
    candidates.push(launchCommand.trim());
  }
  candidates.push(join(homedir(), ".local", "bin", "agy"));
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir) candidates.push(join(dir, "agy"));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

export class AntigravityQuotaSource {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<UsageReport>>();
  private readonly launchEnvByBinary = new Map<string, Record<string, string>>();
  private defaultBinary: string | null = null;

  async discover(scope: UsageScope): Promise<UsageAccount[]> {
    if (scope.kind === "session" && scope.provider !== "antigravity") {
      return [];
    }

    const binary = await resolveAgyBinary(scope.launch?.command);
    if (!binary) return [];
    this.defaultBinary ??= binary;

    // Remember daemon-side launch env (e.g. SSH_CONNECTION=paseo) without exposing it in inputs.
    const mergedEnv: Record<string, string> = {};
    if (scope.launch?.env) {
      for (const [k, v] of Object.entries(scope.launch.env)) {
        mergedEnv[k] = v;
      }
    }
    if (scope.kind === "session" && scope.env) {
      for (const [k, v] of Object.entries(scope.env)) {
        mergedEnv[k] = v;
      }
    }
    if (Object.keys(mergedEnv).length > 0) {
      this.launchEnvByBinary.set(binary, mergedEnv);
    }

    const input: AgyQuotaInput = { kind: "agy-cli", binary };
    return [
      {
        key: hashAccountKey(`antigravity-cli:${binary}`),
        label: "Antigravity",
        harness: "Antigravity CLI",
        provider: "antigravity",
        input,
      },
    ];
  }

  async fetch(rawInput: unknown, options?: { force?: boolean }): Promise<UsageReport> {
    const parsed = AgyQuotaInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { status: "error", error: "Invalid Antigravity usage source input." };
    }

    const { binary } = parsed.data;
    if (!options?.force) {
      const now = Date.now();
      const cached = this.cache.get(binary);
      if (cached) {
        const age = now - cached.fetchedAt;
        if (age < BACKGROUND_REFRESH_AFTER_MS) {
          return cached.report;
        }
        if (age < MAX_REPORT_AGE_MS) {
          void this.refresh(binary).catch(() => undefined);
          return cached.report;
        }
      }
    }

    return this.refresh(binary);
  }

  /**
   * Quota for the default `agy` binary, served from the same SWR cache Paseo's
   * Usage panel uses. Returns null when the Antigravity CLI is not installed.
   */
  async readDefault(options?: { force?: boolean }): Promise<UsageReport | null> {
    const binary = this.defaultBinary ?? (await resolveAgyBinary());
    if (!binary) return null;
    this.defaultBinary ??= binary;
    return this.fetch({ kind: "agy-cli", binary } satisfies AgyQuotaInput, options);
  }

  /** Starts the slow `agy` cold start in the background so the first popover open hits a warm cache. */
  prewarm(): void {
    void this.readDefault().catch(() => undefined);
  }

  private refresh(binary: string): Promise<UsageReport> {
    const existing = this.inflight.get(binary);
    if (existing) return existing;

    const promise: Promise<UsageReport> = (async (): Promise<UsageReport> => {
      try {
        const extraEnv = this.launchEnvByBinary.get(binary) ?? {};
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          SSH_CONNECTION: extraEnv.SSH_CONNECTION ?? process.env.SSH_CONNECTION ?? "paseo",
          ...extraEnv,
        };
        const { stdout } = await execFileAsync(binary, ["-p", "/quota", "--output-format", "json"], {
          cwd: tmpdir(),
          env,
          timeout: FETCH_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
        });
        const report = buildUsageReport(stdout);
        if (report.status === "available") {
          this.cache.set(binary, { report, fetchedAt: Date.now() });
        }
        return report;
      } catch (err) {
        const cached = this.cache.get(binary);
        if (cached && Date.now() - cached.fetchedAt < MAX_REPORT_AGE_MS) {
          return cached.report;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (/not authenticated|sign in|login|unauthorized/i.test(message)) {
          return unavailable({
            kind: "rejected",
            status: 401,
            refreshedBy: "agy",
          });
        }
        return { status: "error", error: `Antigravity quota check failed: ${message}` };
      }
    })().finally(() => {
      if (this.inflight.get(binary) === promise) {
        this.inflight.delete(binary);
      }
    });

    this.inflight.set(binary, promise);
    return promise;
  }

  dispose(): void {
    this.cache.clear();
    this.inflight.clear();
    this.launchEnvByBinary.clear();
    this.defaultBinary = null;
  }
}
