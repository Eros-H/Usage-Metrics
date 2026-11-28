import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const SupportedProviderSchema = z.enum([
  "antigravity",
  "codex",
  "claude",
  "deepseek",
  "deepseek-sweeps",
]);

export type SupportedProvider = z.infer<typeof SupportedProviderSchema>;

export const QuotaToneSchema = z.enum(["default", "ok", "warning", "danger"]);

export type QuotaTone = z.infer<typeof QuotaToneSchema>;

export const AgyQuotaInputSchema = z.object({
  kind: z.literal("agy-cli"),
  binary: z.string().min(1),
  env: z.record(z.string(), z.string()).optional(),
});

export type AgyQuotaInput = z.infer<typeof AgyQuotaInputSchema>;

export const TokenBucketSchema = z.object({
  /** Total prompt input tokens (fresh + cacheRead + cacheWrite). */
  input: z.number().int().nonnegative(),
  /** Non-cached prompt input tokens. */
  freshInput: z.number().int().nonnegative(),
  /** Prompt tokens served from cache. */
  cacheRead: z.number().int().nonnegative(),
  /** Prompt tokens written into cache. */
  cacheWrite: z.number().int().nonnegative(),
  /** Total output tokens (includes reasoning when reported). */
  output: z.number().int().nonnegative(),
  /** Reasoning / thinking output tokens, when reported by the harness. */
  reasoning: z.number().int().nonnegative().nullable(),
  /** Whole-percent cache hit ratio: round(cacheRead / (freshInput + cacheRead + cacheWrite) * 100). */
  cacheHitPct: z.number().int().min(0).max(100).nullable(),
});

export type TokenBucket = z.infer<typeof TokenBucketSchema>;

export const ContextWindowSchema = z.object({
  used: z.number().int().nonnegative(),
  max: z.number().int().positive(),
  usedPct: z.number().int().min(0).max(100),
});

export type ContextWindow = z.infer<typeof ContextWindowSchema>;

export const TimingSummarySchema = z.object({
  /** Average time to first token across measured steps, in ms. */
  avgTtftMs: z.number().nonnegative().nullable(),
  /** Last step's time to first token, in ms. */
  lastTtftMs: z.number().nonnegative().nullable(),
  /** Average output decode speed across measured steps, in tokens/sec. */
  outputTokensPerSec: z.number().nonnegative().nullable(),
  /** Total measured model streaming/generation time, in ms. */
  modelMs: z.number().nonnegative().nullable(),
  /** Total measured tool execution wall time, in ms. */
  toolMs: z.number().nonnegative().nullable(),
});

export type TimingSummary = z.infer<typeof TimingSummarySchema>;

export const ProviderQuotaWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  usedPct: z.number().min(0).max(100).nullable(),
  resetsAt: z.string().nullable(),
  tone: QuotaToneSchema.optional(),
});

export type ProviderQuotaWindow = z.infer<typeof ProviderQuotaWindowSchema>;

export const ProviderQuotaBalanceSchema = z.object({
  id: z.string(),
  label: z.string(),
  used: z.number().nullable().optional(),
  remaining: z.number().nullable().optional(),
  limit: z.number().nullable().optional(),
  unit: z.string(),
  tone: QuotaToneSchema.optional(),
});

export type ProviderQuotaBalance = z.infer<typeof ProviderQuotaBalanceSchema>;

export const ProviderQuotaDetailSchema = z.object({
  id: z.string(),
  label: z.string(),
  value: z.string(),
  tone: QuotaToneSchema.optional(),
});

export type ProviderQuotaDetail = z.infer<typeof ProviderQuotaDetailSchema>;

export const ProviderQuotaSchema = z.object({
  sourceId: z.string(),
  sourceLabel: z.string(),
  planLabel: z.string().nullable(),
  accountLabel: z.string().nullable(),
  status: z.enum(["available", "unavailable", "error"]),
  error: z.string().nullable(),
  windows: z.array(ProviderQuotaWindowSchema),
  balances: z.array(ProviderQuotaBalanceSchema),
  details: z.array(ProviderQuotaDetailSchema),
});

export type ProviderQuota = z.infer<typeof ProviderQuotaSchema>;

export const SessionMetricsResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("available"),
    provider: SupportedProviderSchema,
    model: z.string().nullable(),
    modelLabel: z.string().nullable(),
    turns: z.number().int().nonnegative(),
    steps: z.number().int().nonnegative(),
    context: ContextWindowSchema.nullable(),
    totals: TokenBucketSchema,
    lastStep: TokenBucketSchema.nullable(),
    costUsd: z.number().nonnegative().nullable().optional(),
    timing: TimingSummarySchema.nullable(),
    observedAt: z.string(),
  }),
  z.object({
    status: z.literal("empty"),
    provider: SupportedProviderSchema,
    reason: z.string(),
  }),
  z.object({
    status: z.literal("unsupported"),
    provider: z.string(),
  }),
]);

export type SessionMetricsResponse = z.infer<typeof SessionMetricsResponseSchema>;

export const readSessionMetricsRpc = defineRpc({
  name: "session-metrics.read",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: SessionMetricsResponseSchema,
});

/** Plan quota for a session's provider, served from a daemon-side SWR cache. */
export const readProviderQuotaRpc = defineRpc({
  name: "session-metrics.quota",
  input: z.object({
    provider: z.string().min(1),
    force: z.boolean().optional(),
  }),
  output: z.object({
    quota: ProviderQuotaSchema.nullable(),
  }),
});
