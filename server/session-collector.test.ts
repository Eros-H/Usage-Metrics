import assert from "node:assert/strict";
import test from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { UsageReport } from "@getpaseo/plugin/server/usage";
import {
  SessionMetricsCollector,
  extractProviderQuota,
  quotaFromUsageReport,
} from "./session-collector.ts";
import { formatBalance, formatResetCountdown } from "../shared/format.ts";

test("extractProviderQuota extracts windows, balances, details, and account from listUsage providers", () => {
  const providers = [
    {
      providerId: "claude",
      displayName: "Claude (user@example.com)",
      status: "available",
      planLabel: "Max 20x",
      windows: [
        { id: "five_hour", label: "Session", usedPct: 4, resetsAt: "2026-11-28T07:00:00Z", tone: "ok" },
        { id: "weekly", label: "Weekly", usedPct: 93, resetsAt: "2026-11-28T14:00:00Z", tone: "danger" },
      ],
      balances: [],
      details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
      error: null,
    },
    {
      providerId: "codex",
      displayName: "Codex (codex@example.com)",
      status: "available",
      planLabel: "pro",
      windows: [{ id: "weekly", label: "Weekly", usedPct: 55, resetsAt: "2026-11-30T08:51:52Z", tone: "ok" }],
      balances: [{ id: "credits", label: "Credits", remaining: 60238.9, unit: "credits", tone: "ok" }],
      details: [],
      error: null,
    },
  ];

  const claude = extractProviderQuota(providers, "claude");
  assert.ok(claude);
  assert.equal(claude.sourceLabel, "Claude");
  assert.equal(claude.planLabel, "Max 20x");
  assert.equal(claude.accountLabel, "user@example.com");
  assert.equal(claude.windows.length, 2);
  assert.equal(claude.details[0]?.value, "Disabled");

  const codex = extractProviderQuota(providers, "codex");
  assert.ok(codex);
  assert.equal(codex.sourceLabel, "Codex");
  assert.equal(codex.planLabel, "pro");
  assert.equal(codex.accountLabel, "codex@example.com");
  assert.equal(codex.balances[0]?.remaining, 60238.9);
  assert.equal(formatBalance(codex.balances[0]!), "60,238.9 left");
});

test("formatResetCountdown formats sub-day and multi-day countdowns", () => {
  const now = Date.parse("2026-11-28T02:30:00Z");
  const soon = formatResetCountdown("2026-11-28T07:00:00Z", now);
  assert.ok(soon && soon.startsWith("resets in 4h 30m · "));

  const days = formatResetCountdown("2026-12-05T01:30:00Z", now);
  assert.ok(days && days.startsWith("resets in 6d 23h · "));

  assert.equal(formatResetCountdown(null, now), null);
});

test("quotaFromUsageReport converts a plugin UsageReport into ProviderQuota", () => {
  const report: UsageReport = {
    status: "available",
    observedAt: "2026-11-28T03:00:00.000Z",
    windows: [
      {
        id: "gemini-5h",
        label: "Gemini · 5h",
        shortLabel: "Gemini 5h",
        summary: true,
        usedPct: 12,
        remainingPct: 88,
        resetsAt: "2026-11-28T08:00:00.000Z",
        tone: "ok",
      },
    ],
    details: [{ id: "source", label: "Source", value: "Antigravity CLI (/quota)" }],
  };
  const quota = quotaFromUsageReport(report, "antigravity", "Antigravity");
  assert.ok(quota);
  assert.equal(quota.sourceId, "antigravity");
  assert.equal(quota.sourceLabel, "Antigravity");
  assert.equal(quota.status, "available");
  assert.equal(quota.windows[0]?.usedPct, 12);
});

test("SessionMetricsCollector.readQuota caches, deduplicates listUsage, and uses direct antigravityQuota", async () => {
  let listUsageCalls = 0;
  let releaseListUsage!: () => void;
  let listUsageShouldFail = false;

  const mockPaseo = {
    providers: {
      listUsage: async () => {
        listUsageCalls += 1;
        if (listUsageShouldFail) throw new Error("network down");
        if (listUsageCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseListUsage = resolve;
          });
        }
        return {
          providers: [
            {
              providerId: "claude",
              displayName: "Claude (alice@example.com)",
              status: "available",
              planLabel: "Max",
              windows: [{ id: "five_hour", label: "Session", usedPct: 10, resetsAt: null, tone: "ok" }],
              balances: [],
              details: [],
              error: null,
            },
            {
              providerId: "codex",
              displayName: "Codex (bob@example.com)",
              status: "available",
              planLabel: "Pro",
              windows: [{ id: "weekly", label: "Weekly", usedPct: 25, resetsAt: null, tone: "ok" }],
              balances: [],
              details: [],
              error: null,
            },
          ],
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  const agyForceFlags: Array<boolean | undefined> = [];
  const collector = new SessionMetricsCollector({
    antigravityQuota: async (opts) => {
      agyForceFlags.push(opts?.force);
      return {
        status: "available",
        observedAt: "2026-11-28T03:00:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            label: "Gemini · 5h",
            shortLabel: "Gemini 5h",
            summary: true,
            usedPct: 5,
            remainingPct: 95,
            resetsAt: null,
            tone: "ok",
          },
        ],
        details: [],
      };
    },
  });

  try {
    // Concurrent reads for claude and codex share ONE listUsage() call
    const pClaude = collector.readQuota("claude", mockPaseo);
    const pCodex = collector.readQuota("codex", mockPaseo);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(listUsageCalls, 1);
    releaseListUsage();

    const [claudeQuota, codexQuota] = await Promise.all([pClaude, pCodex]);
    assert.equal(claudeQuota?.planLabel, "Max");
    assert.equal(codexQuota?.planLabel, "Pro");

    // Subsequent reads hit the fresh SWR cache without calling listUsage() again
    const cachedClaude = await collector.readQuota("claude", mockPaseo);
    const cachedCodex = await collector.readQuota("codex", mockPaseo);
    assert.equal(cachedClaude?.planLabel, "Max");
    assert.equal(cachedCodex?.planLabel, "Pro");
    assert.equal(listUsageCalls, 1);

    // Antigravity reads directly from antigravityQuota without touching listUsage()
    const agy1 = await collector.readQuota("antigravity", mockPaseo);
    const agy2 = await collector.readQuota("antigravity", mockPaseo);
    assert.equal(agy1?.sourceId, "antigravity");
    assert.equal(agy2?.sourceId, "antigravity");
    assert.equal(listUsageCalls, 1);
    assert.deepEqual(agyForceFlags, [undefined]);

    // Force refresh bypasses fresh cache and forwards force flag
    await collector.readQuota("antigravity", mockPaseo, { force: true });
    assert.deepEqual(agyForceFlags, [undefined, true]);

    // Failed force refresh preserves last good cached quota
    listUsageShouldFail = true;
    const fallbackClaude = await collector.readQuota("claude", mockPaseo, { force: true });
    assert.equal(fallbackClaude?.planLabel, "Max");
    assert.equal(listUsageCalls, 2);
  } finally {
    collector.dispose();
  }
});

test("SessionMetricsCollector.readAgent deduplicates concurrent reads and throttles ref.refresh", async () => {
  let refreshCalls = 0;
  let releaseRefresh!: () => void;
  let snapshot: Record<string, unknown> | null = null;

  const mockPaseo = {
    agents: {
      ref: () => ({
        current: () => snapshot,
        refresh: async () => {
          refreshCalls += 1;
          if (refreshCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseRefresh = resolve;
            });
          }
          snapshot = {
            provider: "unsupported-test",
            cwd: "/tmp",
            persistence: null,
            runtimeInfo: null,
            model: null,
          };
        },
        runtimeInfo: null,
        lastUsage: null,
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];

  const collector = new SessionMetricsCollector();
  try {
    const p1 = collector.readAgent("agent-1", mockPaseo);
    const p2 = collector.readAgent("agent-1", mockPaseo);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(refreshCalls, 1);
    releaseRefresh();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, { status: "unsupported", provider: "unsupported-test" });
    assert.deepEqual(r2, r1);

    // Immediate follow-up within REFRESH_THROTTLE_MS skips ref.refresh()
    const r3 = await collector.readAgent("agent-1", mockPaseo);
    assert.deepEqual(r3, r1);
    assert.equal(refreshCalls, 1);
  } finally {
    collector.dispose();
  }
});
