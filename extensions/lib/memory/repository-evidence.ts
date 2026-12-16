import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { posix } from "node:path";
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
const SENSITIVE = /(?:^|[\/._-])(?:secrets?|credentials?|private[-_]?keys?|passwords?|tokens?|keystores?|kubeconfig)(?=$|[\/._-])/i;

function pathAllowed(path: string): boolean {
  if (!path || Buffer.byteLength(path) > 200 || /[\p{C}\\:]/u.test(path) || path.includes("\ufffd")) return false;
  if (SENSITIVE.test(path) || /\.(?:pem|key|p12|pfx|jks|gpg|kdbx|lock)$/i.test(path)) return false;
  return path.split("/").every(part => part && !/^(?:\.{1,2}|\.git|\.pi|\.agents|\.ssh|\.aws|\.gnupg|\.kube|\.env(?:rc)?(?:[._-].*)?|\.npmrc|\.netrc|\.pypirc|\.dockercfg|auth\.json|settings\.xml|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?|node_modules|vendor|dist|build|target|coverage)$/i.test(part));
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

export async function repositoryEvidence(root: string, signal: AbortSignal) {
  // Read only staged Git blobs. Never pass a model-provided pathname to Git or
  // the filesystem. Disable ambient repo overrides, hooks and lazy fetches.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
  const git = async (args: string[], maxBuffer: number) => {
    signal.throwIfAborted();
    const { stdout } = await run("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: root, env, signal, encoding: "buffer", maxBuffer, timeout: 3_000,
    });
    return stdout;
  };
  try {
    const top = (await git(["rev-parse", "--show-toplevel"], 8_192)).toString().replace(/\r?\n$/, "");
    if (realpathSync(top) !== root) throw new Error();
  } catch {
    signal.throwIfAborted();
    throw new Error("Memory bootstrap requires an accessible Git worktree root.");
  }

  let records: string[];
  let ignored: Set<string>;
  try {
    const listed = await git(["ls-files", "--cached", "--stage", "--full-name", "-z"], MAX_INDEX_BYTES);
    records = listed.toString().split("\0");
    const omitted = await git(["ls-files", "--cached", "--ignored", "--exclude-standard", "--full-name", "-z"], MAX_INDEX_BYTES);
    ignored = new Set(omitted.toString().split("\0"));
  } catch {
    signal.throwIfAborted();
    throw new Error("Memory bootstrap could not read the Git index within its limits.");
  }
  const blobs = new Map<string, string>();
  for (const record of records) {
    // Only regular stage-0 files: not unmerged entries, symlinks or submodules.
    const match = /^100(?:644|755) ([0-9a-f]{40}(?:[0-9a-f]{24})?) 0\t(.+)$/s.exec(record);
    if (!match) continue;
    const [, oid, path] = match;
    if (pathAllowed(path) && !ignored.has(path) && (seedPriority(path) !== Infinity || SOURCE_OR_CONFIG.test(path))) blobs.set(path, oid);
  }
  const available = [...blobs.keys()];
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
        let blob: Buffer;
        try { blob = await git(["cat-file", "blob", blobs.get(path)!], MAX_BLOB_BYTES); }
        catch (error) {
          signal.throwIfAborted();
          if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") continue;
          throw new Error("Memory bootstrap could not read a tracked Git blob.");
        }
        const text = excerpt(blob);
        if (text) files.push({ path, text });
      }
      return files;
    },
  };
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
