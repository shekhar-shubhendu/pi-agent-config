import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_BLOB_BYTES = 32 * 1024;
const MAX_EXCERPT_BYTES = 2_000;
const MAX_SEED_FILES = 6;
export const MAX_DEEP_FILES = 6;
const MAX_CATALOG_FILES = 160;
const MAX_CATALOG_BYTES = 8_000;

const DOC = /^(?:readme|agents|contributing|architecture|development)(?:\.(?:md|rst|txt|adoc))?$/i;
const MANIFEST = /^(?:package\.json|deno\.jsonc?|pyproject\.toml|requirements\.txt|go\.mod|cargo\.toml|gemfile|composer\.json|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|makefile|justfile|dockerfile|cmakelists\.txt|[^/]+\.(?:sln|csproj)|\.gitlab-ci\.ya?ml|jenkinsfile)$/i;
const SOURCE_OR_CONFIG = /\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kts?|scala|groovy|rb|php|c|h|cc|cpp|hpp|cs|fsx?|swift|m|mm|sql|proto|svelte|vue|dart|exs?|erl|hs|lua|sh|ps1|tf|mdx?|rst|adoc|txt|jsonc?|ya?ml|toml|xml|ini)$/i;
const SENSITIVE = /(?:^|[\/._-])(?:secrets?|credentials?|(?:private|api|access)[-_]?keys?|service[-_]?accounts?|passwords?|tokens?|keystores?|kubeconfig)(?=$|[\/._-])/i;

function pathAllowed(path: string): boolean {
  if (!path || Buffer.byteLength(path) > 200 || /[\p{C}\\:]/u.test(path) || path.includes("\ufffd")) return false;
  if (/(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.ya?ml|\.yarnrc\.ya?ml)$/i.test(path) || /\.(?:generated|gen)\.[^/]+$/i.test(path) || /\.min\.[cm]?js$/i.test(path)) return false;
  if (SENSITIVE.test(path) || /\.(?:pem|key|p12|pfx|jks|gpg|kdbx|lock)$/i.test(path)) return false;
  return path.split("/").every(part => part && !/^(?:\.{1,2}|\.git|\.pi|\.agents|\.ssh|\.aws|\.gnupg|\.(?:kube|docker|config|azure|gcloud|terraform|vault|oci|password-store|git-credentials|cargo)|\.env(?:rc)?(?:[._-].*)?|\.npmrc|\.netrc|\.pypirc|\.dockercfg|auth\.json|settings\.xml|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?|node_modules|vendor|dist|build|target|coverage|generated|__generated__|__pycache__|venv|\.(?:venv|next|nuxt|svelte-kit|turbo|cache|gradle|tox|mypy_cache|pytest_cache))$/i.test(part));
}

function seedPriority(path: string): number {
  const name = posix.basename(path);
  const root = path === name;
  if (DOC.test(name)) return root ? 0 : (/^(?:docs|\.github)\//i.test(path) ? 3 : Infinity);
  if (MANIFEST.test(name)) return root ? 1 : 4;
  if (/^(?:\.github\/workflows\/[^/]+|\.circleci\/config)\.ya?ml$/i.test(path)) return 2;
  return Infinity;
}

function deepPriority(path: string): number {
  if (/(?:^|\/)(?:src|lib|test|tests|app|config|migrations|packages)(?:\/|$)/i.test(path)) return 0;
  return 1;
}

export interface EvidenceFile { path: string; text: string }

const eligible = (path: string) => pathAllowed(path) && (seedPriority(path) !== Infinity || SOURCE_OR_CONFIG.test(path));
const missing = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
async function stat(path: string) {
  try { return await lstat(path); } catch (error) { if (!missing(error)) throw error; }
}

async function walk(root: string, signal: AbortSignal) {
  const paths: string[] = [];
  let visited = 0;
  async function visit(prefix: string) {
    if (prefix && await stat(join(root, prefix, ".git"))) return;
    for await (const entry of await opendir(join(root, prefix))) {
      signal.throwIfAborted();
      if (++visited > 20_000) throw new Error("Memory bootstrap directory exceeds its inventory limit.");
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!pathAllowed(path)) continue;
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && eligible(path)) paths.push(path);
    }
  }
  await visit("");
  return paths;
}

export async function repositoryEvidence(root: string, signal: AbortSignal) {
  // Git lists names and applies ignore rules, but never supplies evidence bytes.
  signal.throwIfAborted();
  if (await realpath(root) !== root) throw new Error("Memory bootstrap requires a canonical project root.");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
  const git = async (args: string[], maxBuffer: number) => {
    signal.throwIfAborted();
    const { stdout } = await run("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: root, env: { ...env, LC_ALL: "C" }, signal, encoding: "buffer", maxBuffer, timeout: 3_000,
    });
    return stdout;
  };
  let top: string | undefined;
  try { top = (await git(["rev-parse", "--show-toplevel"], 8_192)).toString().replace(/\r?\n$/, ""); }
  catch (error) {
    signal.throwIfAborted();
    const { code, stderr } = error as { code?: string | number; stderr?: Buffer };
    if (code !== "ENOENT" && !(code === 128 && stderr?.toString().includes("not a git repository"))) throw error;
    if (await stat(join(root, ".git"))) throw new Error("Memory bootstrap could not verify Git ignore rules.");
  }
  let paths: string[];
  if (top) {
    if (await realpath(top) !== root) throw new Error("Memory bootstrap must start at the Git worktree root.");
    try {
      const listed = await git(["ls-files", "--cached", "--others", "--exclude-standard", "--full-name", "-z"], MAX_INDEX_BYTES);
      const omitted = await git(["ls-files", "--cached", "--ignored", "--exclude-standard", "--full-name", "-z"], MAX_INDEX_BYTES);
      const ignored = new Set(omitted.toString().split("\0"));
      paths = [...new Set(listed.toString().split("\0"))].filter(path => !ignored.has(path) && eligible(path));
    } catch {
      signal.throwIfAborted();
      throw new Error("Memory bootstrap could not list the working tree within its limits.");
    }
  } else paths = await walk(root, signal);

  async function regular(path: string) {
    signal.throwIfAborted();
    let parent = root;
    for (const part of path.split("/").slice(0, -1)) {
      parent = join(parent, part);
      if (!(await stat(parent))?.isDirectory() || await stat(join(parent, ".git"))) return;
    }
    const absolute = join(root, path);
    const entry = await stat(absolute);
    if (entry?.isFile() && entry.nlink === 1 && entry.size <= MAX_BLOB_BYTES && await realpath(absolute).catch(error => {
      if (!missing(error)) throw error;
    }) === absolute) return entry;
  }

  const available: string[] = [];
  paths.sort((a, b) => {
    const priority = (path: string) => seedPriority(path) === Infinity ? 5 + deepPriority(path) : seedPriority(path);
    return priority(a) - priority(b) || a.localeCompare(b);
  });
  for (const path of paths) {
    if (available.length >= MAX_CATALOG_FILES) break;
    if (await regular(path)) available.push(path);
  }
  const seed = available.filter(path => seedPriority(path) !== Infinity)
    .sort((a, b) => seedPriority(a) - seedPriority(b) || a.localeCompare(b)).slice(0, MAX_SEED_FILES);
  const seedSet = new Set(seed);
  const additional = available.filter(path => !seedSet.has(path))
    .sort((a, b) => deepPriority(a) - deepPriority(b) || a.localeCompare(b));
  const catalog = [...seed];
  let catalogBytes = Buffer.byteLength(JSON.stringify(catalog));
  for (const path of additional) {
    if (catalog.length >= MAX_CATALOG_FILES) break;
    catalogBytes += Buffer.byteLength(JSON.stringify(path)) + 1;
    if (catalogBytes > MAX_CATALOG_BYTES) break;
    catalog.push(path);
  }
  const listed = new Set(catalog);

  return {
    seed,
    catalog,
    async read(paths: readonly string[]): Promise<EvidenceFile[]> {
      if (paths.length > Math.max(MAX_SEED_FILES, MAX_DEEP_FILES) || paths.some(path => !listed.has(path))) {
        throw new Error("Memory bootstrap tried to read outside the available repository catalog or exceeded its file limit.");
      }
      const files: EvidenceFile[] = [];
      for (const path of new Set(paths)) {
        const absolute = join(root, path);
        let text: string | undefined;
        try {
          if (!await regular(path)) continue;
          const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const opened = await handle.stat();
            const current = await regular(path);
            if (!opened.isFile() || opened.nlink !== 1 || !current || opened.dev !== current.dev || opened.ino !== current.ino) continue;
            const buffer = Buffer.alloc(MAX_BLOB_BYTES + 1);
            let size = 0;
            while (size < buffer.length) {
              signal.throwIfAborted();
              const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
              if (!bytesRead) break;
              size += bytesRead;
            }
            if (size <= MAX_BLOB_BYTES) text = excerpt(buffer.subarray(0, size));
          } finally { await handle.close(); }
        } catch (error) { if (!missing(error)) throw error; }
        if (text) files.push({ path, text });
      }
      return files;
    },
  };
}

export async function readBootstrapEvidence(root: string, signal: AbortSignal) {
  const repo = await repositoryEvidence(root, signal);
  const seed = new Set(repo.seed);
  const files = [
    ...await repo.read(repo.seed),
    ...await repo.read(repo.catalog.filter(path => !seed.has(path)).slice(0, MAX_DEEP_FILES)),
  ];
  return { files, fingerprint: createHash("sha256").update(JSON.stringify(files)).digest("hex") };
}

function excerpt(blob: Buffer): string | undefined {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(blob).replace(/\r\n?/g, "\n"); }
  catch { return; }
  if (/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\t]/g, ""))) return;
  if (Buffer.byteLength(text) <= MAX_EXCERPT_BYTES) return text.trim();
  // Avoid clipping the middle of a line (and potentially a credential).
  const lines: string[] = [];
  let bytes = 0;
  for (const line of text.split("\n")) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > MAX_EXCERPT_BYTES) break;
    lines.push(line);
  }
  return lines.join("\n").trim();
}
