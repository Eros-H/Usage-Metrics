import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useAgent, useRpc, type PluginButtonContentProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  readProviderQuotaRpc,
  readSessionMetricsRpc,
  type ProviderQuota,
  type QuotaTone,
} from "../shared/contracts";
import {
  CACHE_HIT_OK_PERCENT,
  formatBalance,
  formatContextTokens,
  formatCostUsd,
  formatDuration,
  formatRate,
  formatResetCountdown,
  formatTokenPair,
  formatTokens,
} from "../shared/format";
import {
  CLIENT_QUOTA_POLICY,
  SESSION_POPOVER_POLICY,
  providerQuotaCache,
  quotaProviderFor,
  sessionMetricsCache,
  useCachedProviderQuota,
  useCachedSessionMetrics,
} from "./metrics-cache";

function InputBreakdownBlock({
  label = "Input breakdown",
  freshInput,
  cacheRead,
  cacheWrite,
  colors,
}: {
  label?: string;
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
  colors: PluginButtonContentProps["theme"]["colors"];
}) {
  const total = freshInput + cacheRead + cacheWrite;
  if (total <= 0) return null;

  const readPct = (cacheRead / total) * 100;
  const writePct = (cacheWrite / total) * 100;
  const freshPct = (freshInput / total) * 100;

  const items: Array<{ label: string; value: string; color: string }> = [
    { label: cacheWrite > 0 ? "Cache read" : "Cached", value: formatTokens(cacheRead), color: colors.statusSuccess },
  ];
  if (cacheWrite > 0) {
    items.push({ label: "Cache write", value: formatTokens(cacheWrite), color: colors.statusWarning });
  }
  items.push({ label: "Fresh", value: formatTokens(freshInput), color: colors.accent });

  return (
    <View style={styles.breakdownBlock}>
      <Text style={[styles.rowLabel, { color: colors.foregroundMuted }]}>{label}</Text>
      <View style={[styles.stackedBar, { backgroundColor: colors.surface2 }]}>
        {readPct > 0 ? (
          <View style={[styles.stackedSegment, { flexGrow: readPct, backgroundColor: colors.statusSuccess }]} />
        ) : null}
        {writePct > 0 ? (
          <View style={[styles.stackedSegment, { flexGrow: writePct, backgroundColor: colors.statusWarning }]} />
        ) : null}
        {freshPct > 0 ? (
          <View style={[styles.stackedSegment, { flexGrow: freshPct, backgroundColor: colors.accent }]} />
        ) : null}
      </View>
      <View style={styles.breakdownGrid}>
        {items.map((item) => (
          <View key={item.label} style={styles.breakdownCell}>
            <View style={styles.breakdownLabelRow}>
              <View style={[styles.legendDot, { backgroundColor: item.color }]} />
              <Text style={[styles.breakdownLabel, { color: colors.foregroundMuted }]} numberOfLines={1}>
                {item.label}
              </Text>
            </View>
            <Text style={[styles.breakdownValue, { color: colors.foreground }]} numberOfLines={1}>
              {item.value}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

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

function toneToColor(
  tone: QuotaTone | undefined,
  usedPct: number | null,
  colors: PluginButtonContentProps["theme"]["colors"],
): string {
  if (tone === "danger") return colors.statusDanger;
  if (tone === "warning") return colors.statusWarning;
  if (tone === "ok") return colors.statusSuccess;
  if (usedPct !== null) {
    if (usedPct >= 90) return colors.statusDanger;
    if (usedPct >= 70) return colors.statusWarning;
    return colors.statusSuccess;
  }
  return colors.accent;
}

function ProviderQuotaSection({
  quota,
  hasBelow,
  colors,
}: {
  quota: ProviderQuota;
  hasBelow: boolean;
  colors: PluginButtonContentProps["theme"]["colors"];
}) {
  return (
    <View
      style={[
        styles.section,
        hasBelow ? { borderBottomColor: colors.border } : styles.lastSection,
      ]}
    >
      <View style={styles.quotaHeader}>
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Plan usage</Text>
        {quota.planLabel ? (
          <View style={[styles.badge, { backgroundColor: colors.surface2 }]}>
            <Text style={[styles.badgeText, { color: colors.foregroundMuted }]} numberOfLines={1}>
              {quota.planLabel}
            </Text>
          </View>
        ) : null}
      </View>

      {quota.status !== "available" ? (
        <Text style={[styles.emptyText, { color: colors.foregroundMuted }]}>
          {quota.error ?? "Quota unavailable."}
        </Text>
      ) : (
        <View style={styles.quotaBody}>
          {quota.windows.map((win) => {
            const pct = win.usedPct !== null ? Math.round(win.usedPct) : null;
            const resetText = formatResetCountdown(win.resetsAt);
            const barColor = toneToColor(win.tone, win.usedPct, colors);
            return (
              <View key={win.id} style={styles.quotaWindow}>
                <View style={styles.row}>
                  <Text style={[styles.quotaLabel, { color: colors.foreground }]} numberOfLines={1}>
                    {win.label}
                  </Text>
                  <Text style={[styles.rowValue, { color: colors.foreground }]} numberOfLines={1}>
                    {pct !== null ? `${pct}% used` : "—"}
                  </Text>
                </View>
                <View style={[styles.barTrack, { backgroundColor: colors.surface2 }]}>
                  {pct !== null && pct > 0 ? (
                    <View
                      style={[
                        styles.barFill,
                        {
                          width: `${Math.min(100, Math.max(2, pct))}%`,
                          backgroundColor: barColor,
                        },
                      ]}
                    />
                  ) : null}
                </View>
                {resetText ? (
                  <Text style={[styles.resetText, { color: colors.foregroundMuted }]} numberOfLines={1}>
                    {resetText}
                  </Text>
                ) : null}
              </View>
            );
          })}

          {quota.balances.map((bal) => (
            <MetricRow
              key={bal.id}
              label={bal.label}
              value={formatBalance(bal)}
              mutedColor={colors.foreground}
              textColor={colors.foreground}
            />
          ))}

          {quota.details.map((detail) => (
            <MetricRow
              key={detail.id}
              label={detail.label}
              value={detail.value}
              mutedColor={colors.foregroundMuted}
              textColor={colors.foreground}
            />
          ))}

          {quota.accountLabel ? (
            <Text style={[styles.accountText, { color: colors.foregroundMuted }]} numberOfLines={1}>
              {quota.accountLabel}
            </Text>
          ) : null}
        </View>
      )}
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
  const readQuota = useRpc(readProviderQuotaRpc);

  const cachedData = useCachedSessionMetrics(agentId);
  const data = cachedData ?? null;
  const activeProvider = data?.provider ?? agent?.provider ?? "";
  const quotaProvider = quotaProviderFor(activeProvider);
  const cachedQuota = useCachedProviderQuota(quotaProvider);

  const [fallbackQuota, setFallbackQuota] = useState<ProviderQuota | null>(null);
  const [loading, setLoading] = useState(!cachedData);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const initializedAgentRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setFallbackQuota(null);
  }, [quotaProvider]);

  const loadSession = useCallback(
    async (force: boolean) => {
      if (!sessionMetricsCache.peek(agentId)) {
        setLoading(true);
      }
      setError(null);
      try {
        const loader = () => readMetrics({ agentId });
        if (force) {
          await sessionMetricsCache.refresh(agentId, loader);
        } else {
          await sessionMetricsCache.get(agentId, loader, SESSION_POPOVER_POLICY);
        }
      } catch (err) {
        if (mountedRef.current && !sessionMetricsCache.peek(agentId)) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false);
        }
      }
    },
    [agentId, readMetrics],
  );

  const loadQuota = useCallback(
    async (force: boolean) => {
      if (!quotaProvider) return;
      try {
        const loader = () =>
          readQuota({ provider: quotaProvider, force: force ? true : undefined }).then(
            (res) => res.quota,
          );
        const next = force
          ? await providerQuotaCache.refresh(quotaProvider, loader)
          : await providerQuotaCache.get(quotaProvider, loader, CLIENT_QUOTA_POLICY);
        if (!mountedRef.current) return;
        if (next && next.status !== "available") {
          setFallbackQuota(next);
        } else {
          setFallbackQuota(null);
        }
      } catch {
        // Keep rendering session metrics even if plan quota fails to load.
      }
    },
    [quotaProvider, readQuota],
  );

  useEffect(() => {
    const isFirstForAgent = initializedAgentRef.current !== agentId;
    initializedAgentRef.current = agentId;
    void loadSession(!isFirstForAgent);
  }, [agentId, loadSession, agent?.status, agent?.lastActivityAt]);

  useEffect(() => {
    if (agent?.status !== "running") return;
    const timer = setInterval(() => {
      void sessionMetricsCache
        .get(agentId, () => readMetrics({ agentId }), { freshMs: 2_500, staleMs: 0 })
        .catch(() => undefined);
    }, 3_000);
    return () => clearInterval(timer);
  }, [agent?.status, agentId, readMetrics]);

  useEffect(() => {
    if (!quotaProvider) return;
    void loadQuota(false);
  }, [quotaProvider, loadQuota]);

  const handleRefresh = useCallback(() => {
    void loadSession(true);
    void loadQuota(true);
  }, [loadSession, loadQuota]);

  const colors = theme.colors;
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

  const quota = cachedQuota ?? fallbackQuota;

  return (
    <View style={styles.container}>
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
          onPress={handleRefresh}
          style={({ pressed }) => [styles.refreshBtn, pressed && { opacity: 0.6 }]}
        >
          <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {error && !data ? (
        <Text style={[styles.emptyText, { color: colors.statusDanger }]}>{error}</Text>
      ) : loading && !data ? (
        <Text style={[styles.emptyText, { color: colors.foregroundMuted }]}>Loading metrics…</Text>
      ) : !data || data.status === "unsupported" ? (
        <Text style={[styles.emptyText, { color: colors.foregroundMuted }]}>
          Detailed local metrics are available for Antigravity, Codex, and Claude sessions.
        </Text>
      ) : data.status === "empty" ? (
        <View style={styles.sections}>
          {quota ? <ProviderQuotaSection quota={quota} hasBelow={true} colors={colors} /> : null}
          <Text style={[styles.emptyText, { color: colors.foregroundMuted }]}>{data.reason}</Text>
        </View>
      ) : (
        <View style={styles.sections}>
          {quota ? <ProviderQuotaSection quota={quota} hasBelow={true} colors={colors} /> : null}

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
            <InputBreakdownBlock
              freshInput={data.totals.freshInput}
              cacheRead={data.totals.cacheRead}
              cacheWrite={data.totals.cacheWrite}
              colors={colors}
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
              <InputBreakdownBlock
                label="Prompt breakdown"
                freshInput={data.lastStep.freshInput}
                cacheRead={data.lastStep.cacheRead}
                cacheWrite={data.lastStep.cacheWrite}
                colors={colors}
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
    width: 320,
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
  quotaHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 4,
  },
  quotaBody: {
    gap: 8,
  },
  quotaWindow: {
    gap: 3,
  },
  quotaLabel: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
  },
  resetText: {
    fontSize: 11,
  },
  accountText: {
    fontSize: 11,
    marginTop: 2,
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
    marginTop: 2,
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
  breakdownBlock: {
    gap: 5,
    paddingVertical: 2,
  },
  stackedBar: {
    height: 5,
    borderRadius: 3,
    overflow: "hidden",
    flexDirection: "row",
  },
  stackedSegment: {
    height: 5,
    flexBasis: 0,
  },
  breakdownGrid: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 8,
  },
  breakdownCell: {
    flex: 1,
    gap: 2,
  },
  breakdownLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  breakdownLabel: {
    fontSize: 11,
  },
  breakdownValue: {
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
});
