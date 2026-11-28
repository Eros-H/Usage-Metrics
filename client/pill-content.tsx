import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useAgent, useRpc, type PluginButtonContentProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { readSessionMetricsRpc, type SessionMetricsResponse } from "../shared/contracts";
import {
  CACHE_HIT_OK_PERCENT,
  formatContextTokens,
  formatCostUsd,
  formatDuration,
  formatRate,
  formatTokenPair,
  formatTokens,
} from "../shared/format";

function MetricRow({
  label,
  value,
  valueColor,
  mutedColor,
  textColor,
}: {
  label: string;
  value: string;
  valueColor?: string;
  mutedColor: string;
  textColor: string;
}) {
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: mutedColor }]} numberOfLines={1}>
        {label}
      </Text>
      <Text style={[styles.rowValue, { color: valueColor ?? textColor }]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

export function UsageMetricsPopover(props: PluginButtonContentProps) {
  if (props.context !== "agent") return null;
  return <AgentUsageMetricsPopover {...props} agentId={props.agentId} />;
}

function AgentUsageMetricsPopover(
  props: PluginButtonContentProps & { agentId: string },
) {
  const { theme, agentId } = props;
  const agent = useAgent(agentId);
  const readMetrics = useRpc(readSessionMetricsRpc);

  const [data, setData] = useState<SessionMetricsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!agentId) return;
    setLoading(true);
    setError(null);
    try {
      const next = await readMetrics({ agentId });
      setData(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [agentId, readMetrics]);

  useEffect(() => {
    void load();
  }, [load, agent?.status, agent?.lastActivityAt]);

  useEffect(() => {
    if (agent?.status !== "running") return;
    const timer = setInterval(() => {
      void load();
    }, 3_000);
    return () => clearInterval(timer);
  }, [agent?.status, load]);

  const colors = theme.colors;
  const activeProvider = data?.provider ?? agent?.provider ?? "";
  const providerTitle =
    activeProvider === "antigravity"
      ? "Antigravity"
      : activeProvider === "codex"
        ? "Codex"
        : activeProvider === "claude"
          ? "Claude"
          : activeProvider === "deepseek" || activeProvider === "deepseek-sweeps"
            ? "DeepSeek"
            : "Usage Metrics";

  const cacheColor = (pct: number | null) =>
    pct !== null && pct >= CACHE_HIT_OK_PERCENT ? colors.statusSuccess : colors.foreground;

  const contextToneColor = (pct: number) => {
    if (pct >= 90) return colors.statusDanger;
    if (pct >= 70) return colors.statusWarning;
    return colors.statusSuccess;
  };

  return (
    <View style={[styles.container, { backgroundColor: colors.surface1 }]}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Text style={[styles.title, { color: colors.foreground }]}>{providerTitle}</Text>
          {data?.status === "available" && (data.modelLabel || data.model) ? (
            <View style={[styles.badge, { backgroundColor: colors.surface2 }]}>
              <Text style={[styles.badgeText, { color: colors.foregroundMuted }]} numberOfLines={1}>
                {data.modelLabel ?? data.model}
              </Text>
            </View>
          ) : null}
        </View>
        <Pressable
          accessibilityLabel="Refresh metrics"
          onPress={() => void load()}
          style={({ pressed }) => [styles.refreshBtn, pressed && { opacity: 0.6 }]}
        >
          <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {error ? (
        <Text style={[styles.emptyText, { color: colors.statusDanger }]}>{error}</Text>
      ) : loading && !data ? (
        <Text style={[styles.emptyText, { color: colors.foregroundMuted }]}>Loading metrics…</Text>
      ) : !data || data.status === "unsupported" ? (
        <Text style={[styles.emptyText, { color: colors.foregroundMuted }]}>
          Detailed local metrics are available for Antigravity, Codex, and Claude sessions.
        </Text>
      ) : data.status === "empty" ? (
        <Text style={[styles.emptyText, { color: colors.foregroundMuted }]}>{data.reason}</Text>
      ) : (
        <View style={styles.sections}>
          {data.context ? (
            <View style={[styles.section, { borderBottomColor: colors.border }]}>
              <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Context window</Text>
              <Text style={[styles.bigStat, { color: colors.foreground }]}>
                {data.context.usedPct}% used
              </Text>
              <Text style={[styles.subStat, { color: colors.foregroundMuted }]}>
                {formatContextTokens(data.context.used)} / {formatContextTokens(data.context.max)}{" "}
                tokens
              </Text>
              <View style={[styles.barTrack, { backgroundColor: colors.surface2 }]}>
                <View
                  style={[
                    styles.barFill,
                    {
                      width: `${Math.min(100, Math.max(2, data.context.usedPct))}%`,
                      backgroundColor: contextToneColor(data.context.usedPct),
                    },
                  ]}
                />
              </View>
            </View>
          ) : null}

          <View style={[styles.section, { borderBottomColor: colors.border }]}>
            <MetricRow
              label="Tokens (session)"
              value={formatTokenPair(data.totals.input, data.totals.output)}
              mutedColor={colors.foregroundMuted}
              textColor={colors.foreground}
            />
            {data.lastStep?.cacheHitPct !== null && data.lastStep?.cacheHitPct !== undefined ? (
              <MetricRow
                label="Cache (last step)"
                value={`${data.lastStep.cacheHitPct}%`}
                valueColor={cacheColor(data.lastStep.cacheHitPct)}
                mutedColor={colors.foregroundMuted}
                textColor={colors.foreground}
              />
            ) : null}
            {data.totals.cacheHitPct !== null ? (
              <MetricRow
                label="Cache (session)"
                value={`${data.totals.cacheHitPct}%`}
                valueColor={cacheColor(data.totals.cacheHitPct)}
                mutedColor={colors.foregroundMuted}
                textColor={colors.foreground}
              />
            ) : null}
            <MetricRow
              label="Input breakdown"
              value={
                data.totals.cacheWrite > 0
                  ? `${formatTokens(data.totals.freshInput)} fresh · ${formatTokens(data.totals.cacheRead)} read · ${formatTokens(data.totals.cacheWrite)} write`
                  : `${formatTokens(data.totals.freshInput)} fresh · ${formatTokens(data.totals.cacheRead)} cached`
              }
              mutedColor={colors.foregroundMuted}
              textColor={colors.foreground}
            />
            {data.totals.reasoning !== null && data.totals.reasoning > 0 ? (
              <MetricRow
                label="Reasoning output"
                value={formatTokens(data.totals.reasoning)}
                mutedColor={colors.foregroundMuted}
                textColor={colors.foreground}
              />
            ) : null}
            {formatCostUsd(data.costUsd) ? (
              <MetricRow
                label="Cost"
                value={formatCostUsd(data.costUsd)!}
                mutedColor={colors.foregroundMuted}
                textColor={colors.foreground}
              />
            ) : null}
            <MetricRow
              label="Activity"
              value={`${data.turns} ${data.turns === 1 ? "turn" : "turns"} · ${data.steps} ${data.steps === 1 ? "step" : "steps"}`}
              mutedColor={colors.foregroundMuted}
              textColor={colors.foreground}
            />
          </View>

          {data.lastStep ? (
            <View
              style={[
                styles.section,
                data.timing ? { borderBottomColor: colors.border } : styles.lastSection,
              ]}
            >
              <Text style={[styles.subHeading, { color: colors.foregroundMuted }]}>LAST STEP</Text>
              <MetricRow
                label="Tokens"
                value={formatTokenPair(data.lastStep.input, data.lastStep.output)}
                mutedColor={colors.foregroundMuted}
                textColor={colors.foreground}
              />
              <MetricRow
                label="Prompt"
                value={`${formatTokens(data.lastStep.freshInput)} fresh · ${formatTokens(data.lastStep.cacheRead)} cached`}
                mutedColor={colors.foregroundMuted}
                textColor={colors.foreground}
              />
              {data.lastStep.reasoning !== null && data.lastStep.reasoning > 0 ? (
                <MetricRow
                  label="Reasoning"
                  value={formatTokens(data.lastStep.reasoning)}
                  mutedColor={colors.foregroundMuted}
                  textColor={colors.foreground}
                />
              ) : null}
            </View>
          ) : null}

          {data.timing ? (
            <View style={[styles.section, styles.lastSection]}>
              <Text style={[styles.subHeading, { color: colors.foregroundMuted }]}>PERFORMANCE</Text>
              {formatRate(data.timing.outputTokensPerSec) ? (
                <MetricRow
                  label="Decode speed"
                  value={formatRate(data.timing.outputTokensPerSec)!}
                  mutedColor={colors.foregroundMuted}
                  textColor={colors.foreground}
                />
              ) : null}
              {formatDuration(data.timing.avgTtftMs) ? (
                <MetricRow
                  label="TTFT (avg / last)"
                  value={
                    formatDuration(data.timing.lastTtftMs)
                      ? `${formatDuration(data.timing.avgTtftMs)} / ${formatDuration(data.timing.lastTtftMs)}`
                      : formatDuration(data.timing.avgTtftMs)!
                  }
                  mutedColor={colors.foregroundMuted}
                  textColor={colors.foreground}
                />
              ) : null}
              {formatDuration(data.timing.modelMs) ? (
                <MetricRow
                  label="Model time"
                  value={formatDuration(data.timing.modelMs)!}
                  mutedColor={colors.foregroundMuted}
                  textColor={colors.foreground}
                />
              ) : null}
              {formatDuration(data.timing.toolMs) ? (
                <MetricRow
                  label="Tool time"
                  value={formatDuration(data.timing.toolMs)!}
                  mutedColor={colors.foregroundMuted}
                  textColor={colors.foreground}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: 310,
    padding: 14,
    gap: 10,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
  },
  title: {
    fontSize: 14,
    fontWeight: "600",
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    maxWidth: 165,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  refreshBtn: {
    padding: 4,
    borderRadius: 6,
  },
  emptyText: {
    fontSize: 12,
    lineHeight: 17,
  },
  sections: {
    gap: 10,
  },
  section: {
    gap: 5,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  lastSection: {
    paddingBottom: 0,
    borderBottomWidth: 0,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  bigStat: {
    fontSize: 16,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  subStat: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  barTrack: {
    height: 4,
    borderRadius: 2,
    overflow: "hidden",
    marginTop: 3,
  },
  barFill: {
    height: 4,
    borderRadius: 2,
  },
  subHeading: {
    fontSize: 10,
    fontWeight: "600",
    letterSpacing: 0.6,
    marginBottom: 1,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  rowLabel: {
    fontSize: 12,
    flexShrink: 0,
  },
  rowValue: {
    fontSize: 12,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
    textAlign: "right",
    flexShrink: 1,
  },
});
