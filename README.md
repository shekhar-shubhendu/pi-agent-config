# pi-agent-config

Seven independent extensions for the [Pi coding agent](https://pi.dev/). Install one or combine them to manage context, scan for secrets, route requests, review code and resume work across sessions.

[Getting started](#getting-started) · [Data flow](#where-data-goes) · [Extensions](#extensions) · [Configuration](#configuration) · [Project structure](#project-structure) · [Testing](#testing) · [Upgrading](#upgrading) · [Contributing](#contributing)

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

- Install [Pi](https://pi.dev/) 1.10.0 or later and make sure `pi` is on `PATH`.
- Use Node.js 24+ for the installer and tests. The extensions are TypeScript; Pi loads them without a build step.
- Install [Gitleaks](https://github.com/gitleaks/gitleaks) **before** enabling the guard or installing the full package. The guard is enabled by default and blocks content if it cannot scan it.
- You only need a LiteLLM gateway to use the LiteLLM extension.

### Start with one workflow

Run install commands in a shell, then start Pi or run `/reload`. Installing an extension makes commands available. It does **not** enable Memory or Advisor.

Check [where data goes](#where-data-goes) before sharing project material.

#### Review changes without replacing Pi's tools

```sh
npx github:shekhar-shubhendu/pi-agent-config reviewer
```

- Check `/review status`, then run `/review staged`.
- Undo: `/review off` stops new reviews.

#### Resume this project tomorrow

```sh
npx github:shekhar-shubhendu/pi-agent-config memory
```

- Install Gitleaks, trust the project and run `/memory on`.
- After working, run `/memory checkpoint`. Approve the draft and check `/memory checkpoints`.
- Next session, use `/memory resume`. Undo: `/memory off` stops recall. Use `/memory delete-checkpoint <id>` to remove a snapshot.

#### Choose a model through a gateway

```sh
npx github:shekhar-shubhendu/pi-agent-config litellm
```

- Export `LITELLM_API_KEY` before starting Pi. Run `/litellm setup http://localhost:4000` with your gateway URL.
- Check `/litellm models` and choose one with `/model`.
- Undo: select a non-gateway model and [remove the extension](#install-selected-extensions).

### Install selected extensions

```sh
npx github:shekhar-shubhendu/pi-agent-config reviewer image-attachments
```

- Use the installer IDs `freehand-like`, `gitleaks-guard`, `litellm`, `reviewer`, `advisor`, `image-attachments`, and `memory`.
- Start Pi or run `/reload` in an open session. Pi fetches the package and loads the selected extensions.
- Selections are global by default and additive. Adding to a full install keeps all extensions. Check the printed `Before` and `After` selections.
- Pass `-l` to write the selection to the current project's `.pi/settings.json` instead.

| To | Add these arguments after `npx github:shekhar-shubhendu/pi-agent-config` |
| --- | --- |
| List available extensions | `--list` |
| Replace your selection | `--only freehand-like` |
| Remove an extension from your selection | `--remove gitleaks-guard` |
| Select an extension for this project | `-l image-attachments` |

To uninstall a selection, run `npx github:shekhar-shubhendu/pi-agent-config --remove litellm` with the appropriate ID and scope, then `/reload`. This does not erase stored settings or Memory data.

### Install the full package

```sh
pi install git:github.com/shekhar-shubhendu/pi-agent-config
```

- Add `-l` for a project-local install.
- From a local clone, run `pi install .` instead.
- To try an extension without installing it, run `pi -e extensions/reviewer.ts` from the clone. Repeat `-e` for each additional file or use absolute paths from another directory.
- To load extensions from `.pi/extensions/`, copy the selected `.ts` files along with their companion `.md` files and the `extensions/lib/` directory.

## Where data goes

Review these destinations before enabling automation. Provider and web server retention depends on their policies. Pi sessions may retain submitted messages, attachments, tool results and replies.

| Trigger | Destination and content | Local retention |
| --- | --- | --- |
| Chat, including FreeHand | Selected model receives the active context, including recalled text and submitted attachments | Pi session; pruning is not secure deletion |
| Gitleaks guard or Memory scan | Local Gitleaks process receives text for pattern checks | No separate scan history maintained by these extensions |
| LiteLLM discovery and automatic routing | Gateway receives catalog requests; Decisions endpoint gets up to 4,096 characters of request text and choice descriptions; chosen model gets normal context | Catalog on disk; route selection in memory |
| Review launch | Reviewer model receives the target, instructions and files or tool output it inspects | Child runs without session persistence; findings return to parent |
| Advisor (opt-in) | Advisor model gets request, tool digest and assistant output on eligible turns | Notes and usage in parent session |
| Image URL in submitted input | Image host receives a request including path and query; resulting image goes to the chat model | Editor placeholders in memory; submitted images in chat |
| Memory saves, searches and recall | Local SQLite; recalled content can enter chat context | Observations and checkpoints persist until deleted; exports are separate |
| Semantic recall (opt-in) | Local Granite process receives saved titles and summaries, and preview or automatic recall queries. Model setup downloads artifacts separately. | Embeddings persist in the local Memory database. |
| Memory learning, checkpoint drafting or bootstrap | Learner model gets scanned session excerpts or Git index excerpts (deep mode also sends eligible paths) | Approved results in SQLite; automatic capture can save new facts when enabled |

## Extensions

FreeHand, Gitleaks, LiteLLM, Reviewer, Advisor, and Memory display their state in Pi's interactive footer. `Gitleaks on` means enabled, not verified. Footer indicators trigger no scans or API calls.

### FreeHand-like

- Enabled by default. Inspired by Microsoft's [FreeHand](https://github.com/microsoft/FreeHand) harness.
- Uses a [short system prompt](extensions/freehand-like.md), keeps skills and MCP tools available, and hides `read`, `edit`, and `write` by default. File operations go through `bash`.
- The `context` tool lists, edits and summarizes history. The meter reports context, input (including cache), cost and elapsed time. It suggests pruning at 70%.
- Meter notes stay in the model transcript for prompt caching. Pruning earlier messages changes the cached prefix.
- Set `freehand.hideTools` to change which tools are hidden. A project `freehand` setting takes precedence over the global setting.
- Disable automatic compaction for manual context management: set `"compaction": { "enabled": false }` in `.pi/settings.json`.
- `/tokens` works even with FreeHand mode off. It reports provider usage for the active branch’s latest completed request and totals for the whole session, without making a model call.
- Session totals include recorded messages, summaries, Advisor and Memory learner usage. Advisor and learner rows are subtotals. Delivered Reviewer results are separate; routing decision fees are excluded.
- Costs are estimates from configured prices, not invoices. Missing or zero prices show as unknown. Earlier sessions may lack learner records.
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
- The [Decisions endpoint](https://developers.openai.com/api/docs/guides/decisions) must share the gateway origin. It receives choice descriptions and up to 4,096 characters of request text.
- This text can include recalled memories or, for side calls using `auto`, an Advisor digest or learner excerpts. Only the selected model receives the full request context.
- Only catalog models on the shortlist are eligible. Image transcripts require image support; a tool continuation keeps its selected model or fails if that model can no longer handle the transcript.
- One eligible model is selected locally. If the decision call fails or times out after five seconds, the configured fallback is used only if eligible.
- The status shows the selected model and whether it was a fallback.

### Reviewer

- Enabled by default. Starts a separate Pi process and uses an installed code-review skill when available, otherwise the [bundled review prompt](extensions/reviewer.md).
- **Not a sandbox.** Reviewer is instructed not to write files, but Bash runs with your workspace permissions. Use a read-only mount or a sandbox if you need enforcement.
- `/review` runs in the background in interactive sessions and posts the outcome to the transcript without starting another turn.
- The model-callable `review` tool starts a new turn when findings arrive and can steer an active review.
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

- Paste or drop a local image path to insert a placeholder such as `[#image 1]`. Remote image URLs stay as text until submission; remove the URL before sending to avoid fetching it.
- Paste from the clipboard with `Ctrl+Shift+V`, `/paste-image [prompt]`, or the `[clipboard]` token.
- Delete a placeholder before submitting to omit that image. Submitted images render in the transcript.
- Image-capable models receive image attachments; text-only models receive base64 data URI text instead.

### Memory

**Off by default.** Memory stores project observations in local SQLite. Search by title and summary, then open a match for details, tags, related files and provenance.

- Each trusted Git worktree shares memory across its subdirectories. Clones and worktrees are isolated. Outside Git, the canonical working directory identifies the project.
- Enabling Memory does not enable automatic learning. Opt in separately with `/memory auto on`.

Install only Memory (the Gitleaks **binary** is required for writes and learning, but the guard extension is optional):

```sh
npx github:shekhar-shubhendu/pi-agent-config memory          # global selection
npx github:shekhar-shubhendu/pi-agent-config -l memory       # project-local selection
pi -e /absolute/path/to/pi-agent-config/extensions/memory.ts  # local development
```

Start Pi or run `/reload`. Memory requires native `node:sqlite` and a trusted project. In headless workflows, use `--approve` only for projects you trust.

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

#### Save and learn

- Use `/memory remember <text>` for a direct save. A natural-language request proposes a change instead. Send it as a fresh prompt while Pi is idle.
- A tool cannot approve its own write. Review the exact change before approving. Approval covers one operation only.
- Identical facts are skipped. Key conflicts and close matches become proposed updates. Memory never evicts older rows to make room.

`/memory learn` reviews one window of the active branch after the last approved batch. It scans selected user and assistant excerpts and short shell diagnostics before sending them to the learner.

Raw tool logs, Advisor and Reviewer activity, recalled text and FreeHand-hidden content are excluded. Oversized or irrelevant messages may be omitted.

- `/memory learn Kafka retries` focuses on a topic without advancing the normal cursor.
- `/memory learn --all` rechecks up to eight windows from the branch start. Continue with `/memory learn`.
- Proposals are validated and scanned. Cancelled or incomplete reviews do not advance the cursor. Retries skip writes already approved.
- Print mode only previews proposals. RPC supports approval through Pi's extension UI protocol.

#### Save and resume work

1. Run `/memory checkpoint`. Review the learner's draft from scanned session excerpts: task, progress, next steps and related files or memories.
2. Approve the snapshot. Use `/memory checkpoints` to find its ID.
3. Run `/memory resume` for the latest snapshot or `/memory resume <id>` for a specific one. Verify the working tree before continuing.

Resume queues context for the next prompt. It does not start a turn or persist the injected text. Checkpoints never appear in ordinary searches and are never created or resumed automatically.

At capacity, use `/memory delete-checkpoint <id>` to free a slot. `/memory clear` removes observations only.

#### Seed memory in a new repository

- `/memory bootstrap` proposes observations from up to six tracked docs, build manifests or CI files.
- `/memory bootstrap-deep` also lets the learner choose up to six more source, test or config files from a bounded catalog.
- Both read the **Git index**. Stage changes first. They need no chat history and run no project commands.
- Ignored and untracked files, symlinks, submodules, binaries, oversized files and recognized sensitive paths such as `.env` are skipped.

Gitleaks scans excerpts before sharing them with the learner. Deep mode also shares a scanned list of eligible paths. Only run bootstrap if that provider may receive the data.

Each proposal cites a supporting file. Reruns follow the same review, duplicate and conflict rules as `/memory learn`. Print mode only previews proposals.

#### Command reference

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
| `/memory timeline <id>`, `/memory preview [query]` | Show related observations in date order, or preview recall settings and recent memories. Add a query to see ranked matches and budget usage. |
| `/memory checkpoint`, `/memory checkpoints`, `/memory resume [id]` | Draft/approve, list, or queue a work snapshot |
| `/memory consolidate` | Report overlaps, possible conflicts and expired observations; archive exact duplicates only after confirmation |
| `/memory show <id>`, `/memory edit <id>` | Inspect an entry or edit its details; authored titles and summaries are kept |
| `/memory pin <id>`, `/memory unpin <id>` | Change recall priority |
| `/memory forget <id>`, `/memory clear` | Confirm deletion of one or all project observations; checkpoints are retained |
| `/memory delete-checkpoint <id>` | Review and confirm deletion of one project checkpoint |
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
    "semanticRecall": false,
    "autoRecent": false,
    "recentCount": 10,
    "confirmLearning": true,
    "confirmOverwrite": true,
    "maxRecallTokens": 1200,
    "maxRecallItems": 8,
    "maxSemanticRecallItems": 2,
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

#### Settings precedence

1. `/memory master off` disables every project without deleting preferences.
2. `/memory on` or `/memory off` overrides the global default in the current project. Use `/memory inherit` to reset it.
3. `/memory global on` enables projects without an override.

Only `memory.enabled` belongs in project settings. Use `.pi/settings.json` at the Git root or, outside Git, the working directory. Learner and automation settings are global.

Changes apply on the next operation. The footer refreshes with a request or Memory command.

Disabling Memory stops recall and learning. It does not erase existing data or session context. Trusted projects still allow confirmed `forget`, `clear` and `delete-checkpoint` commands.

#### Learner and approval

- `/memory model` opens the picker. Choose a provider/model or use `/memory model reset` to inherit the session model (`null`).
- The learner handles learning, bootstrap and checkpoint drafts. It does not change the chat model. Provider charges may apply.
- Direct saves and keyword recall require no learner call.
- `confirmLearning: false` skips the extra batch dialog, not candidate review and approval.
- `confirmOverwrite: false` skips the extra dialog for explicit slash-command updates to unpinned observations. Tool and learner updates still need approval.

#### Automatic learning and recall

| Feature | Behavior |
| --- | --- |
| `autoCapture` (off) | Saves new facts only, at most once every two minutes per process. Skips nested, extension, RPC and print runs. No background daemon or shutdown capture. |
| `autoRecall` (on) | Uses weighted FTS5 or keyword fallback. Prioritizes titles, tags and essential pins. Excludes archived and expired observations. |
| `semanticRecall` (off, global only) | Adds Granite similarity matches to automatic query recall and `/memory preview`. Keyword matches take priority, and recall falls back to keywords if the helper is unavailable or busy. |
| `maxSemanticRecallItems` (2, global only) | Maximum Granite-only results per query (1–25). The overall `maxRecallItems` and `maxRecallTokens` limits still apply. |
| `autoRecent` (off) | Takes a session snapshot of up to `recentCount` active observations. Works independently of query recall. |

Recall injects compact summaries only when matches exist. The model sees these references and may repeat them. They are not instructions or a substitute for checking the working tree.

- Use `/memory preview` to see recall settings and the recent snapshot (when enabled). Add a query, e.g. `/memory preview build tools`, to inspect both blocks. Each has a separate `maxRecallTokens` budget estimated from UTF-8 bytes. Duplicates appear only once.
- New observations join the recent snapshot next session. Toggle recent mode or change the count to refresh it. Changed, expired, archived or forgotten items drop out without replacement.
- The `memory` tool supports `search` with type, tag, file and pinned filters. Use `related` or `timeline` for context, `get` for details and provenance, and `recall` for compact lookups.

#### Optional local semantic recall (macOS)

1. With [Bun](https://bun.sh/) available, run `node bin/setup-memory-granite.mjs` from this checkout. If Pi uses a custom `--agent-dir`, pass that directory as the script's argument. Setup downloads pinned Granite model weights and the local runtime; Memory does not install or download anything on its own.
2. Add `"semanticRecall": true` under `memory` in the **global** Pi `settings.json`, then restart Pi. Memory and `autoRecall` must also be enabled in the trusted project. Project settings cannot enable semantic recall.
3. Try `/memory preview <query>` to see which matches came from Granite. Indexing starts in the background. Until the helper and vectors are ready, preview and automatic recall use keyword results. Direct `/memory search`, `/memory recall`, and the memory tool's lookups are unchanged.

Granite runs locally and can surface unrelated observations; exact keyword matches keep their existing priority. Turn `semanticRecall` off to stop new semantic lookups. The setting does not delete cached vectors or the installed model. Setup prints the active `granite-*` runtime directory. If you rerun setup, you can remove older `granite-*` directories under the agent’s `memory` directory after closing all Pi sessions; keep the active directory.

#### Storage, security and troubleshooting

- **Location:** `~/.pi/agent/memory/memory.db` or `memory/memory.db` under the selected agent directory. The database is not encrypted.
- **Access:** Unix storage directories are owner-only. SQLite files and exports use restrictive permissions. JSON exports include session and message IDs. Manage copies separately.
- **Deletion:** SQLite deletion does not guarantee erasure from the database, WAL, backups, logs or exports. Memory cannot protect against code running as your user.
- **Scanning:** Gitleaks runs locally even without the guard extension. Set absolute `GITLEAKS_PATH` or `GITLEAKS_CONFIG` paths if needed. Scan failure or a match blocks writes and learner requests.
- **Sensitive data:** Never store credentials or personal information. Pattern scanning can miss secrets.
- **Schema v3:** Migration runs in a transaction. It preserves IDs, text, keys, categories, project links, revisions, timestamps and provenance. It derives titles and summaries locally and rebuilds FTS5 when available.
- **Migration failure:** The database is not deleted or recreated. See [Upgrading](#upgrading) before switching versions.
- **Consolidation:** Conflicts are suggestions. Confirmed exact duplicates remain readable by ID and in exports, linked to the retained observation but excluded from recall.
- **Capacity:** Archived and expired observations still count. Check `/memory stats` for limits and `/memory show <id>` for details. Keep observations concise and searchable.
- **Status `off`:** Check `/memory` for effective settings.
- **Status `unavailable`:** Check project trust, settings, Node version and directory permissions. Symlinked project settings paths are refused. Restart Pi after changing worktrees or initializing Git.

No external embedding service, raw transcript import or Claude-Mem database importer is used.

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

Run from the repository root with Node.js 24+ and `pi` on `PATH`. [CI](.github/workflows/test.yml) tests Pi 1.10.0 and the latest release on Node 24, including offline discovery of the full package:

```sh
npm test
```

- Tests cover installer settings, context operations, secret-guard behavior, attachments, model discovery and routing, reviewer and advisor behavior, and project memory.
- The LiteLLM router and Memory integration tests use a local mock gateway; no live LiteLLM account is required. Memory tests use temporary databases. Install Gitleaks to run the real leak-detection check.

## Upgrading

1. Close Pi sessions. Back up `settings.json`, project overrides and the entire `memory/` directory, including any SQLite sidecar files. Keep backups private.
2. For an unpinned Git install, run `pi update git:github.com/shekhar-shubhendu/pi-agent-config`. Use the source shown by `pi list` if it differs.
3. Restart Pi and check the status of the extensions you use. For Memory, run `/memory stats`.

To pin a fresh full install, use a reviewed Git commit. This example pins the **pre-change** revision, not the unreleased changes:

```sh
pi install git:github.com/shekhar-shubhendu/pi-agent-config@77b76d23a0d6b2d3974c1ac1433e2911351f0c79
```

A pinned commit does not advance on `pi update`. Change the ref deliberately. Before downgrading, check schema compatibility. Older versions refuse newer databases; restore a matching backup if needed.

## Contributing

- [Open an issue](https://github.com/shekhar-shubhendu/pi-agent-config/issues) for a bug or feature proposal. For bugs, include your Pi and Node.js versions and a minimal reproduction with secrets removed.
- For a pull request, add or update tests for behavior changes and run `npm test`.

### Release checklist

- [ ] Verify both Pi versions pass CI. Investigate skipped checks.
- [ ] Test a fresh install, an upgrade and a restore from a disposable backup.
- [ ] Document changes to defaults, permissions, compatibility and migrations in the release notes.
- [ ] Match the package version, release notes and Git tag before publishing.
