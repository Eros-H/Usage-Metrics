import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { SessionMetricsResponse } from "../shared/contracts.ts";
import { AntigravitySessionReader } from "./antigravity-session.ts";
import { CodexSessionReader } from "./codex-session.ts";

const REFRESH_THROTTLE_MS = 1_500;

export class SessionMetricsCollector {
  private readonly agy: AntigravitySessionReader;
  private readonly codex: CodexSessionReader;
  private readonly refreshedAt = new Map<string, number>();

  constructor(options?: { antigravityBaseDir?: string; codexHome?: string }) {
    this.agy = new AntigravitySessionReader(options?.antigravityBaseDir);
    this.codex = new CodexSessionReader(options?.codexHome);
  }

  async readAgent(agentId: string, paseo: PluginHandlerContext["paseo"]): Promise<SessionMetricsResponse> {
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

    if (provider === "antigravity") {
      return this.agy.read(handle, fallbackModel);
    }

    if (provider === "codex") {
      return this.codex.read(handle, fallbackModel);
    }

    return { status: "unsupported", provider };
  }

  dispose(): void {
    this.refreshedAt.clear();
    this.codex.clear();
  }
}
