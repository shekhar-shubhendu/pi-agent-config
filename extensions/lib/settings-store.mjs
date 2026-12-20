// Shared by settings.ts and the npx installer. Node does not strip TypeScript
// inside node_modules, so the file transaction must be plain ESM.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

const LOCK_RETRY_MS = 10;
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
/** A lock this old belongs to a process that died while holding it. */
const LOCK_STALE_MS = 5_000;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Strict read used before a write: refuse to clobber a file we cannot parse. */
function readSettingsForWrite(path) {
  if (!existsSync(path)) return { ok: true, settings: {} };
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    return { ok: false, error: `Cannot read ${path}: ${errorMessage(error)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: `${path} is not valid JSON; not saving. Fix the file, then retry.` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `${path} is not a JSON object; not saving. Fix the file, then retry.` };
  }
  return { ok: true, settings: parsed };
}

/** Blocking sleep, so lock retries stay synchronous without spinning. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Cross-process mutex. Node serializes synchronous handlers within one process,
 * so the lock file is what protects two Pi windows from each other.
 */
function acquireLock(path, timeoutMs) {
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // Already gone; nothing to release.
        }
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // The owner released it between EEXIST and stat; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for ${lockPath} (another Pi session is writing settings)`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

/**
 * Write to a temp file in the same directory, fsync it, then rename. The rename
 * is atomic, so a reader either sees the old file or the new one, never a
 * truncated one.
 */
function writeFileAtomic(path, contents) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best effort cleanup only.
    }
    throw error;
  }
  // Persist the rename itself where the platform allows it.
  try {
    const dirFd = openSync(directory, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Not supported everywhere (Windows); the rename still happened.
  }
}

export function mutateSettings(mutate, options, validateKey = () => []) {
  const path = options.path;
  let release;
  try {
    release = acquireLock(path, options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
    const current = readSettingsForWrite(path);
    if (!current.ok) return current;
    const patch = mutate({ ...current.settings });
    if (!Object.keys(patch).length) return { ok: true };
    const problems = Object.keys(patch).flatMap((key) => validateKey(key, patch[key]));
    if (problems.length > 0) return { ok: false, error: problems.join("; ") };
    const next = { ...current.settings };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `Cannot write ${path}: ${errorMessage(error)}` };
  } finally {
    release?.();
  }
}
