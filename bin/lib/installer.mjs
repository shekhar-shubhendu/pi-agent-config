import path from "node:path";

export const DEFAULT_PACKAGE_SOURCE = "git:github.com/shekhar-shubhendu/pi-agent-config";
const REPO_SLUG = "github.com/shekhar-shubhendu/pi-agent-config";

export function normalizeRepoSource(source) {
  if (typeof source !== "string") return "";
  let s = source.trim();
  if (s.startsWith("git:")) {
    s = s.slice(4);
  }
  s = s.replace(/^https?:\/\//, "");
  s = s.replace(/^ssh:\/\/git@/, "");
  s = s.replace(/^git@([^:]+):/, "$1/");
  s = s.replace(/^([^:/]+):([^/])/, "$1/$2");
  s = s.replace(/\.git(?:@.*)?$/, "");
  // Also strip @ref if present after repo slug without .git
  const atIdx = s.indexOf("@");
  if (atIdx !== -1) {
    s = s.slice(0, atIdx);
  }
  s = s.replace(/\/+$/, "");
  return s.toLowerCase();
}

export function isMatchingPackageSource(source) {
  return normalizeRepoSource(source) === REPO_SLUG;
}

export function listAvailableExtensions(pkgJson) {
  const raw = pkgJson?.pi?.extensions;
  if (!Array.isArray(raw)) {
    throw new Error("package.json is missing a pi.extensions array.");
  }
  return raw.map((extPath) => {
    const normalizedPath = extPath.replace(/^\.\//, "");
    const base = path.posix.basename(normalizedPath);
    const name = base.replace(/\.(ts|js|mjs|mts)$/, "");
    return { name, path: normalizedPath };
  });
}

export function resolveExtensionNames(inputs, available) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error(
      `No extensions specified. Available extensions: ${available.map((e) => e.name).join(", ")}`
    );
  }

  const byName = new Map(available.map((e) => [e.name, e.path]));
  const byPath = new Map(available.map((e) => [e.path, e.path]));
  const resolved = [];
  const seen = new Set();

  for (const rawInput of inputs) {
    const trimmed = String(rawInput).trim().replace(/^\.\//, "");
    let matchedPath = byPath.get(trimmed) ?? byName.get(trimmed);
    if (!matchedPath) {
      const stripped = trimmed
        .replace(/^extensions\//, "")
        .replace(/\.(ts|js|mjs|mts)$/, "");
      matchedPath = byName.get(stripped);
    }
    if (!matchedPath) {
      throw new Error(
        `Unknown extension "${rawInput}". Available extensions: ${available.map((e) => e.name).join(", ")}`
      );
    }
    if (!seen.has(matchedPath)) {
      seen.add(matchedPath);
      resolved.push(matchedPath);
    }
  }

  return resolved;
}

function dedupePreserveOrder(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function updateSettingsPackages(
  settings,
  { mode = "add", extensions, available, source = DEFAULT_PACKAGE_SOURCE }
) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("settings.json root must be a JSON object.");
  }
  if (settings.packages !== undefined && !Array.isArray(settings.packages)) {
    throw new Error('settings.json "packages" field must be an array.');
  }

  const packages = [...(settings.packages ?? [])];
  const existingIdx = packages.findIndex((entry) => {
    if (typeof entry === "string") return isMatchingPackageSource(entry);
    if (entry && typeof entry === "object" && typeof entry.source === "string") {
      return isMatchingPackageSource(entry.source);
    }
    return false;
  });

  const allPaths = available.map((e) => e.path);

  if (mode === "remove") {
    if (existingIdx === -1) {
      return {
        settings: { ...settings, packages },
        extensions: [],
        removedPackage: false,
        changed: false,
      };
    }

    const existing = packages[existingIdx];
    const currentExtensions =
      typeof existing === "string" || !Array.isArray(existing.extensions)
        ? allPaths
        : existing.extensions;
    const toRemove = new Set(extensions);
    const remaining = currentExtensions.filter((ext) => !toRemove.has(ext));

    if (remaining.length === 0) {
      packages.splice(existingIdx, 1);
      return {
        settings: { ...settings, packages },
        extensions: [],
        removedPackage: true,
        changed: true,
      };
    }

    const nextEntry =
      typeof existing === "string"
        ? { source: existing, extensions: remaining }
        : { ...existing, extensions: remaining };
    packages[existingIdx] = nextEntry;
    return {
      settings: { ...settings, packages },
      extensions: remaining,
      removedPackage: false,
      changed: true,
    };
  }

  if (existingIdx === -1) {
    const nextEntry = { source, extensions: [...extensions] };
    packages.push(nextEntry);
    return {
      settings: { ...settings, packages },
      extensions: [...extensions],
      removedPackage: false,
      changed: true,
    };
  }

  const existing = packages[existingIdx];
  let nextExtensions;
  if (mode === "only" || typeof existing === "string" || !Array.isArray(existing.extensions)) {
    nextExtensions = [...extensions];
  } else {
    nextExtensions = dedupePreserveOrder([...existing.extensions, ...extensions]);
  }

  const nextEntry =
    typeof existing === "string"
      ? { source: existing, extensions: nextExtensions }
      : { ...existing, extensions: nextExtensions };

  packages[existingIdx] = nextEntry;
  return {
    settings: { ...settings, packages },
    extensions: nextExtensions,
    removedPackage: false,
    changed: true,
  };
}
