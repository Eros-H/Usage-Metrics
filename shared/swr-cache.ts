/**
 * Keyed stale-while-revalidate cache with per-key in-flight deduplication.
 *
 * Runtime-neutral (no Node or React imports) so the daemon and the client share
 * one implementation: the daemon caches plan quota, the client shares session
 * metrics and plan quota between the composer pill and its popover.
 */

export interface SwrEntry<V> {
  value: V;
  updatedAt: number;
}

export interface SwrPolicy {
  /** Cached values younger than this are returned without loading. */
  freshMs: number;
  /** Cached values younger than this are returned immediately and revalidated in the background. */
  staleMs: number;
}

export interface SwrCacheOptions<V> {
  now?: () => number;
  /** Optional predicate controlling whether a loaded value is written into the cache. */
  shouldCache?: (value: V) => boolean;
}

export class SwrCache<K, V> {
  private readonly entries = new Map<K, SwrEntry<V>>();
  private readonly inflight = new Map<K, Promise<V>>();
  private readonly listeners = new Set<(key?: K) => void>();
  private readonly now: () => number;
  private readonly shouldCache: (value: V) => boolean;

  constructor(options?: SwrCacheOptions<V>) {
    this.now = options?.now ?? Date.now;
    this.shouldCache = options?.shouldCache ?? (() => true);
  }

  peek(key: K): SwrEntry<V> | undefined {
    return this.entries.get(key);
  }

  set(key: K, value: V): void {
    this.entries.set(key, { value, updatedAt: this.now() });
    this.notify(key);
  }

  subscribe(listener: (key?: K) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Loads `key`, joining an in-flight load when one exists. Failures keep the last cached value. */
  refresh(key: K, loader: () => Promise<V>): Promise<V> {
    const existing = this.inflight.get(key);
    if (existing) return existing;

    let settled = false;
    const promise: Promise<V> = Promise.resolve()
      .then(loader)
      .then((value) => {
        if (this.inflight.get(key) === promise && this.shouldCache(value)) {
          this.set(key, value);
        }
        return value;
      })
      .finally(() => {
        settled = true;
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
        }
      });

    if (!settled) {
      this.inflight.set(key, promise);
    }
    return promise;
  }

  /** Serves fresh or stale cache without waiting; only loads synchronously when nothing usable is cached. */
  get(key: K, loader: () => Promise<V>, policy: SwrPolicy): Promise<V> {
    const entry = this.entries.get(key);
    if (entry) {
      const age = this.now() - entry.updatedAt;
      if (age < policy.freshMs) return Promise.resolve(entry.value);
      if (age < policy.staleMs) {
        void this.refresh(key, loader).catch(() => undefined);
        return Promise.resolve(entry.value);
      }
    }
    return this.refresh(key, loader);
  }

  delete(key: K): void {
    const existed = this.entries.delete(key);
    this.inflight.delete(key);
    if (existed) this.notify(key);
  }

  clear(): void {
    const hadEntries = this.entries.size > 0;
    this.entries.clear();
    this.inflight.clear();
    if (hadEntries) this.notify(undefined);
  }

  private notify(key: K | undefined): void {
    for (const listener of this.listeners) {
      listener(key);
    }
  }
}
