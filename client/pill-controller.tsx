import { useEffect, useRef } from "react";
import {
  useAgent,
  useRpc,
  type PluginButtonIconProps,
  type PluginButtonRegistration,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { readSessionMetricsRpc, type SessionMetricsResponse } from "../shared/contracts";
import { formatTokens } from "../shared/format";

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
 * Renders the composer pill icon and keeps the pill label synced with live
 * Antigravity / Codex session metrics while mounted.
 */
export function createMetricsPillIcon(
  getHandle: () => PluginButtonRegistration | null,
  agentId: string,
) {
  return function MetricsPillIcon({ size, color }: PluginButtonIconProps) {
    const agent = useAgent(agentId);
    const readMetrics = useRpc(readSessionMetricsRpc);
    const lastLabelRef = useRef<string | null>(null);

    useEffect(() => {
      let cancelled = false;
      const update = async () => {
        try {
          const next = await readMetrics({ agentId, includeQuota: false });
          if (cancelled) return;
          const label = formatPillLabel(next);
          if (label !== lastLabelRef.current) {
            lastLabelRef.current = label;
            getHandle()?.update({ label });
          }
        } catch {
          // Keep last rendered label on transient RPC failure.
        }
      };

      void update();
      if (agent?.status !== "running") return () => { cancelled = true; };

      const timer = setInterval(() => {
        void update();
      }, 3_000);
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }, [agent?.status, agent?.lastActivityAt, readMetrics]);

    return <Icon name="Gauge" size={size} color={color} />;
  };
}
