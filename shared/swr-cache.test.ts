import assert from "node:assert/strict";
import test from "node:test";
import { SwrCache, type SwrPolicy } from "./swr-cache.ts";

const POLICY: SwrPolicy = { freshMs: 1_000, staleMs: 5_000 };

test("SwrCache serves fresh hits, revalidates stale hits in background, and reloads after expiry", async () => {
  let clock = 1_000;
  const cache = new SwrCache<string, string>({ now: () => clock });
  const events: Array<string | undefined> = [];
  const unsubscribe = cache.subscribe((key) => events.push(key));

  let loads = 0;
  let releaseBg!: (value: string) => void;

  const first = await cache.get("k", async () => {
    loads += 1;
    return "v1";
  }, POLICY);
  assert.equal(first, "v1");
  assert.equal(loads, 1);

  // Within freshMs: no loader invocation
  clock += 500;
  const fresh = await cache.get("k", async () => {
    loads += 1;
    return "unexpected";
  }, POLICY);
  assert.equal(fresh, "v1");
  assert.equal(loads, 1);

  // Between freshMs and staleMs: returns stale immediately and refreshes in background
  clock += 1_000; // age = 1500ms
  const stale = await cache.get(
    "k",
    () =>
      new Promise<string>((resolve) => {
        loads += 1;
        releaseBg = resolve;
      }),
    POLICY,
  );
  assert.equal(stale, "v1");
  // Wait a microtask so the queued loader starts
  await Promise.resolve();
  assert.equal(loads, 2);

  releaseBg("v2");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(cache.peek("k")?.value, "v2");

  // Past staleMs: awaits fresh load synchronously
  clock += 10_000;
  const expired = await cache.get("k", async () => {
    loads += 1;
    return "v3";
  }, POLICY);
  assert.equal(expired, "v3");
  assert.equal(loads, 3);
  assert.deepEqual(events, ["k", "k", "k"]);

  unsubscribe();
});

test("SwrCache deduplicates concurrent refreshes and recovers from sync/async failures", async () => {
  const cache = new SwrCache<string, number>();
  let calls = 0;
  let resolveLoad!: (n: number) => void;

  const loader = () =>
    new Promise<number>((resolve) => {
      calls += 1;
      resolveLoad = resolve;
    });

  const p1 = cache.refresh("a", loader);
  const p2 = cache.refresh("a", loader);
  assert.strictEqual(p1, p2);
  await Promise.resolve();
  assert.equal(calls, 1);

  resolveLoad(42);
  assert.deepEqual(await Promise.all([p1, p2]), [42, 42]);

  // Failing refresh preserves previous cached value and does not stick in-flight
  await assert.rejects(
    cache.refresh("a", async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(cache.peek("a")?.value, 42);

  // Synchronous throw inside loader also cleans up in-flight state
  await assert.rejects(
    cache.refresh("a", () => {
      throw new Error("sync-boom");
    }),
    /sync-boom/,
  );
  assert.equal(await cache.refresh("a", async () => 99), 99);
});

test("SwrCache respects shouldCache and prevents delete/clear mid-flight resurrection", async () => {
  const cache = new SwrCache<string, { ok: boolean; value: number }>({
    shouldCache: (entry) => entry.ok,
  });

  cache.set("k", { ok: true, value: 1 });
  const failed = await cache.refresh("k", async () => ({ ok: false, value: 2 }));
  assert.deepEqual(failed, { ok: false, value: 2 });
  // Good cached value is preserved
  assert.deepEqual(cache.peek("k")?.value, { ok: true, value: 1 });

  let finish!: (val: { ok: boolean; value: number }) => void;
  const inflight = cache.refresh(
    "evicted",
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await Promise.resolve();
  cache.delete("evicted");
  finish({ ok: true, value: 7 });
  await inflight;
  assert.equal(cache.peek("evicted"), undefined);

  const notifications: Array<string | undefined> = [];
  cache.subscribe((k) => notifications.push(k));
  cache.clear();
  assert.deepEqual(notifications, [undefined]);
});
