import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { SessionMetricsResponse, SupportedProvider } from "../shared/contracts.ts";
import { AntigravitySessionReader } from "./antigravity-session.ts";
import { ClaudeSessionReader } from "./claude-session.ts";
import { CodexSessionReader } from "./codex-session.ts";

const REFRESH_THROTTLE_MS = 1_500;

function isClaudeFamily(provider: string): provider is "claude" | "deepseek" | "deepseek-sweeps" {
  return provider === "claude" || provider === "deepseek" || provider === "deepseek-sweeps";
}

export class SessionMetricsCollector {
  private readonly agy: AntigravitySessionReader;
  private readonly codex: CodexSessionReader;
  private readonly claude: ClaudeSessionReader;
  private readonly refreshedAt = new Map<string, number>();

  constructor(options?: { antigravityBaseDir?: string; codexHome?: string; claudeDir?: string }) {
    this.agy = new AntigravitySessionReader(options?.antigravityBaseDir);
    this.codex = new CodexSessionReader(options?.codexHome);
    this.claude = new ClaudeSessionReader(options?.claudeDir);
  }

  async readAgent(
    agentId: string,
    paseo: PluginHandlerContext["paseo"],
  ): Promise<SessionMetricsResponse> {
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
    this.codex.clear();
    this.claude.clear();
  }
}
