import assert from "node:assert/strict";
import test from "node:test";
import { extractProviderQuota } from "./session-collector.ts";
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
