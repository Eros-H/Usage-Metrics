import { useEffect, useRef } from "react";
import {
  useAgent,
  useRpc,
  type PluginButtonIconProps,
  type PluginButtonRegistration,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  readProviderQuotaRpc,
  readSessionMetricsRpc,
  type SessionMetricsResponse,
} from "../shared/contracts";
import { formatTokens } from "../shared/format";
import {
  CLIENT_QUOTA_POLICY,
  providerQuotaCache,
  quotaProviderFor,
  sessionMetricsCache,
} from "./metrics-cache";

function formatPillLabel(data: SessionMetricsResponse): string {
  if (data.status !== "available") return "Metrics";
  const parts: string[] = [];
  if (data.context) {
    parts.push(`${data.context.usedPct}%`);
  }
  parts.push(`${formatTokens(data.totals.input)}↑ ${formatTokens(data.totals.output)}↓`);
  const cachePct = data.lastStep?.cacheHitPct ?? data.totals.cacheHitPct;
  if (cachePct !== null) {
    parts.push(`${cachePct}% cache`);
  }
  return parts.join(" · ");
}

/**
 * Renders the composer pill icon, keeps the pill label synced with live session
 * metrics, and warms the shared client caches so opening the popover renders immediately.
 */
export function createMetricsPillIcon(
  getHandle: () => PluginButtonRegistration | null,
  agentId: string,
) {
  return function MetricsPillIcon({ size, color }: PluginButtonIconProps) {
    const agent = useAgent(agentId);
    const readMetrics = useRpc(readSessionMetricsRpc);
    const readQuota = useRpc(readProviderQuotaRpc);
    const lastLabelRef = useRef<string | null>(null);
    const quotaProvider = quotaProviderFor(agent?.provider);

    useEffect(() => {
      const syncFromCache = () => {
        const cached = sessionMetricsCache.peek(agentId)?.value;
        if (!cached) return;
        const label = formatPillLabel(cached);
        if (label !== lastLabelRef.current) {
          lastLabelRef.current = label;
          getHandle()?.update({ label });
        }
      };

      syncFromCache();
      return sessionMetricsCache.subscribe((changedKey) => {
        if (changedKey === undefined || changedKey === agentId) {
          syncFromCache();
        }
      });
    }, []);

    useEffect(() => {
      let cancelled = false;
      const update = async () => {
        try {
          await sessionMetricsCache.refresh(agentId, () => readMetrics({ agentId }));
        } catch {
          // Keep last rendered label on transient RPC failure.
        }
      };

      void update();
      if (agent?.status !== "running") return () => { cancelled = true; };

      const timer = setInterval(() => {
        if (!cancelled) void update();
      }, 3_000);
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }, [agent?.status, agent?.lastActivityAt, readMetrics]);

    useEffect(() => {
      if (!quotaProvider) return;
      void providerQuotaCache
        .get(
          quotaProvider,
          () => readQuota({ provider: quotaProvider }).then((res) => res.quota),
          CLIENT_QUOTA_POLICY,
        )
        .catch(() => undefined);
    }, [quotaProvider, readQuota]);

    return <Icon name="Gauge" size={size} color={color} />;
  };
}
