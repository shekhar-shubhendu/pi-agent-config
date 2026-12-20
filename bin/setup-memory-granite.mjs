import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

if (process.platform !== "darwin") throw new Error("Granite memory setup is supported on macOS only.");
if (process.argv.length > 3) throw new Error("Usage: node bin/setup-memory-granite.mjs [agent-directory]");
process.umask(0o077);
const agent = resolve(process.argv[2] ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
const directory = join(agent, "memory");
await mkdir(directory, { recursive: true, mode: 0o700 });
const info = await lstat(directory);
if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error("Memory helper directory must be private and owned by the current user.");
const bun = await realpath(execFileSync("/usr/bin/which", ["bun"], { encoding: "utf8", cwd: directory }).trim());
const manifest = new URL("./lib/memory-granite.json", import.meta.url);
const { repo, revision, files } = JSON.parse(await readFile(manifest, "utf8"));
const runtime = await mkdtemp(join(directory, "granite-"));
try {
  const dependencies = { "@huggingface/transformers": "4.3.2", "onnxruntime-node": "1.23.2" };
  await writeFile(join(runtime, "package.json"), JSON.stringify({ name: "pi-memory-granite", private: true, dependencies,
    overrides: { "onnxruntime-node": dependencies["onnxruntime-node"], "onnxruntime-web": "npm:onnxruntime-common@1.23.2" } }));
  execFileSync(bun, ["install"], { cwd: runtime, stdio: "inherit", timeout: 120_000 });
  for (const [file, digest] of Object.entries(files)) {
    const dest = join(runtime, "models", repo, file);
    await mkdir(dirname(dest), { recursive: true });
    const response = await fetch(`https://huggingface.co/${repo}/resolve/${revision}/${file}`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error(`Could not download ${file}: HTTP ${response.status}`);
    await pipeline(response.body, createWriteStream(dest, { flags: "wx", mode: 0o600 }));
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(dest)) hash.update(chunk);
    if (hash.digest("hex") !== digest) throw new Error(`Digest mismatch for ${file}`);
  }
  await copyFile(manifest, join(runtime, "memory-granite.json"));
  const helper = join(runtime, "memory-granite.mjs");
  await copyFile(new URL("./lib/memory-granite.mjs", import.meta.url), helper);
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const launcher = join(runtime, "launcher");
  await writeFile(launcher, `#!/bin/sh\nexec ${quote(bun)} --no-install ${quote(helper)}\n`, { flag: "wx", mode: 0o700 });
  await rename(launcher, join(directory, "embedding-helper"));
} catch (error) {
  await rm(runtime, { recursive: true, force: true });
  throw error;
}
console.log(`Granite installed in ${directory}. Enable memory.semanticRecall in the global Pi settings to use it.`);
console.log(`Active Granite runtime: ${runtime}`);
