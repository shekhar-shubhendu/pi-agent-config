import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_PACKAGE_SOURCE,
  isMatchingPackageSource,
  listAvailableExtensions,
  resolveExtensionNames,
  updateSettingsPackages,
} from "../bin/lib/installer.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN_PATH = join(REPO_ROOT, "bin", "install.mjs");

const SAMPLE_AVAILABLE = [
  { name: "freehand-like", path: "extensions/freehand-like.ts" },
  { name: "gitleaks-guard", path: "extensions/gitleaks-guard.ts" },
  { name: "litellm", path: "extensions/litellm.ts" },
  { name: "reviewer", path: "extensions/reviewer.ts" },
  { name: "image-attachments", path: "extensions/image-attachments.ts" },
];

test("listAvailableExtensions parses package.json pi.extensions", () => {
  const result = listAvailableExtensions({
    pi: {
      extensions: [
        "extensions/freehand-like.ts",
        "./extensions/gitleaks-guard.ts",
      ],
    },
  });
  assert.deepEqual(result, [
    { name: "freehand-like", path: "extensions/freehand-like.ts" },
    { name: "gitleaks-guard", path: "extensions/gitleaks-guard.ts" },
  ]);
});

test("isMatchingPackageSource matches git, https, and .git variants", () => {
  assert.equal(isMatchingPackageSource("git:github.com/shekhar-shubhendu/pi-agent-config"), true);
  assert.equal(isMatchingPackageSource("git:github.com:shekhar-shubhendu/pi-agent-config"), true);
  assert.equal(isMatchingPackageSource("https://github.com/shekhar-shubhendu/pi-agent-config"), true);
  assert.equal(isMatchingPackageSource("https://github.com/shekhar-shubhendu/pi-agent-config.git"), true);
  assert.equal(isMatchingPackageSource("git:github.com/shekhar-shubhendu/pi-agent-config@v1"), true);
  assert.equal(isMatchingPackageSource("npm:@example/other"), false);
});

test("resolveExtensionNames accepts short names and paths, deduplicates, and rejects unknown", () => {
  assert.deepEqual(
    resolveExtensionNames(
      ["gitleaks-guard", "extensions/reviewer.ts", "gitleaks-guard"],
      SAMPLE_AVAILABLE
    ),
    ["extensions/gitleaks-guard.ts", "extensions/reviewer.ts"]
  );

  assert.throws(
    () => resolveExtensionNames(["does-not-exist"], SAMPLE_AVAILABLE),
    /Unknown extension "does-not-exist"/
  );
});

test("updateSettingsPackages adds fresh package entry and preserves existing keys", () => {
  const { settings, changed } = updateSettingsPackages(
    { defaultProvider: "anthropic", packages: ["npm:@other/pkg"] },
    {
      mode: "add",
      extensions: ["extensions/gitleaks-guard.ts"],
      available: SAMPLE_AVAILABLE,
    }
  );

  assert.equal(changed, true);
  assert.equal(settings.defaultProvider, "anthropic");
  assert.deepEqual(settings.packages, [
    "npm:@other/pkg",
    {
      source: DEFAULT_PACKAGE_SOURCE,
      extensions: ["extensions/gitleaks-guard.ts"],
    },
  ]);
});

test("updateSettingsPackages merges additively, replaces with --only, and removes with --remove", () => {
  const initial = {
    packages: [
      {
        source: DEFAULT_PACKAGE_SOURCE,
        extensions: ["extensions/gitleaks-guard.ts"],
      },
    ],
  };

  const added = updateSettingsPackages(initial, {
    mode: "add",
    extensions: ["extensions/reviewer.ts", "extensions/gitleaks-guard.ts"],
    available: SAMPLE_AVAILABLE,
  });
  assert.deepEqual(added.extensions, [
    "extensions/gitleaks-guard.ts",
    "extensions/reviewer.ts",
  ]);

  const replaced = updateSettingsPackages(added.settings, {
    mode: "only",
    extensions: ["extensions/litellm.ts"],
    available: SAMPLE_AVAILABLE,
  });
  assert.deepEqual(replaced.extensions, ["extensions/litellm.ts"]);

  const removedLast = updateSettingsPackages(replaced.settings, {
    mode: "remove",
    extensions: ["extensions/litellm.ts"],
    available: SAMPLE_AVAILABLE,
  });
  assert.equal(removedLast.removedPackage, true);
  assert.deepEqual(removedLast.settings.packages, []);
});

test("updateSettingsPackages only narrows a full install on explicit only or remove", () => {
  const initial = {
    packages: ["https://github.com/shekhar-shubhendu/pi-agent-config"],
  };

  for (const entry of [initial.packages[0], { source: initial.packages[0], skills: [] }]) {
    const result = updateSettingsPackages({ packages: [entry] }, {
      mode: "add", extensions: ["extensions/freehand-like.ts"], available: SAMPLE_AVAILABLE,
    });
    assert.equal(result.changed, false);
    assert.deepEqual(result.settings.packages, [entry]);
  }
  const narrowed = updateSettingsPackages(initial, {
    mode: "only",
    extensions: ["extensions/freehand-like.ts"],
    available: SAMPLE_AVAILABLE,
  });
  assert.deepEqual(narrowed.settings.packages, [
    {
      source: "https://github.com/shekhar-shubhendu/pi-agent-config",
      extensions: ["extensions/freehand-like.ts"],
    },
  ]);

  const removedOne = updateSettingsPackages(initial, {
    mode: "remove",
    extensions: ["extensions/freehand-like.ts"],
    available: SAMPLE_AVAILABLE,
  });
  assert.deepEqual(removedOne.settings.packages, [
    {
      source: "https://github.com/shekhar-shubhendu/pi-agent-config",
      extensions: [
        "extensions/gitleaks-guard.ts",
        "extensions/litellm.ts",
        "extensions/reviewer.ts",
        "extensions/image-attachments.ts",
      ],
    },
  ]);
});

test("updateSettingsPackages throws when settings.packages is not an array", () => {
  assert.throws(
    () =>
      updateSettingsPackages(
        { packages: "invalid" },
        {
          mode: "add",
          extensions: ["extensions/gitleaks-guard.ts"],
          available: SAMPLE_AVAILABLE,
        }
      ),
    /must be an array/
  );
});

test("CLI integration: installs globally via PI_CODING_AGENT_DIR and locally via -l", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-installer-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));

  const agentDir = join(dir, "agent");
  const projectDir = join(dir, "project");
  await mkdir(projectDir, { recursive: true });

  // --list
  const listRun = spawnSync(process.execPath, [BIN_PATH, "--list"], {
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });
  assert.equal(listRun.status, 0);
  assert.match(listRun.stdout, /gitleaks-guard\textensions\/gitleaks-guard\.ts/);
  assert.match(listRun.stdout, /memory\textensions\/memory\.ts/);

  // Global install
  const globalRun = spawnSync(
    process.execPath,
    [BIN_PATH, "gitleaks-guard"],
    {
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    }
  );
  assert.equal(globalRun.status, 0, globalRun.stderr);

  // Additive second install
  const globalRun2 = spawnSync(
    process.execPath,
    [BIN_PATH, "reviewer"],
    {
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    }
  );
  assert.equal(globalRun2.status, 0, globalRun2.stderr);

  const globalSettings = JSON.parse(
    await readFile(join(agentDir, "settings.json"), "utf8")
  );
  assert.deepEqual(globalSettings.packages, [
    {
      source: DEFAULT_PACKAGE_SOURCE,
      extensions: [
        "extensions/gitleaks-guard.ts",
        "extensions/reviewer.ts",
      ],
    },
  ]);

  // Project-local install (-l)
  const localRun = spawnSync(
    process.execPath,
    [BIN_PATH, "-l", "image-attachments"],
    {
      cwd: projectDir,
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    }
  );
  assert.equal(localRun.status, 0, localRun.stderr);

  const localSettings = JSON.parse(
    await readFile(join(projectDir, ".pi", "settings.json"), "utf8")
  );
  assert.deepEqual(localSettings.packages, [
    {
      source: DEFAULT_PACKAGE_SOURCE,
      extensions: ["extensions/image-attachments.ts"],
    },
  ]);

  // Malformed JSON is not overwritten
  const badPath = join(agentDir, "settings.json");
  await writeFile(badPath, "{ bad json", "utf8");
  const badRun = spawnSync(process.execPath, [BIN_PATH, "litellm"], {
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /not valid JSON/);
  assert.equal(await readFile(badPath, "utf8"), "{ bad json");
});

test("installed CLI reports before/after and respects the Pi settings lock", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-npx-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, "node_modules/pi-agent-config");
  for (const path of ["bin", "package.json", "extensions/lib"]) {
    await cp(join(REPO_ROOT, path), join(pkg, path), { recursive: true });
  }
  const settings = join(dir, "settings.json");
  const full = JSON.stringify({ packages: [DEFAULT_PACKAGE_SOURCE] });
  await writeFile(settings, full);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(pkg, "bin/install.mjs"), ...args], {
    encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: dir },
  });
  const add = run("reviewer");
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /Before: all.*\nAfter: all/);
  assert.equal(await readFile(settings, "utf8"), full);
  await writeFile(`${settings}.lock`, "busy");
  const busy = run("--only", "reviewer");
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /timed out/);
  assert.equal(await readFile(settings, "utf8"), full);
});
