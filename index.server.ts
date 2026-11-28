import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AgyQuotaInputSchema, readProviderQuotaRpc, readSessionMetricsRpc } from "./shared/contracts";
import { AntigravityQuotaSource } from "./server/antigravity-quota";
import { SessionMetricsCollector } from "./server/session-collector";

export default function contribute(server: PluginServerContext) {
  const quotaSource = new AntigravityQuotaSource();
  const collector = new SessionMetricsCollector({
    antigravityQuota: (options) => quotaSource.readDefault(options),
  });

  server.registerUsageSource({
    id: "antigravity",
    label: "Antigravity",
    icon: "icon.svg",
    providers: ["antigravity"],
    input: AgyQuotaInputSchema,
    discover: (scope) => quotaSource.discover(scope),
    fetch: (input) => quotaSource.fetch(input),
  });

  server.handle(readSessionMetricsRpc, ({ agentId }, { paseo }) => collector.readAgent(agentId, paseo));

  server.handle(readProviderQuotaRpc, async ({ provider, force }, { paseo }) => ({
    quota: await collector.readQuota(provider, paseo, { force }),
  }));

  // Warm the multi-second `agy` cold start without delaying plugin startup.
  quotaSource.prewarm();

  return () => {
    quotaSource.dispose();
    collector.dispose();
  };
}
