import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("review inspector renders and navigates a live transcript using Pi's TUI", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-inspector-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL("./fixtures/reviewer-inspector.ts", import.meta.url));
  const result = spawnSync("pi", ["--agent-dir", dir, "-ne", "-e", fixture, "-ns", "--no-session", "--mode", "rpc"], {
    cwd: dir,
    input: '{"type":"get_state"}\n',
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /review-inspector-assertions-passed/, `${result.stderr}\n${result.stdout}`);
});
