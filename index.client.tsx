import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { clearClientMetricsCache, evictAgentMetrics } from "./client/metrics-cache";
import { UsageMetricsPopover } from "./client/pill-content";
import { createMetricsPillIcon } from "./client/pill-controller";

const SUPPORTED_PROVIDERS = new Set([
  "antigravity",
  "codex",
  "claude",
  "deepseek",
  "deepseek-sweeps",
]);

interface CatalogAgentLike {
  id: string;
  workspaceId?: string | null;
  provider: string;
  status: string;
  archivedAt?: string | null;
}

export default function contribute(client: PluginClientContext) {
  let disposed = false;
  let subscription: { release(): Promise<void> } | null = null;
  const pills = new Map<string, { workspaceId: string; handle: PluginButtonRegistration }>();

  const removePill = (agentId: string) => {
    pills.get(agentId)?.handle.remove();
    pills.delete(agentId);
    evictAgentMetrics(agentId);
  };

  const syncAgent = (agent: CatalogAgentLike) => {
    if (disposed) return;
    if (
      !agent.workspaceId ||
      agent.status === "closed" ||
      agent.archivedAt ||
      !SUPPORTED_PROVIDERS.has(agent.provider)
    ) {
      removePill(agent.id);
      return;
    }

    const existing = pills.get(agent.id);
    if (existing && existing.workspaceId === agent.workspaceId) return;
    removePill(agent.id);

    const ref: { handle: PluginButtonRegistration | null } = { handle: null };
    ref.handle = client.addComposerPill({
      id: `usage-metrics-${agent.id}`,
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        title: "Session Usage Metrics",
        icon: createMetricsPillIcon(() => ref.handle, agent.id),
        label: "Metrics",
        behavior: {
          kind: "popover",
          Content: UsageMetricsPopover,
        },
      },
    });
    pills.set(agent.id, { workspaceId: agent.workspaceId, handle: ref.handle });
  };

  void (async () => {
    try {
      const directory = await client.paseo.agents.list({ subscribe: {}, page: { limit: 200 } });
      if (disposed) {
        await directory.subscription?.release().catch(() => undefined);
        return;
      }
      subscription = directory.subscription ?? null;
      for (const { agent } of directory.entries) {
        syncAgent(agent);
      }
      directory.subscription?.subscribe({
        snapshot: ({ entries }) => {
          if (disposed) return;
          const seen = new Set<string>();
          for (const { agent } of entries) {
            seen.add(agent.id);
            syncAgent(agent);
          }
          for (const agentId of [...pills.keys()]) {
            if (!seen.has(agentId)) removePill(agentId);
          }
        },
        update: (message) => {
          if (disposed || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") syncAgent(update.agent);
          else removePill(update.agentId);
        },
        error: (err) => {
          console.error("paseo-usage-metrics: agent subscription error", err);
        },
      });
    } catch (err) {
      console.error("paseo-usage-metrics: failed to subscribe to agents", err);
    }
  })();

  return async () => {
    disposed = true;
    for (const agentId of [...pills.keys()]) {
      removePill(agentId);
    }
    clearClientMetricsCache();
    await subscription?.release().catch(() => undefined);
  };
}
