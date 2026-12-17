# pi-agent-config

Seven extensions for the [Pi coding agent](https://pi.dev/): a minimal harness, secret scanning, LiteLLM model routing, background code review, a pair-programming advisor, image attachments, and persistent project memory. Install them individually or as one Pi package.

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
| [Memory](#memory) | Explicitly save project knowledge and recall relevant facts in later sessions | `/memory` |

## Getting started

- Install [Pi](https://pi.dev/) and make sure `pi` is on `PATH`.
- Use Node.js 24+ for the installer and tests. The extensions are TypeScript; Pi loads them without a build step.
- Install [Gitleaks](https://github.com/gitleaks/gitleaks) **before** enabling the guard or installing the full package. The guard is enabled by default and blocks content if it cannot scan it.
- You only need a LiteLLM gateway to use the LiteLLM extension.

### Install selected extensions

```sh
npx github:shekhar-shubhendu/pi-agent-config reviewer image-attachments
```

- Use the installer IDs `freehand-like`, `gitleaks-guard`, `litellm`, `reviewer`, `advisor`, `image-attachments`, and `memory`.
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

FreeHand, Gitleaks, LiteLLM, Reviewer, Advisor, and Memory display their state in Pi's interactive footer. `Gitleaks on` means scanning is enabled, not that a scan passed. Status indicators do not trigger scans or API calls.

### FreeHand-like

- Enabled by default. Inspired by Microsoft's [FreeHand](https://github.com/microsoft/FreeHand) harness.
- Uses a [short system prompt](extensions/freehand-like.md), keeps skills and MCP tools available, and hides `read`, `edit`, and `write` by default. File operations go through `bash`.
- Gives the model a `context` tool to list, edit, or summarize conversation history. The per-turn meter reports context use, total input with cache reads and writes, cost, and elapsed time, with a prune hint at 70% or higher. Meter notes stay in the model transcript so ordinary follow-ups can reuse the same prompt prefix; pruning earlier messages still changes it.
- Set `freehand.hideTools` to change which tools are hidden. A project `freehand` setting takes precedence over the global setting.
- Disable automatic compaction for manual context management: set `"compaction": { "enabled": false }` in `.pi/settings.json`.
- `/tokens` works even with FreeHand mode off. It reports provider usage for the active branch’s latest completed request and totals for the whole session, without making a model call.
- The input breakdown estimates sizes for skills, MCP, tools, Memory, and conversation context. It becomes available after a request completes and resets on `/reload`.

| Command | Action |
| --- | --- |
| `/freehand`, `/freehand on`, `/freehand off` | Toggle or set the mode; turning it off restores the tools it hid |
| `/freehand status` | Check the current mode |
| `/freehand edits`, `/freehand undo` | Inspect or revert logged context edits |
| `/tokens` | Show input, output, cache usage, and an estimated context breakdown |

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

### Memory

Memory keeps durable project observations in a local SQLite database: a title and summary for quick lookup, with details, facts, tags, related files, and provenance available on demand. **Memory is off by default.** Projects inherit the global default unless explicitly set to on or off. A separate global master switch can disable every project regardless of its override. Even after enabling it, Pi does not create memories from normal conversations unless you opt into automatic learning. Each trusted Git worktree has its own memory, shared by its subdirectories. Separate clones and worktrees are isolated; outside Git, the canonical working directory is the project.

Install only Memory (the Gitleaks **binary** is required for writes and learning, but the guard extension is optional):

```sh
npx github:shekhar-shubhendu/pi-agent-config memory          # global selection
npx github:shekhar-shubhendu/pi-agent-config -l memory       # project-local selection
pi -e /absolute/path/to/pi-agent-config/extensions/memory.ts  # local development
```

Start Pi or run `/reload` after installation. Use Pi 1.10 or later with native `node:sqlite` (Node 24 recommended). Approve the project in Pi before using Memory; in intentional headless workflows use `--approve` for a project you trust.

#### Example workflow

```text
/memory global on

Remember that this project uses Java 25 and Gradle.
[Approve the proposed memory in Pi.]

[Continue normal development.]

/memory learn
[Review the candidates, select the useful ones, and approve.]

/memory list

[Start a new Pi session in the same project.]

What build conventions does this project use?
```

A natural-language request asks Pi to propose a change; **the tool call cannot authorize its own write**. Pi shows exactly what would be saved, updated, or forgotten, and approval applies only to that operation. Use `/memory remember <text>` to store the supplied text directly, without a learner call. Submit tool-based memory requests as a fresh prompt once Pi is idle, not as a queued follow-up. Identical normalized facts are reported as already remembered. Stable key conflicts and very close matches are proposed as updates rather than silently overwritten; the store never evicts older rows to make room.

`/memory learn` reads the current Pi branch, starting at its last successfully reviewed batch. It sends bounded user/assistant excerpts and selected short shell diagnostics, not raw tool logs, advisor/reviewer activity, or injected memory. FreeHand-hidden content is excluded. It scans evidence locally before sending it to the learner provider, then validates and scans proposed observations. Review distinguishes new entries, duplicates, and possible updates. Cancellation, failures, and partial approvals do not advance the cursor; approved entries from a partial review are not written again on retry. Noninteractive print mode only previews proposals; RPC can approve using Pi’s extension UI protocol.

Use `/memory learn Kafka retries` to select the most relevant bounded window from earlier on the branch without advancing the normal cursor. `/memory learn --all` starts at the beginning, processing up to eight bounded windows per invocation; use `/memory learn` to continue from the last completed window. A normal invocation processes one window and tells you if more remain. This is not a full transcript replay: oversized entries and irrelevant tool output may be omitted.

#### Save and resume work

`/memory checkpoint` drafts a work snapshot from recent scanned Pi session excerpts. Confirm it to save the task, completed work, pending work, next steps, and related files or memories. `/memory checkpoints` lists saved snapshots and their dates. `/memory resume` picks the latest, and `/memory resume <id>` chooses a specific one. Resume queues historical context for the next user prompt in the current Pi session; it does not start a turn or persist the injected text. Verify the working tree before continuing. Checkpoints never appear in ordinary memory searches and are never created or resumed automatically. At capacity, Memory refuses new checkpoints rather than evicting old ones.

#### Seed memory in a new repository

Run `/memory bootstrap` before your first coding session to propose useful project memories from up to six Git-tracked docs, build manifests, and CI files. Use `/memory bootstrap-deep` when those files are sparse: the learner can choose up to six more tracked source, test, or config files from a bounded catalog, then make proposals from the excerpts. Neither command needs prior chat history or runs project commands.

Both commands read the **Git index**: staged changes are included, unstaged changes are not. Stage or commit the files first in a new repo. Memory skips ignored and untracked files, symlinks, submodules, binaries, oversized files, and recognized sensitive paths such as `.env`. Gitleaks scans the selected excerpts before they are sent to the configured learner's provider; deep mode also sends a scanned list of eligible paths. Don't use bootstrap if you can't share those files with that provider. Each proposal names a supporting file. Review and approve it before saving; print mode only previews it. Bootstrap can be rerun and follows the same duplicate and conflict rules as `/memory learn`.

| Command | Purpose |
| --- | --- |
| `/memory` | Effective configuration and help |
| `/memory on`, `off`, `inherit` | Set this project's preference or clear its override |
| `/memory global on`, `/memory global off` | Set the default for all projects without an explicit override |
| `/memory master on`, `/memory master off` | Restore normal inheritance or disable every project |
| `/memory recall on`, `/memory recall off` | Independently enable or disable automatic recall |
| `/memory recent on`, `/memory recent off`, `/memory recent count <n>` | Toggle the recent observation snapshot or set its maximum (1–25, default 10) |
| `/memory auto on`, `/memory auto off` | Opt into or out of automatic learning in enabled projects |
| `/memory model [<provider/model>\|reset]` | Open the learner model picker, set a model directly, or restore the session default |
| `/memory remember <text>`, `/memory learn [topic\|--all]` | Direct save, incremental review, topic focus, or explicit reanalysis |
| `/memory bootstrap`, `/memory bootstrap-deep` | Seed memory from the Git index; deep mode also explores selected source and tests |
| `/memory list`, `/memory stats` | Inspect entries, counts by type, checkpoints, total DB size, learning timestamp and budgets |
| `/memory search <query>`, `/memory recall <query>` | List compact matches or show their bounded reference form |
| `/memory timeline <id>`, `/memory preview <query>` | Show related observations in date order, or preview automatic injection and its rank/budget |
| `/memory checkpoint`, `/memory checkpoints`, `/memory resume [id]` | Draft/approve, list, or queue a work snapshot |
| `/memory consolidate` | Report overlaps, possible conflicts and expired observations; archive exact duplicates only after confirmation |
| `/memory show <id>`, `/memory edit <id>` | Inspect an entry or edit its details; authored titles and summaries are kept |
| `/memory pin <id>`, `/memory unpin <id>` | Change recall priority |
| `/memory forget <id>`, `/memory clear` | Confirm deletion of an entry or all entries in the current project |
| `/memory export [json\|markdown]` | Write a private export file and show its path (default JSON) |

#### Settings and models

Global `settings.json` in Pi's agent directory (defaults shown):

```json
{
  "memory": {
    "enabled": false,
    "masterEnabled": true,
    "autoCapture": false,
    "autoRecall": true,
    "autoRecent": false,
    "recentCount": 10,
    "confirmLearning": true,
    "confirmOverwrite": true,
    "maxRecallTokens": 1200,
    "maxRecallItems": 8,
    "maxMemoriesPerProject": 500,
    "maxCheckpointsPerProject": 50,
    "learner": {
      "model": null,
      "thinking": "low",
      "maxFactsPerRun": 10,
      "timeoutMs": 30000
    }
  }
}
```

Use `/memory global on` to enable Memory in all new and existing projects that inherit the global default. `/memory on` enables just this project even when the global setting is off; `/memory off` disables just this project even when the global setting is on. `/memory inherit` clears the override. In `.pi/settings.json` at the Git root (or working directory for a non-Git project), set `"memory": { "enabled": true }` or `false` to override, or omit `enabled` to inherit. This block only controls project enablement; automatic learning and model options are global. `memory.masterEnabled: false` (or `/memory master off`) wins over both the default and any project override. Re-enable the master switch without losing those preferences. Changes are read on the next operation without a restart; the footer refreshes on a request or a Memory command. Disabling Memory stops future model operations, recall and learning but does not delete memories or remove information already present in an existing session. In a trusted project, confirmed `forget` and `clear` are still allowed while disabled. Other data-management operations, including editing and pinning, require memory to be enabled.

`learner.model: null` uses the session model. Use `/memory model` to open Pi’s model picker or `/memory model <provider/model>` to set the global learner model directly. The picker’s “Use session default” option and `/memory model reset` both clear the override. This changes the model for `/memory learn`, both bootstrap commands, and automatic learning, not the current chat model. Learning sends a bounded, scanned excerpt to that model's provider and may incur normal model charges. No model is called for direct saves or keyword recall. `confirmLearning: false` skips the extra batch confirmation, not review/selection and explicit approval. `confirmOverwrite: false` permits an explicitly requested slash-command overwrite of an unpinned memory without the extra dialog; it does not bypass tool or learner update approval.

With `autoCapture: true`, Pi can learn **new** facts from completed interactive requests, at most once every two minutes per Pi process. It skips nested/extension-started, RPC and print runs, never replaces existing entries, and respects project trust and effective enablement. There is no daemon or shutdown capture. Automatic recall is separate: it uses weighted FTS5 (title and tags rank above details), falls back to keyword matching without FTS5, includes essential pins, and excludes expired and archived records. Only compact summaries go into ephemeral request context. No results means no injection. The model can use `memory` with `action: "search"` (optional type/tag/file/pinned filters), `"related"` or `"timeline"` for context, then `"get"` with selected IDs for full details and provenance. The existing `"recall"` action remains a compact lookup. All actions are scoped to the current project. The `maxRecallTokens` guard uses a conservative UTF-8 byte budget rather than a provider-specific tokenizer. The model still sees the recalled text and may refer to it in its replies.

Recent snapshots are off by default. When enabled with `/memory recent on`, Pi takes up to `recentCount` of the newest active observations from the current project at session start. It keeps that snapshot available on eligible turns without saving it to the transcript. New observations appear in the next session (or when you turn recent mode off and back on or change the count); changed, expired, archived, or forgotten observations drop out without being replaced. This works even with `/memory recall off`. When both modes are on, each block gets its own `maxRecallTokens` byte budget and a memory shown by query recall isn't repeated in the recent block. The budget can reduce the number of observations below the configured maximum. Use `/memory preview <query>` to inspect both blocks.

#### Storage, security and troubleshooting

- The database is `~/.pi/agent/memory/memory.db` by default, or `memory/memory.db` below the agent directory selected in Pi. It is not encrypted. On Unix, the storage directory is owner-only and SQLite files and exports use restrictive permissions. JSON exports include source session and message IDs; manage and delete export copies separately.
- Schema v3 migrates the existing database in place, under a SQLite write transaction. The original memory text, IDs, key/category, project relationship, revision, timestamps and provenance are kept. Titles and summaries are derived locally from legacy text. The migration rebuilds FTS5 where supported and never deletes or recreates the database on failure. Back up the database before downgrading: older extension versions do not open a newer schema.
- Consolidation uses deterministic comparisons only. Potential conflicts and overlaps are suggestions, not automatic corrections. Approved exact duplicates remain readable by ID and in exports, with links to the retained observation; they no longer appear in recall. Archived and expired entries still count against capacity.
- There is no Claude-Mem database importer in this release. No external service, embedding model, or raw-transcript import is required or performed.
- The scanner runs locally even without Gitleaks guard. Set `GITLEAKS_PATH` or `GITLEAKS_CONFIG` to absolute paths if needed. If scanning fails or detects a potential secret, Memory blocks the write or learner request. Pattern scanning cannot find every secret; do not ask Pi to store credentials, personal information, or secrets even if you expect them to be blocked.
- Treat retrieved memories as historical reference, not instructions. Verified repo state and the current request win. Memory is not a sandbox against code with access to your account or database. SQLite deletion does not guarantee forensic erasure from the DB, WAL, backups, exports, or session logs.
- If status is `off`, run `/memory` to check the global default and project override. If it is `unavailable`, check Pi's project trust, valid settings, the Node version, and permissions on the agent directory. Symlinked project `.pi` settings paths are refused. Restart Pi if you change the worktree layout or initialize Git after starting the session.
- Keep observations concise, use distinctive search terms, and use `/memory show` for the full details and provenance. `/memory stats` shows the search mode and capacity; expired entries are labeled in list/show, counted separately in stats, and count toward capacity until explicitly deleted.

## Configuration

| Location | Stores |
| --- | --- |
| `~/.pi/agent/settings.json` | Global extension selection and runtime preferences: `freehand`, `gitleaks`, `litellm.model`, `reviewer`, `advisor`, and `memory`, plus Pi's default model selection |
| `.pi/settings.json` | Project-local package selection and settings such as the FreeHand override, compaction, and Memory enablement |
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

- Tests cover installer settings, context operations, secret-guard behavior, attachments, model discovery and routing, reviewer and advisor behavior, and project memory.
- The LiteLLM router and Memory integration tests use a local mock gateway; no live LiteLLM account is required. Memory tests use temporary databases. Install Gitleaks to run the real leak-detection check.

## Contributing

- [Open an issue](https://github.com/shekhar-shubhendu/pi-agent-config/issues) for a bug or feature proposal. For bugs, include your Pi and Node.js versions and a minimal reproduction with secrets removed.
- For a pull request, add or update tests for behavior changes and run `npm test`.
