# pi-agent-config

Pi extensions and agent configuration.

## Contents

```
.
└── extensions/
    ├── freehand-like.ts
    └── gitleaks-guard.ts
```

## Extensions

### `extensions/freehand-like.ts`

FreeHand-like mode for Pi.

It makes Pi behave like Microsoft's [FreeHand](https://github.com/microsoft/FreeHand) harness:

- replaces the normal system prompt with a small, purely descriptive prompt
- leaves the model with a single `bash` tool plus a `context` tool
- the `context` tool lets the model inspect or prune its own conversation history
- adds a per-turn meter line the model can see (context tokens, cost, elapsed time)
- relies on automatic compaction being disabled in `.pi/settings.json`
- toggles at runtime with `/freehand`, `/freehand on`, `/freehand off`, or `/freehand status`

The toggle is per-session and in memory. A new session starts with FreeHand mode enabled.

### `extensions/gitleaks-guard.ts`

Prompt/tool-result guard that uses the [gitleaks](https://github.com/gitleaks/gitleaks) CLI to scan content before it reaches the model provider.

It scans:

- user prompts
- tool results
- assistant messages

If gitleaks finds a potential secret, the content is blocked or replaced with a safe warning and Pi notifies you. It fails closed: if gitleaks cannot be run, the content is blocked.

Runtime toggle:

```
/gitleaks on
/gitleaks off
/gitleaks status
```

Prerequisites:

- install the `gitleaks` CLI and make sure it is on `PATH`
- if gitleaks is installed somewhere else, set `GITLEAKS_PATH=/path/to/gitleaks`

## Installing in Pi

### Option A: install this repo as a Pi package

From a git remote:

```sh
pi install git:github.com:shekhar-shubhendu/pi-agent-config
```

Or clone the repo and install the local path:

```sh
git clone https://github.com/shekhar-shubhendu/pi-agent-config.git
cd pi-agent-config
pi install .
```

Install project-locally instead of globally by adding `-l`:

```sh
pi install . -l
```

This writes the package into Pi's settings and makes the extensions under `extensions/` available to Pi.

### Option B: load the extension files directly

Run Pi with `-e` for each extension:

```sh
pi \
  -e extensions/freehand-like.ts \
  -e extensions/gitleaks-guard.ts
```

If you are outside the repo, use absolute paths:

```sh
pi \
  -e /path/to/pi-agent-config/extensions/freehand-like.ts \
  -e /path/to/pi-agent-config/extensions/gitleaks-guard.ts
```

### Option C: project-local `.pi/extensions` directory

For a single project, copy the files into the project-local extension directory and run Pi from that project:

```sh
mkdir -p .pi/extensions
cp /path/to/pi-agent-config/extensions/*.ts .pi/extensions/
pi
```

## Notes

- These extensions are TypeScript files. Pi loads them directly; no build step is needed.
- `freehand-like.ts` expects automatic compaction to be disabled for the intended behavior. Set it in `.pi/settings.json` if needed:

```json
{
  "compaction": {
    "enabled": false
  }
}
```

- `gitleaks-guard.ts` needs the `gitleaks` binary unless `GITLEAKS_PATH` points to one.
