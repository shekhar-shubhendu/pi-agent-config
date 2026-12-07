# pi-agent-config

Pi extensions and agent configuration.

## Contents

```
.
└── extensions/
    ├── freehand-like.md
    ├── freehand-like.ts
    ├── gitleaks-guard.ts
    └── litellm.ts
```

## Extensions

### `extensions/freehand-like.ts`

FreeHand-like mode for Pi.

It makes Pi behave like Microsoft's [FreeHand](https://github.com/microsoft/FreeHand) harness:

- replaces the normal system prompt with a small, purely descriptive prompt
- leaves the model with a single `bash` tool plus a `context` tool
- the `context` tool lets the model inspect or prune its own conversation history
- adds a per-turn meter line the model can see (context tokens, cost, elapsed time)
- keeps the session's skills and MCP servers available in the minimal prompt
- relies on automatic compaction being disabled in `.pi/settings.json`
- toggles at runtime with `/freehand`, `/freehand on`, `/freehand off`, or `/freehand status`

The base prompt lives in `extensions/freehand-like.md`. Edit it and run `/reload` to pick up changes.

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

### `extensions/litellm.ts`

Connects Pi to any [LiteLLM](https://www.litellm.ai/) gateway and registers its models as a Pi provider.

It:

- reads the gateway URL and the name of the API-key environment variable
- fetches the model catalog from `<backend-url>/v1/models`
- stores the catalog in `~/.pi/agent/litellm-models.json`
- registers a `litellm` provider using the OpenAI-compatible API
- can refresh the catalog manually or through Pi's model refresh hook
- never stores the API key itself, only the environment variable name

Configuration is stored in `~/.pi/agent/litellm.json`:

```json
{
  "baseUrl": "http://localhost:4000/v1",
  "apiKeyEnv": "LITELLM_API_KEY",
  "provider": "litellm",
  "modelsFile": "litellm-models.json"
}
```

Configure and refresh from a Pi session:

```text
/litellm setup http://localhost:4000 LITELLM_API_KEY
/litellm refresh
/litellm status
```

`/litellm setup` also fetches the catalog immediately. Select the provider's models through `/model` or `pi --model litellm/<model-id>`.

Environment-only setup is supported too:

```sh
export LITELLM_BASE_URL=http://localhost:4000
export LITELLM_API_KEY_ENV=MY_LITELLM_KEY
export MY_LITELLM_KEY=sk-...
pi
```

The first session after setup fetches and saves the catalog automatically.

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
  -e extensions/gitleaks-guard.ts \
  -e extensions/litellm.ts
```

If you are outside the repo, use absolute paths:

```sh
pi \
  -e /path/to/pi-agent-config/extensions/freehand-like.ts \
  -e /path/to/pi-agent-config/extensions/gitleaks-guard.ts \
  -e /path/to/pi-agent-config/extensions/litellm.ts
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
- `litellm.ts` writes its config to `~/.pi/agent/litellm.json` and its model cache to `~/.pi/agent/litellm-models.json`. Override the latter with `modelsFile` in the config or `LITELLM_MODELS_FILE`.
