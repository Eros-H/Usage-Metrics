import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { UsageReport } from "@getpaseo/plugin/server/usage";
import type {
  ProviderQuota,
  QuotaTone,
  SessionMetricsResponse,
  SupportedProvider,
} from "../shared/contracts.ts";
import { SwrCache, type SwrPolicy } from "../shared/swr-cache.ts";
import { AntigravitySessionReader } from "./antigravity-session.ts";
import { ClaudeSessionReader } from "./claude-session.ts";
import { CodexSessionReader } from "./codex-session.ts";

const REFRESH_THROTTLE_MS = 1_500;
/** Plan quota moves slowly; serve it from cache and revalidate in the background. */
const QUOTA_POLICY: SwrPolicy = { freshMs: 60_000, staleMs: 30 * 60_000 };
const LIST_USAGE_SOURCES = ["claude", "codex", "antigravity"] as const;

type PaseoApi = PluginHandlerContext["paseo"];

function isClaudeFamily(provider: string): provider is "claude" | "deepseek" | "deepseek-sweeps" {
  return provider === "claude" || provider === "deepseek" || provider === "deepseek-sweeps";
}

function usageSourceIdForProvider(provider: string): string | null {
  if (provider === "claude" || provider === "codex" || provider === "antigravity") {
    return provider;
  }
  return null;
}

function normalizeTone(tone: unknown): QuotaTone | undefined {
  if (tone === "default" || tone === "ok" || tone === "warning" || tone === "danger") {
    return tone;
  }
  return undefined;
}

function splitDisplayName(displayName: string, fallbackSource: string): {
  sourceLabel: string;
  accountLabel: string | null;
} {
  const match = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(displayName.trim());
  if (match?.[1] && match?.[2]) {
    return { sourceLabel: match[1].trim(), accountLabel: match[2].trim() };
  }
  return { sourceLabel: displayName.trim() || fallbackSource, accountLabel: null };
}

/** Extracts a single provider's quota card from Paseo's `providers.listUsage()` payload. */
export function extractProviderQuota(
  providers: readonly unknown[],
  providerId: string,
): ProviderQuota | null {
  const candidates = providers.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(
        entry &&
          typeof entry === "object" &&
          ((entry as Record<string, unknown>).providerId === providerId ||
            (entry as Record<string, unknown>).sourceId === providerId),
      ),
  );
  if (candidates.length === 0) return null;

  const chosen =
    candidates.find((c) => {
      const nested = c.report as Record<string, unknown> | undefined;
      return (nested?.status ?? c.status) === "available";
    }) ?? candidates[0];

  const report = (chosen.report as Record<string, unknown> | undefined) ?? chosen;
  const account = (chosen.account as Record<string, unknown> | undefined) ?? {};
  const rawStatus = report.status;
  const status: ProviderQuota["status"] =
    rawStatus === "available" || rawStatus === "unavailable" || rawStatus === "error"
      ? rawStatus
      : "error";

  const rawWindows = Array.isArray(report.windows) ? report.windows : [];
  const windows: ProviderQuota["windows"] = [];
  for (const w of rawWindows) {
    if (!w || typeof w !== "object") continue;
    const item = w as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.label !== "string") continue;
    const usedPct =
      typeof item.usedPct === "number" && Number.isFinite(item.usedPct)
        ? Math.min(100, Math.max(0, item.usedPct))
        : null;
    windows.push({
      id: item.id,
      label: item.label,
      usedPct,
      resetsAt: typeof item.resetsAt === "string" && item.resetsAt.trim() ? item.resetsAt : null,
      tone: normalizeTone(item.tone),
    });
  }

  const rawBalances = Array.isArray(report.balances) ? report.balances : [];
  const balances: ProviderQuota["balances"] = [];
  for (const b of rawBalances) {
    if (!b || typeof b !== "object") continue;
    const item = b as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.label !== "string" || typeof item.unit !== "string") {
      continue;
    }
    balances.push({
      id: item.id,
      label: item.label,
      used: typeof item.used === "number" && Number.isFinite(item.used) ? item.used : null,
      remaining:
        typeof item.remaining === "number" && Number.isFinite(item.remaining) ? item.remaining : null,
      limit: typeof item.limit === "number" && Number.isFinite(item.limit) ? item.limit : null,
      unit: item.unit,
      tone: normalizeTone(item.tone),
    });
  }

  const rawDetails = Array.isArray(report.details) ? report.details : [];
  const details: ProviderQuota["details"] = [];
  for (const d of rawDetails) {
    if (!d || typeof d !== "object") continue;
    const item = d as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.label !== "string" || typeof item.value !== "string") {
      continue;
    }
    details.push({
      id: item.id,
      label: item.label,
      value: item.value,
      tone: normalizeTone(item.tone),
    });
  }

  let error: string | null = null;
  if (status === "error" && typeof report.error === "string") {
    error = report.error;
  } else if (status === "unavailable") {
    const problem = report.problem as Record<string, unknown> | undefined;
    if (typeof problem?.detail === "string") error = problem.detail;
    else if (typeof report.error === "string") error = report.error;
    else if (typeof problem?.kind === "string") error = `Usage unavailable (${problem.kind})`;
  }

  const parsedDisplay =
    typeof chosen.displayName === "string"
      ? splitDisplayName(chosen.displayName, providerId)
      : { sourceLabel: providerId, accountLabel: null };
  const sourceLabel =
    typeof chosen.sourceLabel === "string" && chosen.sourceLabel.trim()
      ? chosen.sourceLabel.trim()
      : parsedDisplay.sourceLabel;
  const accountLabel =
    typeof account.label === "string" && account.label.trim()
      ? account.label.trim()
      : parsedDisplay.accountLabel;

  return {
    sourceId: providerId,
    sourceLabel,
    planLabel: typeof report.planLabel === "string" && report.planLabel.trim() ? report.planLabel : null,
    accountLabel,
    status,
    error,
    windows,
    balances,
    details,
  };
}

/** Converts a plugin-owned `UsageReport` into the popover's quota card. */
export function quotaFromUsageReport(
  report: UsageReport,
  sourceId: string,
  sourceLabel: string,
): ProviderQuota | null {
  return extractProviderQuota([{ providerId: sourceId, sourceLabel, report }], sourceId);
}

export interface SessionMetricsCollectorOptions {
  antigravityBaseDir?: string;
  codexHome?: string;
  claudeDir?: string;
  /**
   * Reads Antigravity quota straight from the plugin's own usage source so the
   * popover never waits on every other provider's `listUsage()` fetch.
   */
  antigravityQuota?: (options?: { force?: boolean }) => Promise<UsageReport | null>;
}

export class SessionMetricsCollector {
  private readonly agy: AntigravitySessionReader;
  private readonly codex: CodexSessionReader;
  private readonly claude: ClaudeSessionReader;
  private readonly antigravityQuota: ((options?: { force?: boolean }) => Promise<UsageReport | null>) | null;
  private readonly refreshedAt = new Map<string, number>();
  private readonly sessionReads = new SwrCache<string, SessionMetricsResponse>();
  private readonly quotaCache = new SwrCache<string, ProviderQuota | null>({
    shouldCache: (quota) => quota !== null && quota.status === "available",
  });
  private listUsageInflight: Promise<readonly unknown[]> | null = null;

  constructor(options?: SessionMetricsCollectorOptions) {
    this.agy = new AntigravitySessionReader(options?.antigravityBaseDir);
    this.codex = new CodexSessionReader(options?.codexHome);
    this.claude = new ClaudeSessionReader(options?.claudeDir);
    this.antigravityQuota = options?.antigravityQuota ?? null;
  }

  /** Plan quota for `provider`; never blocks on a refresh when any cached value exists. */
  async readQuota(
    provider: string,
    paseo: PaseoApi,
    options?: { force?: boolean },
  ): Promise<ProviderQuota | null> {
    const sourceId = usageSourceIdForProvider(provider);
    if (!sourceId) return null;
    const loader = () => this.loadQuota(sourceId, paseo, options);
    try {
      return options?.force
        ? await this.quotaCache.refresh(sourceId, loader)
        : await this.quotaCache.get(sourceId, loader, QUOTA_POLICY);
    } catch {
      return this.quotaCache.peek(sourceId)?.value ?? null;
    }
  }

  private fetchListUsage(paseo: PaseoApi): Promise<readonly unknown[]> {
    if (this.listUsageInflight) return this.listUsageInflight;
    const promise = Promise.resolve()
      .then(() => paseo.providers.listUsage())
      .then((result) => (Array.isArray(result?.providers) ? result.providers : []))
      .finally(() => {
        if (this.listUsageInflight === promise) {
          this.listUsageInflight = null;
        }
      });
    this.listUsageInflight = promise;
    return promise;
  }

  private async loadQuota(
    sourceId: string,
    paseo: PaseoApi,
    options?: { force?: boolean },
  ): Promise<ProviderQuota | null> {
    if (sourceId === "antigravity" && this.antigravityQuota) {
      const report = await this.antigravityQuota(options);
      return report ? quotaFromUsageReport(report, "antigravity", "Antigravity") : null;
    }

    const providers = await this.fetchListUsage(paseo);
    // One listUsage() round-trip refreshes every provider it reports.
    for (const other of LIST_USAGE_SOURCES) {
      if (other === sourceId || (other === "antigravity" && this.antigravityQuota)) continue;
      const quota = extractProviderQuota(providers, other);
      if (quota && quota.status === "available") {
        this.quotaCache.set(other, quota);
      }
    }
    return extractProviderQuota(providers, sourceId);
  }

  /** Session metrics for `agentId`; concurrent callers share one read. */
  readAgent(agentId: string, paseo: PaseoApi): Promise<SessionMetricsResponse> {
    return this.sessionReads.refresh(agentId, () => this.collectAgent(agentId, paseo));
  }

  private async collectAgent(agentId: string, paseo: PaseoApi): Promise<SessionMetricsResponse> {
    const ref = paseo.agents.ref(agentId);
    const now = Date.now();
    const shouldRefresh =
      ref.current() === null || now - (this.refreshedAt.get(agentId) ?? 0) >= REFRESH_THROTTLE_MS;

    if (shouldRefresh) {
      try {
        await ref.refresh();
        this.refreshedAt.set(agentId, now);
      } catch {
        // Keep last observed agent snapshot if refresh transiently fails.
      }
    }

    const agent = ref.current();
    if (!agent) {
      return { status: "unsupported", provider: "unknown" };
    }

    const provider = agent.provider;
    const handle =
      agent.persistence?.nativeHandle ??
      agent.persistence?.sessionId ??
      agent.runtimeInfo?.sessionId ??
      ref.runtimeInfo?.sessionId ??
      null;
    const fallbackModel = agent.model ?? agent.runtimeInfo?.model ?? ref.runtimeInfo?.model ?? null;
    const lastUsage = (ref.lastUsage ?? agent.lastUsage ?? null) as {
      contextWindowMaxTokens?: number;
      totalCostUsd?: number;
    } | null;

    if (provider === "antigravity") {
      return this.agy.read(handle, fallbackModel);
    }
    if (provider === "codex") {
      return this.codex.read(handle, fallbackModel);
    }
    if (isClaudeFamily(provider)) {
      return this.claude.read(handle, {
        provider: provider as SupportedProvider,
        cwd: agent.cwd,
        fallbackModel,
        contextWindowMax: lastUsage?.contextWindowMaxTokens ?? null,
        costUsd: lastUsage?.totalCostUsd ?? null,
      });
    }
    return { status: "unsupported", provider };
  }

  dispose(): void {
    this.refreshedAt.clear();
    this.sessionReads.clear();
    this.quotaCache.clear();
    this.listUsageInflight = null;
    this.agy.clear();
    this.codex.clear();
    this.claude.clear();
  }
}
