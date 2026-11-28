/**
 * Formatting helpers shared between client UI and unit tests.
 * Keeps Paseo's compact K/M notation and cache-hit tone thresholds consistent.
 */

export const CACHE_HIT_OK_PERCENT = 50;

export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  const count = Math.round(tokens);
  if (count < 1_000) return String(count);
  const tenthsK = Math.round(count / 100);
  if (tenthsK < 10_000) return `${(tenthsK / 10).toFixed(1)}K`;
  return `${(Math.round(count / 100_000) / 10).toFixed(1)}M`;
}

export function formatContextTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  const count = Math.round(tokens);
  if (count < 1_000) return String(count);
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  const m = count / 1_000_000;
  return Number.isInteger(m) ? `${m}m` : `${m.toFixed(1)}m`;
}

export function formatTokenPair(input: number, output: number): string {
  return `${formatTokens(input)} ↑ · ${formatTokens(output)} ↓`;
}

export function computeCacheHitPct(input: {
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
}): number | null {
  const { freshInput, cacheRead, cacheWrite } = input;
  if (
    !Number.isFinite(freshInput) ||
    !Number.isFinite(cacheRead) ||
    !Number.isFinite(cacheWrite) ||
    freshInput < 0 ||
    cacheRead < 0 ||
    cacheWrite < 0
  ) {
    return null;
  }
  const totalPrompt = freshInput + cacheRead + cacheWrite;
  if (totalPrompt <= 0) return null;
  return Math.round((cacheRead / totalPrompt) * 100);
}

export function formatDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms > 0 && ms < 50) return "<0.1s";
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatRate(tokensPerSec: number | null | undefined): string | null {
  if (
    tokensPerSec === null ||
    tokensPerSec === undefined ||
    !Number.isFinite(tokensPerSec) ||
    tokensPerSec <= 0 ||
    tokensPerSec > 5_000
  ) {
    return null;
  }
  return `~${Math.round(tokensPerSec)} tok/s`;
}

export function formatCostUsd(usd: number | null | undefined): string | null {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd <= 0) return null;
  if (usd < 0.0005) return "<$0.001";
  return usd < 0.9995 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

export function formatResetCountdown(resetsAt: string | null | undefined, nowMs = Date.now()): string | null {
  if (!resetsAt) return null;
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs) || targetMs <= 0) return null;

  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "resets soon";

  const totalMinutes = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  let relative: string;
  if (days >= 1) {
    relative = hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  } else if (hours >= 1) {
    relative = minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  } else {
    relative = `${minutes}m`;
  }

  const target = new Date(targetMs);
  const clock =
    days >= 1
      ? target.toLocaleString(undefined, {
          weekday: "short",
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : target.toLocaleString(undefined, {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        });

  return `resets in ${relative} · ${clock}`;
}

export function formatBalance(balance: {
  used?: number | null;
  remaining?: number | null;
  limit?: number | null;
  unit: string;
}): string {
  const formatNum = (n: number) => {
    const decimals = Math.abs(n) < 100 && !Number.isInteger(n) ? 2 : Number.isInteger(n) ? 0 : 1;
    return n.toLocaleString(undefined, {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  };

  if (balance.unit === "usd") {
    if (typeof balance.remaining === "number" && Number.isFinite(balance.remaining)) {
      return `$${balance.remaining.toFixed(2)} left`;
    }
    if (typeof balance.used === "number" && Number.isFinite(balance.used)) {
      return `$${balance.used.toFixed(2)} used`;
    }
  }

  if (typeof balance.remaining === "number" && Number.isFinite(balance.remaining)) {
    return `${formatNum(balance.remaining)} left`;
  }
  if (typeof balance.used === "number" && Number.isFinite(balance.used)) {
    if (typeof balance.limit === "number" && Number.isFinite(balance.limit)) {
      return `${formatNum(balance.used)} / ${formatNum(balance.limit)}`;
    }
    return `${formatNum(balance.used)} used`;
  }
  return "—";
}
