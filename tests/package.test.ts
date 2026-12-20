import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("Pi discovers all seven extensions together from the local package manifest", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-package-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../", import.meta.url));
  await writeFile(join(dir, "settings.json"), JSON.stringify({ packages: [root] }));
  const pi = spawnSync("pi", ["--agent-dir", dir, "--offline", "--mode", "rpc", "--no-session", "--no-approve", "-ns", "--no-mcp"], {
    cwd: dir, timeout: 15_000, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir },
    input: JSON.stringify({ id: "commands", type: "get_commands" }) + "\n",
  });
  assert.equal(pi.status, 0, pi.error?.message ?? pi.stderr);
  const response = pi.stdout.trim().split("\n").map(line => JSON.parse(line)).find(event => event.id === "commands");
  assert.ok(response?.success, pi.stderr);
  const commands = response.data.commands.map((command: { name: string }) => command.name);
  for (const name of ["freehand", "tokens", "gitleaks", "litellm", "review", "paste-image", "advisor", "memory"]) {
    assert.ok(commands.includes(name), `Missing /${name}: ${pi.stderr}`);
  }
});
