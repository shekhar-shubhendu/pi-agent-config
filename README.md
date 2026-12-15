# pi-agent-config

Pi extensions and agent configuration.

## Contents

```
.
├── bin/
│   ├── lib/
│   │   └── installer.mjs
│   └── install.mjs
├── extensions/
│   ├── lib/
│   │   ├── advisor.ts
│   │   ├── image-attachments.ts
│   │   ├── litellm-models.ts
│   │   ├── litellm-router.ts
│   │   ├── model-list.ts
│   │   ├── model-picker.ts
│   │   ├── reviewer.ts
│   │   ├── settings.ts
│   │   └── status-ui.ts
│   ├── advisor.ts
│   ├── freehand-like.md
│   ├── freehand-like.ts
│   ├── gitleaks-guard.ts
│   ├── image-attachments.ts
│   ├── litellm.ts
│   ├── reviewer.md
│   └── reviewer.ts
├── tests/
│   ├── advisor.test.ts
│   ├── gitleaks-guard.test.ts
│   ├── image-attachments.test.ts
│   ├── installer.test.ts
│   ├── litellm-models.test.ts
│   ├── litellm-router.test.ts
│   ├── litellm-router-cli.test.ts
│   ├── persistence.test.ts
│   ├── reviewer.test.ts
│   └── reviewer-cli.test.ts
├── package.json
└── README.md
```

## Extensions

In the interactive footer, each loaded extension reports its state, for example:
`● FreeHand on`  `○ Gitleaks off`  `⇄ LiteLLM auto → selected-model`  `◎ Reviewer claude-opus-4-6`  `◎ Advisor claude-opus-4-6` (styled as theme-aware pills).
The first two follow `/freehand` and `/gitleaks`; `on` means enabled, not that a scan passed.
LiteLLM shows `auto` until the router picks a model, the model ID for a manual selection,
or `inactive` when using another provider. Reviewer shows the configured reviewer model ID,
`session` when inheriting the active session model, or `reviewing…` (`reviewing (auto → selected-model)…`
when routed via `litellm/auto`) while a review subagent is running. Advisor shows `off` until
`/advisor on`, then the advisor model ID (or `session` when it inherits the session model).
These indicators do not trigger scans or API calls.

### `extensions/freehand-like.ts`

FreeHand-like mode for Pi.

It makes Pi behave like Microsoft's [FreeHand](https://github.com/microsoft/FreeHand) harness:

- replaces the normal system prompt with a small, purely descriptive prompt
- hides the `read`, `edit`, and `write` tools, leaving `bash` for file operations; turning the mode off restores only the file tools that were active before
- adds `context` without disabling other tools such as MCP integrations
- the `context` tool lets the model inspect or prune its own conversation history
- adds a per-turn meter line the model can see: `context 30.4k / 200k (15%)`, turn and run cost, elapsed time, and a prune hint once the window passes 70%
- `context` supports `list` (per-entry estimated tokens plus `sort=size`, `role`, `type`, `minTokens`, `limit`), `edit` (replace or remove) and `summarize` (replace a range with a head+tail digest); applied batches are logged, and `/freehand edits` / `/freehand undo` inspect and revert them
- `freehand.hideTools` chooses which tools the mode withdraws (default `read`, `edit`, `write`), and a project `.pi/settings.json` whose `freehand` key overrides the global toggle
- keeps the session's skills and MCP servers available in the minimal prompt
- relies on automatic compaction being disabled in `.pi/settings.json`
- toggles at runtime with `/freehand`, `/freehand on`, `/freehand off`, `/freehand status`, `/freehand edits`, or `/freehand undo`

The base prompt lives in `extensions/freehand-like.md`. Edit it and run `/reload` to pick up changes.

The toggle is persisted across sessions in `~/.pi/agent/settings.json` under `"freehand"` (defaults to enabled).

### `extensions/gitleaks-guard.ts`

Content guard that uses the [gitleaks](https://github.com/gitleaks/gitleaks) CLI to scan content before it reaches the model provider.

It scans:

- user prompts
- tool calls before execution
- tool results (including `details` and `structuredContent`)
- assistant messages
- the assembled outgoing context before each model request
- the final provider request payload before it leaves the machine
- agent-start system prompt injections
- compaction inputs and summaries

If gitleaks finds a potential secret, the content is blocked or replaced with a safe warning and Pi notifies you. It fails closed: if gitleaks cannot be run, the content is blocked.

Runtime toggle:

```
/gitleaks on
/gitleaks off
/gitleaks status
```

The toggle is persisted across sessions in `~/.pi/agent/settings.json` under `"gitleaks"` (defaults to enabled).

Prerequisites:

- install the `gitleaks` CLI and make sure it is on `PATH`
- if gitleaks is installed somewhere else, set `GITLEAKS_PATH=/path/to/gitleaks`
- optionally set `GITLEAKS_CONFIG=/path/to/gitleaks.toml` to use a custom ruleset

### `extensions/litellm.ts`

Connects Pi to any [LiteLLM](https://www.litellm.ai/) gateway and registers its models as a Pi provider.

It:

- reads the gateway URL and the name of the API-key environment variable
- fetches the model catalog from `<backend-url>/v1/models` and enriches capabilities (`supports_vision`, `supports_reasoning`), token limits, and pricing from `/model/info` and `/model_group/info` when available; transient gateway errors (408, 429, and 5xx) are retried using Pi's native `settings.retry` exponential backoff (`baseDelayMs × 2^(attempt−1)`, capped at `maxAgentDelayMs`) before failing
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
/litellm model [model-id]
/litellm models [images]
/litellm status
```

`/litellm setup` also fetches the catalog immediately. Select the provider's models through `/model`, `/litellm model <id>`, or `pi --model litellm/<model-id>`. When you select a LiteLLM model, that selection is persisted in `~/.pi/agent/settings.json` (under `litellm.model`, `defaultProvider`, and `defaultModel`) and restored across sessions.

#### Optional task routing

Add a `router` block to `~/.pi/agent/litellm.json`, alongside the existing provider settings. Replace the two execution model IDs below with IDs from your gateway catalog; their descriptions tell the router when paying for the more capable model is worthwhile.

```json
{
  "baseUrl": "http://localhost:4000/v1",
  "apiKeyEnv": "LITELLM_API_KEY",
  "router": {
    "enabled": true,
    "decisionModel": "decision-model",
    "endpoint": "/v1/decisions",
    "fallback": "standard-model",
    "candidates": [
      {
        "id": "fast-model",
        "description": "Lowest cost. Routine edits, summaries and simple questions."
      },
      {
        "id": "standard-model",
        "description": "Higher cost. Complex debugging, planning and multi-file changes."
      }
    ]
  }
}
```

Restart Pi or `/reload`, then select `/model litellm/auto` (or `pi --model litellm/auto`). Use your configured provider name in place of `litellm`. Manual selections never call Decisions. Omit `router` or set `enabled` to `false` to disable it. If `auto` already exists in the gateway catalog, it remains a normal gateway model.

- Configure `decisionModel` with the model ID your gateway provides for decisions/routing (defaults to `"decision-model"` if omitted). The default path is `/v1/decisions` at the gateway origin. Overrides must use the same origin and the [Decisions choice API](https://developers.openai.com/api/docs/guides/decisions). The router uses the provider credential and does not follow redirects.
- For each new user request, the router sends up to 4,096 characters of its text and the eligible choice descriptions. No system prompt, prior conversation, images or tool outputs are sent to Decisions. The chosen chat model gets the normal Pi context. Short follow-ups that depend on earlier messages may be harder to classify.
- Only catalog models on the shortlist qualify; a transcript containing images requires a model advertised as image-capable. With one eligible model, routing is local. Otherwise, on a timeout (5 seconds), bad response or network failure, the router uses the configured fallback **only if eligible**. Cancellation stops the request. A tool continuation stays on the chosen model or fails if it can no longer handle the transcript.
- The interactive status line and `/litellm status` show the last selected model and whether it was a fallback. At $0.10 per million decision input tokens, 500 input tokens cost $0.00005 in addition to execution. Actual savings depend on the shortlist and workload.

To run the offline router tests (Node 24+ and Pi CLI on `PATH`): `npm test` (or `node --test tests/*.test.ts`).

Environment-only setup is supported too:

```sh
export LITELLM_BASE_URL=http://localhost:4000
export LITELLM_API_KEY_ENV=MY_LITELLM_KEY
export MY_LITELLM_KEY=sk-...
pi
```

The first session after setup fetches and saves the catalog automatically.

### `extensions/reviewer.ts`

Adds a `/review` slash command and a model-callable `review` tool that launch an isolated, read-only reviewer subagent.

It:

- is **on by default**; `/review off` blocks new reviews from both the slash command and the agent tool, and `/review on` re-enables them. This persists across sessions without stopping reviews already in progress.
- persists the reviewer toggle and model as `reviewer.enabled` and `reviewer.model` in `~/.pi/agent/settings.json` (reviews use the active session model when `reviewer.model` is unset)
- launches a separate `pi` subagent process (`--mode json -p --no-session --tools read,grep,find,ls,bash`) with an isolated context window
- automatically detects and follows any installed code-review skill (such as `code-review`) loaded in the session; falls back to `extensions/reviewer.md` only when no code-review skill is present
- exposes a `review` tool so the active model can request an independent review of its own work; in interactive sessions the tool returns immediately and posts the findings as a message that starts the next turn, so a slow review never blocks the session
- lets the active model steer a running review with the tool's `steer` (and optional `reviewId`) parameter: the message is handed to the reviewer subagent through a bridge extension and delivered before its next model call
- prevents recursive reviewer invocations inside the reviewer subagent

Usage from a Pi session:

```text
/review                        # interactive target picker
/review staged [notes]         # staged git changes
/review unstaged [notes]       # unstaged working tree changes
/review uncommitted [notes]    # all uncommitted changes (alias: diff)
/review pr [#|url] [notes]     # pull request (current branch or specified PR)
/review branch [base] [notes]  # current branch diff against base branch
/review commit [ref] [notes]   # specific commit or range (default: HEAD)
/review <anything>             # free-form review target / instructions
/review on | off               # enable or disable new reviews (persisted)
/review model [query|id]       # open searchable model picker (or set directly)
/review model clear            # reset to active session model
/review thinking [level]       # pick or set reviewer thinking level (persisted)
/review thinking clear         # back to the session thinking level
/review cancel                 # cancel active background review(s)
/review status                 # show on/off state, model, and active review skill
```

When invoked via `/review` in interactive sessions, the reviewer runs in the background so you can continue chatting while it works (use `/review cancel` to stop it). When it finishes, the review output is posted into the session transcript (without triggering an extra turn) so you can inspect it immediately or ask the main agent to fix findings.

### `extensions/advisor.ts`

A pair-programming partner for the main agent. Every turn the doer takes is summarized into a
small digest and sent to a second model with its own context. The advisor answers with at most one
note, which is injected inline before the doer's next request:

- `[advisor] …` — a quiet aside, cheap to ignore
- `[advisor · concern] …` — a specific risk with a concrete failure mode; the doer is asked to
  address it or say why it won't
- `[advisor · blocker] …` — the turn must not stand; the doer has to resolve it or justify it

The advisor never sees the doer's conversation, only what the doer *did*: the user request, the
tool calls with their arguments and results (truncated), and the assistant's own words. That is
what lets it catch what the doer rushed past — a dropped field, a test that was not run, a
destructive command, a "fixed" that the diff does not support.

It:

- is **off by default**; enable with `/advisor on` (persisted in `~/.pi/agent/settings.json` under
  `"advisor": { "enabled": true, ... }`)
- runs its own model, picked with `/advisor model` (the same searchable model picker as `/review
  model`) or set directly with `/advisor model <provider>/<id>`; when unset it falls back to the
  active session model
- calls the model through the provider registry (`ctx.modelRegistry.streamSimple`, with the session
  id so provider wrappers that decorate requests still apply), so no subagent process is spawned per
  turn and the advisor keeps its own message history across a run
- never stalls the doer: the call has a timeout (default 8s), inherits the turn's abort signal,
  and a failed or slow advisor is silent — the turn proceeds
- caps itself at 3 notes per user request (configurable), after which notes ride along passively
  instead of forcing a response, so it cannot loop with its own effect
- records its own model spend through `pi.appendUsage` (`kind: "advisor"`), so the footer cost, the per-model breakdown in `/session` and the context meter include it instead of undercounting the run
- skips the turn that merely answers one of its notes and does not re-raise a note it already gave

Usage:

```text
/advisor                       # status: on/off, model, min severity, last note, last error
/advisor on | off              # enable or disable (persisted)
/advisor model                 # searchable model picker (same one as /review model)
/advisor model <provider>/<id> # set directly; an unknown spec opens the picker pre-filtered
/advisor model clear           # inherit the session model
/advisor thinking [level]      # pick or set advisor thinking level (persisted; default off)
/advisor thinking clear        # back to off
/advisor min aside|concern|blocker  # drop notes below this severity
```

Set `PI_ADVISOR_DEBUG=1` to see per-turn decisions on stderr (`skipped`, `severity=…`, `call failed: …`).

Settings live under `"advisor"` in `~/.pi/agent/settings.json`:

```json
{
  "advisor": {
    "enabled": true,
    "model": "anthropic/claude-opus-4-6",
    "minSeverity": "aside",
    "maxNotesPerRun": 3,
    "timeoutMs": 8000,
    "maxTokens": 800
  }
}
```

### `extensions/image-attachments.ts`

Turns pasted, drag-dropped, or clipboard-provided images into first-class `ImageContent` attachments in Pi conversations.

It:

- automatically replaces pasted or drag-dropped image paths/URLs in the editor with clean placeholders like `[#image 1]`, `[#image 2]` and stores the images in memory immediately
- lets you delete any `[#image N]` placeholder from the editor text before sending to drop that image
- sends your text with the placeholder(s) plus the attached `ImageContent` blocks on submit
- renders submitted images back into the conversation transcript so you can confirm what was attached
- checks if the active model supports images before sending; for text-only models, converts image blocks to base64 data URI text blocks
- supports clipboard paste via `ctrl+shift+v`, `/paste-image [prompt]`, or `[clipboard]` token

## Installing in Pi

### Install a single extension

Use the built-in CLI via `npx` to enable only the extension(s) you want in Pi's `settings.json` (global `~/.pi/agent/settings.json` by default, or `.pi/settings.json` with `-l`/`--local`). Pi will automatically fetch the package and load only the selected extension(s) on next start or `/reload`:

```sh
# FreeHand-like mode
npx github:shekhar-shubhendu/pi-agent-config freehand-like

# Gitleaks secret guard
npx github:shekhar-shubhendu/pi-agent-config gitleaks-guard

# LiteLLM provider & auto-router
npx github:shekhar-shubhendu/pi-agent-config litellm

# Background code reviewer
npx github:shekhar-shubhendu/pi-agent-config reviewer

# Pair-programming advisor
npx github:shekhar-shubhendu/pi-agent-config advisor

# Image attachments
npx github:shekhar-shubhendu/pi-agent-config image-attachments
```

You can also combine or manage selections:

```sh
# Install multiple extensions at once
npx github:shekhar-shubhendu/pi-agent-config gitleaks-guard reviewer

# Replace any previously selected extensions with only this one
npx github:shekhar-shubhendu/pi-agent-config --only freehand-like

# Remove one extension
npx github:shekhar-shubhendu/pi-agent-config --remove gitleaks-guard

# Install project-locally (.pi/settings.json)
npx github:shekhar-shubhendu/pi-agent-config -l image-attachments

# List available extensions
npx github:shekhar-shubhendu/pi-agent-config --list
```

Running the command again for another extension merges it additively with your existing selection.

### Option A: install all extensions as a Pi package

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
  -e extensions/image-attachments.ts \
  -e extensions/litellm.ts \
  -e extensions/reviewer.ts
```

If you are outside the repo, use absolute paths:

```sh
pi \
  -e /path/to/pi-agent-config/extensions/freehand-like.ts \
  -e /path/to/pi-agent-config/extensions/gitleaks-guard.ts \
  -e /path/to/pi-agent-config/extensions/image-attachments.ts \
  -e /path/to/pi-agent-config/extensions/litellm.ts \
  -e /path/to/pi-agent-config/extensions/reviewer.ts
```

### Option C: project-local `.pi/extensions` directory

For a single project, copy the files into the project-local extension directory and run Pi from that project:

```sh
mkdir -p .pi/extensions
cp /path/to/pi-agent-config/extensions/*.ts /path/to/pi-agent-config/extensions/*.md .pi/extensions/
cp -R /path/to/pi-agent-config/extensions/lib .pi/extensions/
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
- `litellm.ts` writes its gateway config to `~/.pi/agent/litellm.json` and its model cache to `~/.pi/agent/litellm-models.json`. Override the latter with `modelsFile` in the config or `LITELLM_MODELS_FILE`.
- Persistence across sessions for FreeHand mode (`freehand`), Gitleaks guard (`gitleaks`), LiteLLM model selection (`litellm.model`, `defaultProvider`, `defaultModel`), reviewer settings (`reviewer.enabled`, `reviewer.model`), and the advisor config (`advisor`) is stored in Pi's global `~/.pi/agent/settings.json`.
- Every extension reads and writes that file through `extensions/lib/settings.ts`, which:
  - only touches its own top-level key, so one extension can never drop another's settings,
  - serializes writes with a `settings.json.lock` file, so two open Pi windows cannot lose each other's updates (a lock older than 5s from a crashed process is broken automatically),
  - writes to `settings.json.tmp-<pid>-<ts>`, fsyncs it, and renames it into place, so a crash cannot leave a truncated file,
  - reports write failures (read-only home directory, unexpected JSON) as a notification instead of silently not saving,
  - re-reads the file when another session changes a relevant key, so `/freehand`, `/gitleaks`, `/advisor`, and `/review` settings converge across windows without `/reload`,
  - validates known keys: a malformed value is reported once per session ("settings.json \"advisor\": \"minSeverity\" must be one of ...") and never blocks startup or overwrites the file.
