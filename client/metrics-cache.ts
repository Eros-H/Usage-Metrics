/**
 * Client-side shared SWR caches connecting the composer pill and its popover.
 *
 * Strictly browser / React Native only (no Node or server imports).
 */
import { useCallback, useSyncExternalStore } from "react";
import type { ProviderQuota, SessionMetricsResponse } from "../shared/contracts";
import { SwrCache, type SwrPolicy } from "../shared/swr-cache";

/** Popover reuses a fresh pill read immediately and revalidates older values in the background. */
export const SESSION_POPOVER_POLICY: SwrPolicy = {
  freshMs: 1_500,
  staleMs: 30 * 60_000,
};

/** Plan quota changes slowly; serve cached windows immediately and refresh asynchronously. */
export const CLIENT_QUOTA_POLICY: SwrPolicy = {
  freshMs: 60_000,
  staleMs: 30 * 60_000,
};

const QUOTA_PROVIDERS = new Set(["antigravity", "codex", "claude"]);

export function quotaProviderFor(provider: string | null | undefined): string | null {
  return provider && QUOTA_PROVIDERS.has(provider) ? provider : null;
}

export const sessionMetricsCache = new SwrCache<string, SessionMetricsResponse>();

export const providerQuotaCache = new SwrCache<string, ProviderQuota | null>({
  shouldCache: (quota) => quota !== null && quota.status === "available",
});

export function useCachedSessionMetrics(agentId: string): SessionMetricsResponse | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      sessionMetricsCache.subscribe((changedKey) => {
        if (changedKey === undefined || changedKey === agentId) {
          onStoreChange();
        }
      }),
    [agentId],
  );
  const getSnapshot = useCallback(() => sessionMetricsCache.peek(agentId)?.value, [agentId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useCachedProviderQuota(provider: string | null): ProviderQuota | null | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!provider) return () => undefined;
      return providerQuotaCache.subscribe((changedKey) => {
        if (changedKey === undefined || changedKey === provider) {
          onStoreChange();
        }
      });
    },
    [provider],
  );
  const getSnapshot = useCallback(
    () => (provider ? providerQuotaCache.peek(provider)?.value : undefined),
    [provider],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function evictAgentMetrics(agentId: string): void {
  sessionMetricsCache.delete(agentId);
}

export function clearClientMetricsCache(): void {
  sessionMetricsCache.clear();
  providerQuotaCache.clear();
}
