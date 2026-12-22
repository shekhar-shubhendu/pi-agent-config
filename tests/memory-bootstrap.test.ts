import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readBootstrapEvidence, repositoryEvidence } from "../extensions/lib/memory/repository-evidence.ts";

function fixture(t: TestContext, inGit = true) {
  const dir = mkdtempSync(join(tmpdir(), "pi-bootstrap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = realpathSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  if (inGit) git("init");
  const put = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  return { root, git, put };
}

function generatedAndSensitive(put: ReturnType<typeof fixture>["put"]) {
  put("pnpm-lock.yaml", "generated lockfile");
  put("src/client.min.js", "generated minified code");
  put(".yarnrc.yml", "may contain registry authentication");
}
const signal = () => new AbortController().signal;

test("bootstrap reads the current working tree, including unstaged and untracked files before the first commit", async (t) => {
  const { root, git, put } = fixture(t);
  put("README.md", "staged docs\n");
  put("src/index.ts", "// tracked source\n");
  generatedAndSensitive(put);
  put(".env.prod.json", "do not read\n");
  put(".docker/config.json", "do not read docker authentication\n");
  put("src/generated/client.ts", "generated file\n");
  put("src/client.generated.ts", "generated name\n");
  put("README.gen.md", "generated doc\n");
  put("package-lock.json", "generated lock\n");
  put("keys/deploy.pem", "do not read\n");
  put("config/local.json", "not part of the evidence\n");
  put(".gitignore", "config/local.json\n");
  put("AGENTS.md", "untracked docs\n");
  symlinkSync("/etc/hosts", join(root, "CONTRIBUTING.md"));
  git("add", "-f", "README.md", "src/index.ts", ".env.prod.json", "keys/deploy.pem", "config/local.json", ".gitignore", "CONTRIBUTING.md");
  put("README.md", "unstaged replacement\n");
  put("DEVELOPMENT.md", "deleted from the working tree");
  git("add", "DEVELOPMENT.md");
  rmSync(join(root, "DEVELOPMENT.md"));
  put("nested/.git/config", "nested git metadata");
  put("nested/src/external.ts", "excluded nested repository");
  const repo = await repositoryEvidence(root, signal());
  assert.deepEqual(repo.seed, ["AGENTS.md", "README.md"]);
  assert.deepEqual(repo.catalog, ["AGENTS.md", "README.md", "src/index.ts"]);
  assert.deepEqual(await repo.read(repo.seed), [{ path: "AGENTS.md", text: "untracked docs" }, { path: "README.md", text: "unstaged replacement" }]);
  assert.deepEqual(await repo.read(["src/index.ts"]), [{ path: "src/index.ts", text: "// tracked source" }]);
  for (const path of ["../README.md", "/etc/hosts", "CONTRIBUTING.md", ".env.prod.json", "DEVELOPMENT.md", "nested/src/external.ts"]) {
    await assert.rejects(repo.read([path]), /outside the available repository catalog/);
  }
});

test("repository evidence excludes unreadable files and rejects a different project root", async (t) => {
  const { root, git, put } = fixture(t);
  put("README.md", Buffer.from([0, 0xff]));
  put("AGENTS.md", "x".repeat(65_536) + "\n");
  put("sub/normal.ts", "// normal source");
  git("add", ".");
  const repo = await repositoryEvidence(root, signal());
  assert.deepEqual(await repo.read(repo.seed), []);
  await assert.rejects(repositoryEvidence(join(root, "sub"), signal()), /Git worktree root/);
  await assert.rejects(repositoryEvidence(root, AbortSignal.abort()), { name: "AbortError" });
});

test("non-Git bootstrap fingerprints the selected docs and source evidence", async t => {
  const { root, put } = fixture(t, false);
  put("README.md", "build instructions");
  put("src/main.ts", "export const value = 1");
  put("node_modules/foo/main.ts", "dependency");
  generatedAndSensitive(put);
  put(".env", "hidden");
  put(".venv/pkg/README.md", "exclude local dependencies");
  put(".docker/config.json", "exclude docker authentication");
  put("src/generated/client.ts", "exclude generated code");
  put("src/api.gen.ts", "exclude generated code");
  put("npm-shrinkwrap.json", "exclude generated lockfile");
  symlinkSync("/etc", join(root, "src/external"));
  const first = await readBootstrapEvidence(root, signal());
  assert.deepEqual(first.files.map(file => file.path), ["README.md", "src/main.ts"]);
  put("node_modules/foo/main.ts", "changed outside the catalog");
  assert.equal((await readBootstrapEvidence(root, signal())).fingerprint, first.fingerprint);
  put("src/main.ts", "export const value = 2");
  assert.notEqual((await readBootstrapEvidence(root, signal())).fingerprint, first.fingerprint);
});
