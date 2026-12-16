# pi-agent-config

Six extensions for the [Pi coding agent](https://pi.dev/): a minimal harness, secret scanning, LiteLLM model routing, background code review, a pair-programming advisor, and image attachments. Install them individually or as one Pi package.

[Getting started](#getting-started) · [Extensions](#extensions) · [Configuration](#configuration) · [Project structure](#project-structure) · [Testing](#testing) · [Contributing](#contributing)

## Features

| Extension | What it adds | In Pi |
| --- | --- | --- |
| [FreeHand-like](#freehand-like) | Minimal prompt, configurable tool set, and manual context management | `/freehand` |
| [Gitleaks guard](#gitleaks-guard) | Local secret scanning before content reaches a model provider | `/gitleaks status` |
| [LiteLLM](#litellm) | Gateway model discovery, model selection, and optional per-request routing | `/litellm status` |
| [Reviewer](#reviewer) | Independent code review in a background Pi process | `/review` |
| [Advisor](#advisor) | A second model that flags risks as the main agent works | `/advisor` |
| [Image attachments](#image-attachments) | Paste or drop images into the chat editor | `/paste-image` |

## Getting started

- Install [Pi](https://pi.dev/) and make sure `pi` is on `PATH`.
- Use Node.js 24+ for the installer and tests. The extensions are TypeScript; Pi loads them without a build step.
- Install [Gitleaks](https://github.com/gitleaks/gitleaks) **before** enabling the guard or installing the full package. The guard is enabled by default and blocks content if it cannot scan it.
- You only need a LiteLLM gateway to use the LiteLLM extension.

### Install selected extensions

```sh
npx github:shekhar-shubhendu/pi-agent-config reviewer image-attachments
```

- Use the installer IDs `freehand-like`, `gitleaks-guard`, `litellm`, `reviewer`, `advisor`, and `image-attachments`.
- Start Pi or run `/reload` in an open session. Pi fetches the package and loads the selected extensions.
- Selections are global by default and additive. Pass `-l` to write the selection to the current project's `.pi/settings.json` instead.

| To | Add these arguments after `npx github:shekhar-shubhendu/pi-agent-config` |
| --- | --- |
| List available extensions | `--list` |
| Replace your selection | `--only freehand-like` |
| Remove an extension from your selection | `--remove gitleaks-guard` |
| Select an extension for this project | `-l image-attachments` |

### Install the full package

```sh
pi install git:github.com:shekhar-shubhendu/pi-agent-config
```

- Add `-l` for a project-local install.
- From a local clone, run `pi install .` instead.
- To try an extension without installing it, run `pi -e extensions/reviewer.ts` from the clone. Repeat `-e` for each additional file or use absolute paths from another directory.
- To load extensions from `.pi/extensions/`, copy the selected `.ts` files along with their companion `.md` files and the `extensions/lib/` directory.

## Extensions

FreeHand, Gitleaks, LiteLLM, Reviewer, and Advisor display their state in Pi's interactive footer. `Gitleaks on` means scanning is enabled, not that a scan passed. Status indicators do not trigger scans or API calls.

### FreeHand-like

- Enabled by default. Inspired by Microsoft's [FreeHand](https://github.com/microsoft/FreeHand) harness.
- Uses a [short system prompt](extensions/freehand-like.md), keeps skills and MCP tools available, and hides `read`, `edit`, and `write` by default. File operations go through `bash`.
- Gives the model a `context` tool to list, edit, or summarize conversation history. The per-turn meter reports context use, total input with cache reads and writes, cost, and elapsed time, with a prune hint at 70% or higher. Meter notes stay in the model transcript so ordinary follow-ups can reuse the same prompt prefix; pruning earlier messages still changes it.
- Set `freehand.hideTools` to change which tools are hidden. A project `freehand` setting takes precedence over the global setting.
- Disable automatic compaction for manual context management: set `"compaction": { "enabled": false }` in `.pi/settings.json`.

| Command | Action |
| --- | --- |
| `/freehand`, `/freehand on`, `/freehand off` | Toggle or set the mode; turning it off restores the tools it hid |
| `/freehand status` | Check the current mode |
| `/freehand edits`, `/freehand undo` | Inspect or revert logged context edits |

### Gitleaks guard

- Enabled by default. Scans prompts, assistant messages, tool calls and results, system prompt additions, compaction content, outgoing model context, and final provider payloads.
- Blocks or replaces flagged content and notifies you. If Gitleaks cannot run, the guard blocks the content rather than sending it unscanned.
- Put `gitleaks` on `PATH` or set `GITLEAKS_PATH` to the binary. Set `GITLEAKS_CONFIG` to use a custom ruleset.
- Use `/gitleaks on`, `/gitleaks off`, or `/gitleaks status` to manage the guard.

### LiteLLM

- Registers models from a [LiteLLM](https://www.litellm.ai/) gateway as a Pi provider. Reads `/v1/models` and uses gateway metadata for capabilities, token limits, and pricing when available.
- Caches the catalog in `~/.pi/agent/litellm-models.json`. Override the path with `modelsFile` or `LITELLM_MODELS_FILE`.
- Saves the gateway URL and **environment variable name**, not the API key, in `~/.pi/agent/litellm.json`. Export the key in the shell that launches Pi.
- For environment-only setup, set `LITELLM_BASE_URL` and `LITELLM_API_KEY_ENV` (defaults to `LITELLM_API_KEY`).

| Command | Action |
| --- | --- |
| `/litellm setup http://localhost:4000 LITELLM_API_KEY` | Save the connection settings and fetch the catalog |
| `/litellm refresh` | Refresh the catalog |
| `/litellm models [images]` | List models, optionally filtering to image-capable models |
| `/litellm model [model-id]` | Pick a model or select one by ID |
| `/litellm status` | Show the connection, cache, and routing status |

You can also select a model with `/model` or launch Pi with `pi --model litellm/<model-id>`. LiteLLM model selections persist across sessions.

#### Optional task routing

Add a `router` block to `~/.pi/agent/litellm.json`. Replace the decision model and candidate IDs with models available on your gateway.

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
      { "id": "fast-model", "description": "Routine edits, summaries, and simple questions." },
      { "id": "standard-model", "description": "Complex debugging, planning, and multi-file changes." }
    ]
  }
}
```

- Restart Pi or run `/reload`, then select `/model litellm/auto` or start with `pi --model litellm/auto`. Use your provider name if it is not `litellm`.
- Manual model selections bypass routing. Omit `router` or set `enabled` to `false` to disable it. If the gateway already lists `auto`, that ID remains a regular model.
- The [Decisions endpoint](https://developers.openai.com/api/docs/guides/decisions) must be on the gateway's origin. It receives up to 4,096 characters of the latest user request and the eligible choice descriptions, not prior messages, images, or tool outputs. The selected model receives the normal Pi context.
- Only catalog models on the shortlist are eligible. Image transcripts require image support; a tool continuation keeps its selected model or fails if that model can no longer handle the transcript.
- One eligible model is selected locally. If the decision call fails or times out after five seconds, the configured fallback is used only if eligible. The status shows the selected model and whether it was a fallback.

### Reviewer

- Enabled by default. Starts an isolated Pi subagent and uses an installed code-review skill when available, otherwise the [bundled review prompt](extensions/reviewer.md).
- `/review` runs in the background in interactive sessions and posts the outcome to the transcript without starting another turn. The model-callable `review` tool starts a new turn when findings arrive and can steer an active review.
- The reviewer defaults to the session model. Without a review-specific thinking level, it uses the session level for an inherited model or the model default for a separately configured model.

| Command | Action |
| --- | --- |
| `/review` | Open the target picker |
| `/review staged`, `/review unstaged`, `/review uncommitted` | Review local changes; `diff` aliases `uncommitted` |
| `/review pr [# or URL]`, `/review branch [base]`, `/review commit [ref]` | Review a PR, a branch diff, or a commit or range |
| `/review <target>` | Pass a free-form review target or instructions |
| `/review model [query or ID]`, `/review model clear` | Pick a model or restore session inheritance |
| `/review thinking [level]`, `/review thinking clear` | Set a thinking level or restore the default |
| `/review view` or `Ctrl+R` (`Cmd+R` in supported terminals) | Open the live reviewer transcript at the latest output. Scroll up to pause; press `G` or `End` to follow again. |
| `/review on`, `/review off`, `/review status`, `/review cancel` | Toggle new reviews, check status, or cancel active reviews |

### Advisor

- **Off by default.** Sends a digest of the main agent's turn to a second model: the user request, tool calls and truncated results, and the assistant's output. It does not send the full conversation.
- Injects at most one note per turn: an aside, a concern with a concrete risk, or a blocker. By default, at most three notes per user request can trigger another turn; subsequent notes are passive.
- Uses the configured model or inherits the session model. No subprocess is needed; its usage is included in Pi's session cost. Calls time out after eight seconds by default.
- Set `PI_ADVISOR_DEBUG=1` to print per-turn decisions to stderr. Tune `advisor.maxNotesPerRun`, `advisor.timeoutMs`, and `advisor.maxTokens` in settings.

| Command | Action |
| --- | --- |
| `/advisor` | Show status, model, severity threshold, and the last note or error |
| `/advisor on`, `/advisor off` | Enable or disable the advisor |
| `/advisor model [provider/id]`, `/advisor model clear` | Pick a model or restore session inheritance |
| `/advisor thinking [level]`, `/advisor thinking clear` | Set the thinking level or restore the default (`off`) |
| `/advisor min aside`, `/advisor min concern`, `/advisor min blocker` | Set the minimum note severity |

### Image attachments

- Paste or drop an image path or URL into the editor. The extension stores the image in memory and inserts a placeholder such as `[#image 1]`.
- Paste from the clipboard with `Ctrl+Shift+V`, `/paste-image [prompt]`, or the `[clipboard]` token.
- Delete a placeholder before submitting to omit that image. Submitted images render in the transcript.
- Image-capable models receive image attachments; text-only models receive base64 data URI text instead.

## Configuration

| Location | Stores |
| --- | --- |
| `~/.pi/agent/settings.json` | Global extension selection and runtime preferences: `freehand`, `gitleaks`, `litellm.model`, `reviewer`, and `advisor`, plus Pi's default model selection |
| `.pi/settings.json` | Project-local package selection and settings such as the FreeHand override and compaction |
| `~/.pi/agent/litellm.json` | Gateway URL, API-key variable name, catalog path, and optional routing settings |
| `~/.pi/agent/litellm-models.json` | Cached gateway model catalog |

- The paths above assume Pi's default agent directory. `PI_CODING_AGENT_DIR` can override it.
- Extensions share a [settings helper](extensions/lib/settings.ts) that validates known keys, locks and atomically writes changes, and lets active Pi sessions pick up supported changes without a reload.

## Project structure

| Path | Purpose |
| --- | --- |
| [`extensions/`](extensions/) | Pi extension entry points and prompt files |
| [`extensions/lib/`](extensions/lib/) | Shared settings, model selection, routing, and UI helpers |
| [`bin/`](bin/) | CLI for installing selected extensions |
| [`tests/`](tests/) | Unit and Pi CLI integration tests |

## Testing

Run from the repository root with Node.js 24+ and `pi` on `PATH`:

```sh
npm test
```

- Tests cover installer settings, context operations, secret-guard behavior, attachments, model discovery and routing, and reviewer and advisor behavior.
- The LiteLLM router integration tests use a local mock gateway; no live LiteLLM account is required.

## Contributing

- [Open an issue](https://github.com/shekhar-shubhendu/pi-agent-config/issues) for a bug or feature proposal. For bugs, include your Pi and Node.js versions and a minimal reproduction with secrets removed.
- For a pull request, add or update tests for behavior changes and run `npm test`.
