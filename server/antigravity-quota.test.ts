import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AntigravityQuotaSource,
  buildUsageReport,
  parseAgyQuotaJson,
  parseAgyQuotaText,
} from "./antigravity-quota.ts";

const SAMPLE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.75,
              reset_time: "2026-12-05T02:20:19Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9,
              reset_time: "2026-11-28T07:20:19Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.4,
              reset_time: "2026-11-28T06:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

test("parseAgyQuotaJson extracts buckets and strips epoch-zero reset times", () => {
  const buckets = parseAgyQuotaJson(SAMPLE_JSON);
  assert.ok(buckets);
  assert.equal(buckets.length, 4);

  const gemini5h = buckets.find((b) => b.id === "gemini-5h");
  assert.ok(gemini5h);
  assert.equal(Math.round(gemini5h.usedPct), 10);
  assert.equal(gemini5h.resetsAt, "2026-11-28T07:20:19.000Z");

  const thirdPartyWeekly = buckets.find((b) => b.id === "3p-weekly");
  assert.ok(thirdPartyWeekly);
  assert.equal(thirdPartyWeekly.usedPct, 0);
  assert.equal(thirdPartyWeekly.resetsAt, null);
});

test("buildUsageReport orders 5h before weekly and sets tones", () => {
  const report = buildUsageReport(SAMPLE_JSON, "2026-11-28T02:40:00.000Z");
  assert.equal(report.status, "available");
  assert.deepEqual(
    report.windows.map((w) => w.id),
    ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"],
  );
  assert.equal(report.windows[0]?.usedPct, 10);
  assert.equal(report.windows[1]?.usedPct, 25);
  assert.equal(report.windows[2]?.usedPct, 60);
  assert.equal(report.windows[3]?.usedPct, 0);
});

test("parseAgyQuotaText parses tab-separated fallback output", () => {
  const stdout = [
    "Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-05T00:00:00Z",
    "Gemini Models\tFive Hour Limit Remaining\t92%\t2026-11-28T07:00:00Z",
  ].join("\n");
  const buckets = parseAgyQuotaText(stdout);
  assert.equal(buckets.length, 2);
  assert.equal(buckets[0]?.usedPct, 13);
  assert.equal(buckets[1]?.usedPct, 8);
});

test("buildUsageReport returns unavailable on empty output", () => {
  const report = buildUsageReport("");
  assert.equal(report.status, "unavailable");
});

test("AntigravityQuotaSource caches fresh reports, deduplicates in-flight calls, and honors force", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-quota-source-test-"));
  const counterFile = join(dir, "count.txt");
  const scriptPath = join(dir, "mock-agy");
  const script = `#!/bin/sh
echo x >> ${JSON.stringify(counterFile)}
cat <<'EOF'
${SAMPLE_JSON}
EOF
`;
  await writeFile(scriptPath, script, "utf8");
  await chmod(scriptPath, 0o755);

  const source = new AntigravityQuotaSource();
  try {
    const input = { kind: "agy-cli" as const, binary: scriptPath };
    // Concurrent cold calls share one process execution
    const [r1, r2] = await Promise.all([source.fetch(input), source.fetch(input)]);
    assert.equal(r1.status, "available");
    assert.equal(r2.status, "available");

    // Cached call does not re-execute the binary
    const r3 = await source.fetch(input);
    assert.equal(r3.status, "available");
    const countAfterCache = (await readFile(counterFile, "utf8")).trim().split("\n").length;
    assert.equal(countAfterCache, 1);

    // Forced refresh executes the binary again
    const r4 = await source.fetch(input, { force: true });
    assert.equal(r4.status, "available");
    const countAfterForce = (await readFile(counterFile, "utf8")).trim().split("\n").length;
    assert.equal(countAfterForce, 2);
  } finally {
    source.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
