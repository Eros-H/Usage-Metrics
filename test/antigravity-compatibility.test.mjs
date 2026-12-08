import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL("../", import.meta.url));

test("Usage Metrics loads alongside Paseo's native Antigravity usage source", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usage-metrics-compatibility-"));
  const paseo = (...args) => exec("paseo", [...args, "--home", home], { timeout: 60_000 });
  let started = false;
  t.after(async () => {
    if (started) await paseo("daemon", "stop", "--json");
    await rm(home, { recursive: true, force: true });
  });

  await writeFile(join(home, "config.json"), JSON.stringify({
    version: 1,
    daemon: { listen: "127.0.0.1:0", relay: { enabled: false } },
    pluginsEnabled: true,
  }));
  await paseo("daemon", "start", "--timeout", "20");
  started = true;
  const { daemonVersion } = JSON.parse((await paseo("daemon", "status", "--json")).stdout);
  const [major, minor] = daemonVersion.split(".").map(Number);
  assert.ok(major > 0 || minor >= 19, `Paseo 0.19 or later is required, got ${daemonVersion}`);
  const providers = JSON.parse((await paseo("provider", "ls", "--json")).stdout);
  assert.ok(providers.some(({ provider, enabled }) => provider === "antigravity" && enabled),
    "The built-in Antigravity provider must be enabled");

  await paseo("plugin", "install", checkout, "--json");
  const [plugin] = JSON.parse((await paseo("plugin", "ls", "paseo-usage-metrics", "--json")).stdout);
  assert.equal(plugin.status, "running", plugin.error);
});
