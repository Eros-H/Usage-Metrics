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
