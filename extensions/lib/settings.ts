/**
 * Shared settings store for every extension in this package.
 *
 * All of them persist state in Pi's `settings.json` (global by default,
 * project-local when an explicit path is passed). Before this module each
 * extension did its own read-modify-write with `writeFileSync`, which had four
 * problems:
 *
 *   - lost updates: two Pi windows each rewrote the whole file from a stale
 *     read, so toggling `/freehand` in one could revert `/advisor model` in the
 *     other,
 *   - torn files: `writeFileSync` truncates first, so a crash mid-write left an
 *     empty settings.json and every extension fell back to defaults,
 *   - swallowed errors: `catch {}` made a read-only home directory look like a
 *     successful toggle that silently never persisted,
 *   - no propagation: a change in one session was invisible to the others
 *     until `/reload`.
 *
 * This module fixes all four: writes are serialized through a lock file (which
 * makes them safe across processes), written to a temp file, fsynced and
 * renamed into place, failures are returned instead of swallowed, and
 * `watchSettings` reports external edits so open sessions converge.
 *
 * Values are validated on read (warnings, so a hand-edited file never stops Pi
 * from starting) and on write (errors, so a bad value is never persisted).
 */
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { mutateSettings as writeSettings } from "./settings-store.mjs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export type SettingsObject = Record<string, unknown>;

export type SettingsResult = { ok: true } | { ok: false; error: string };

export interface SettingsOptions {
  /** Defaults to the global `~/.pi/agent/settings.json`. */
  path?: string;
  /** How long to wait for another process to release the lock. */
  lockTimeoutMs?: number;
}

const SETTINGS_FILE = "settings.json";

/**
 * The agent config directory, mirroring Pi's `getAgentDir()`: `--agent-dir` and
 * `PI_CODING_AGENT_DIR` override it, otherwise `~/.pi/agent`. Resolved per call
 * (never cached) for the same reason Pi does it: the flag is applied after
 * modules load. Kept dependency-free so this module (and its tests) can be
 * imported outside Pi, where the package is not resolvable.
 */
export function defaultAgentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR;
  if (override) {
    if (override === "~") return homedir();
    if (override.startsWith("~/")) return join(homedir(), override.slice(2));
    return override;
  }
  return join(homedir(), ".pi", "agent");
}

export function defaultSettingsPath(): string {
  return join(defaultAgentDir(), SETTINGS_FILE);
}

function isPlainObject(value: unknown): value is SettingsObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Tolerant read: a missing, unreadable, malformed or non-object file reads as
 * `{}` so a broken settings.json cannot stop Pi from starting. Callers that
 * must not overwrite a hand-edited file rely on `updateSettings`, which is
 * strict.
 */
export function readSettings(path: string = defaultSettingsPath()): SettingsObject {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}


// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Return a human-readable problem, or `undefined` when the value is usable. */
export type SettingValidator = (value: unknown) => string | undefined;

const validators = new Map<string, SettingValidator>();

/**
 * Register a validator for one top-level key. Only the extension that owns the
 * key should register it, and it must be registered before the first
 * `settingWarnings`/`updateSettings` call that touches the key.
 */
export function registerSettingValidator(key: string, validate: SettingValidator): void {
  validators.set(key, validate);
}

function validateKey(key: string, value: unknown): string[] {
  if (value === undefined) return [];
  const validate = validators.get(key);
  if (!validate) return [];
  const problem = validate(value);
  return problem ? [`settings.json "${key}": ${problem}`] : [];
}

/** Warnings for the given keys, for extensions to report once per session. */
export function settingWarnings(keys: readonly string[], path: string = defaultSettingsPath()): string[] {
  const settings = readSettings(path);
  return keys.flatMap((key) => validateKey(key, settings[key]));
}

export interface SettingsReadResult {
  settings: SettingsObject;
  warnings: string[];
  /** True when the file exists but is missing, unreadable or not valid JSON. */
  malformed: boolean;
}

export function readSettingsWithWarnings(path: string = defaultSettingsPath()): SettingsReadResult {
  const settings = readSettings(path);
  const warnings = [...validators.keys()].flatMap((key) => validateKey(key, settings[key]));
  let malformed = false;
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      malformed = !isPlainObject(parsed);
    } catch {
      malformed = true;
    }
  }
  return { settings, warnings, malformed };
}

/**
 * Read-modify-write the settings file under the lock. `mutate` receives the
 * current settings and returns the keys to write; `undefined` removes a key.
 * Only the returned keys are validated and written, so unrelated keys (and
 * other extensions' blocks) are preserved even when they are malformed.
 */
export function mutateSettings(
  mutate: (settings: SettingsObject) => SettingsObject,
  options: SettingsOptions = {},
): SettingsResult {
  return writeSettings(mutate, { ...options, path: options.path ?? defaultSettingsPath() }, validateKey);
}

/** Merge top-level keys; `undefined` deletes the key. */
export function updateSettings(patch: SettingsObject, options: SettingsOptions = {}): SettingsResult {
  return mutateSettings(() => patch, options);
}

export function updateSetting(key: string, value: unknown, options: SettingsOptions = {}): SettingsResult {
  return updateSettings({ [key]: value }, options);
}

// ---------------------------------------------------------------------------
// Toggle helpers (the shape used by `/freehand` and `/gitleaks`)
// ---------------------------------------------------------------------------

/**
 * Toggles have historically been stored as a bare boolean but read as
 * `{ enabled: boolean }` too. Accept both so either shape keeps working.
 */
export function parseToggle(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (isPlainObject(value) && typeof value.enabled === "boolean") return value.enabled;
  return fallback;
}

export function readToggle(
  key: string,
  fallback: boolean,
  path: string = defaultSettingsPath(),
): boolean {
  return parseToggle(readSettings(path)[key], fallback);
}

export function writeToggle(key: string, enabled: boolean, options: SettingsOptions = {}): SettingsResult {
  return updateSetting(key, enabled, options);
}

export const toggleValidator: SettingValidator = (value) => {
  if (typeof value === "boolean") return undefined;
  if (isPlainObject(value) && typeof value.enabled === "boolean") return undefined;
  return "must be true/false or { \"enabled\": true/false }";
};

// ---------------------------------------------------------------------------
// Change propagation
// ---------------------------------------------------------------------------

export interface SettingsChange {
  path: string;
  /** Top-level keys whose value differs from the previous read. */
  keys: string[];
  settings: SettingsObject;
}

/**
 * Watch the settings file for edits from other sessions. Writes are atomic
 * renames, which replaces the inode, so the directory is watched instead of the
 * file. Events are debounced and only reported when a value actually changed,
 * so a session does not react to its own writes.
 *
 * Returns an unsubscribe function; it is safe to call more than once.
 */
export function watchSettings(
  listener: (change: SettingsChange) => void,
  options: { path?: string; debounceMs?: number } = {},
): () => void {
  const path = options.path ?? defaultSettingsPath();
  const name = basename(path);
  const debounceMs = options.debounceMs ?? 50;
  let snapshot = readSettings(path);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher;
  try {
    watcher = watch(dirname(path), { persistent: false }, (_event, filename) => {
      // Temp files and lock files share the directory; ignore them.
      if (filename && filename.toString() !== name) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        const settings = readSettings(path);
        const keys = changedKeys(snapshot, settings);
        snapshot = settings;
        if (keys.length === 0) return;
        try {
          listener({ path, keys, settings });
        } catch {
          // A listener must never be able to break the watcher.
        }
      }, debounceMs);
      timer.unref?.();
    });
  } catch {
    // Missing directory or unsupported platform: no propagation, no failure.
    return () => {};
  }
  watcher.on("error", () => {});
  watcher.unref?.();
  return () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    try {
      watcher.close();
    } catch {
      // Already closed.
    }
  };
}

function changedKeys(before: SettingsObject, after: SettingsObject): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.push(key);
  }
  return changed;
}
