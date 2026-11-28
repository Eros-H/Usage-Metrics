import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AgyQuotaInputSchema, readSessionMetricsRpc } from "./shared/contracts";
import { AntigravityQuotaSource } from "./server/antigravity-quota";
import { SessionMetricsCollector } from "./server/session-collector";

export default function contribute(server: PluginServerContext) {
  const quotaSource = new AntigravityQuotaSource();
  const collector = new SessionMetricsCollector();

  server.registerUsageSource({
    id: "antigravity",
    label: "Antigravity",
    icon: "icon.svg",
    provider: "antigravity",
    providers: ["antigravity"],
    input: AgyQuotaInputSchema,
    discover: (scope) => quotaSource.discover(scope),
    fetch: (input) => quotaSource.fetch(input),
  });

  server.handle(readSessionMetricsRpc, ({ agentId }, { paseo }) =>
    collector.readAgent(agentId, paseo),
  );

  return () => {
    quotaSource.dispose();
    collector.dispose();
  };
}
