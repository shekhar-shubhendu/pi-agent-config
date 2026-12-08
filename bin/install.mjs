#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  listAvailableExtensions,
  resolveExtensionNames,
  updateSettingsPackages,
} from "./lib/installer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, "..");

function readPackageJson() {
  const pkgPath = path.join(PACKAGE_ROOT, "package.json");
  return JSON.parse(fs.readFileSync(pkgPath, "utf8"));
}

function getSettingsPath(local) {
  if (local) {
    return path.join(process.cwd(), ".pi", "settings.json");
  }
  const agentDir =
    process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "settings.json");
}

function printUsage(available) {
  const names = available.map((e) => `  - ${e.name} (${e.path})`).join("\n");
  console.log(`Usage: pi-agent-config [options] <extension...>

Install or manage individual extensions from pi-agent-config in Pi's settings.json.

Options:
  --list         List available extensions
  --only         Replace the enabled extension list with only the given extension(s)
  --remove       Remove the given extension(s) from the enabled list
  -l, --local    Update project-local .pi/settings.json instead of global settings
  -h, --help     Show this help message

Available extensions:
${names}

Examples:
  npx github:shekhar-shubhendu/pi-agent-config gitleaks-guard
  npx github:shekhar-shubhendu/pi-agent-config gitleaks-guard reviewer
  npx github:shekhar-shubhendu/pi-agent-config --only freehand-like
  npx github:shekhar-shubhendu/pi-agent-config --remove gitleaks-guard
  npx github:shekhar-shubhendu/pi-agent-config -l image-attachments`);
}

function parseArgs(argv) {
  const flags = {
    list: false,
    only: false,
    remove: false,
    local: false,
    help: false,
  };
  const positionals = [];

  for (const arg of argv) {
    if (arg === "--list") flags.list = true;
    else if (arg === "--only") flags.only = true;
    else if (arg === "--remove") flags.remove = true;
    else if (arg === "-l" || arg === "--local") flags.local = true;
    else if (arg === "-h" || arg === "--help") flags.help = true;
    else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (flags.only && flags.remove) {
    throw new Error("Cannot combine --only and --remove.");
  }

  return { flags, positionals };
}

function main() {
  const pkgJson = readPackageJson();
  const available = listAvailableExtensions(pkgJson);

  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  const { flags, positionals } = parsed;

  if (flags.help) {
    printUsage(available);
    process.exit(0);
  }

  if (flags.list) {
    for (const ext of available) {
      console.log(`${ext.name}\t${ext.path}`);
    }
    process.exit(0);
  }

  if (positionals.length === 0) {
    printUsage(available);
    process.exit(1);
  }

  let resolved;
  try {
    resolved = resolveExtensionNames(positionals, available);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  const settingsPath = getSettingsPath(flags.local);
  let settings = {};

  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, "utf8");
    try {
      settings = JSON.parse(raw);
    } catch (err) {
      console.error(`Error: Failed to parse ${settingsPath}: ${err.message}`);
      process.exit(1);
    }
  }

  const mode = flags.remove ? "remove" : flags.only ? "only" : "add";
  let result;
  try {
    result = updateSettingsPackages(settings, {
      mode,
      extensions: resolved,
      available,
    });
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  if (result.changed) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, `${JSON.stringify(result.settings, null, 2)}\n`, "utf8");
  }

  if (mode === "remove") {
    if (!result.changed) {
      console.log(`pi-agent-config is not configured in ${settingsPath}; nothing to remove.`);
    } else if (result.removedPackage) {
      console.log(`Removed pi-agent-config from ${settingsPath} (no extensions remaining).`);
    } else {
      console.log(
        `Updated ${settingsPath}. Enabled extensions: ${result.extensions.join(", ")}`
      );
    }
  } else {
    console.log(
      `Updated ${settingsPath}. Enabled extensions: ${result.extensions.join(", ")}`
    );
    console.log("Restart Pi or run /reload to apply.");
  }
}

main();
