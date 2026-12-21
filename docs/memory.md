# Memory

- [Example workflow](#example-workflow)
- [Save and learn](#save-and-learn)
- [Save and resume work](#save-and-resume-work)
- [Seed memory in a new repository](#seed-memory-in-a-new-repository)
- [Command reference](#command-reference)
- [Settings and models](#settings-and-models)
- [Automatic learning and recall](#automatic-learning-and-recall)
- [Optional local semantic recall](#optional-local-semantic-recall-macos)
- [Storage, security and troubleshooting](#storage-security-and-troubleshooting)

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

## Example workflow

```text
/memory on

Remember that this project uses Java 25 and Gradle.
[Approve the proposed memory in Pi.]

[Continue normal development.]

/memory learn
[Review the candidates, select the useful ones, and approve.]

/memory list

[Start a new Pi session in the same project.]

What build conventions does this project use?
```

## Save and learn

- Use `/memory remember <text>` for a direct save. A natural-language request proposes a change instead. Send it as a fresh prompt while Pi is idle.
- A tool cannot approve its own write. Review the exact change before approving. Approval covers one operation only.
- Identical facts are skipped. Key conflicts and close matches become proposed updates. Memory never evicts older rows to make room.

`/memory learn` reviews one window of the active branch after the last approved batch. It scans selected user and assistant excerpts and short shell diagnostics before sending them to the learner.

Raw tool logs, Advisor and Reviewer activity, recalled text and FreeHand-hidden content are excluded. Oversized or irrelevant messages may be omitted.

- `/memory learn Kafka retries` focuses on a topic without advancing the normal cursor.
- `/memory learn --all` rechecks up to eight windows from the branch start. Continue with `/memory learn`.
- Proposals are validated and scanned. Cancelled or incomplete reviews do not advance the cursor. Retries skip writes already approved.
- Print mode only previews proposals. RPC supports approval through Pi's extension UI protocol.

## Save and resume work

1. Run `/memory checkpoint`. Review the learner's draft from scanned session excerpts: task, progress, next steps and related files or memories.
2. Approve the snapshot. Use `/memory checkpoints` to find its ID.
3. Run `/memory resume` for the latest snapshot or `/memory resume <id>` for a specific one. Verify the working tree before continuing.

Resume queues context for the next prompt. It does not start a turn or persist the injected text. Checkpoints never appear in ordinary searches and are never created or resumed automatically.

At capacity, use `/memory delete-checkpoint <id>` to free a slot. `/memory clear` removes observations only.

## Seed memory in a new repository

- `/memory bootstrap` proposes observations from up to six tracked docs, build manifests or CI files.
- `/memory bootstrap-deep` also lets the learner choose up to six more source, test or config files from a bounded catalog.
- Both read the **Git index**. Stage changes first. They need no chat history and run no project commands.
- Ignored and untracked files, symlinks, submodules, binaries, oversized files and recognized sensitive paths such as `.env` are skipped.

Gitleaks scans excerpts before sharing them with the learner. Deep mode also shares a scanned list of eligible paths. Only run bootstrap if that provider may receive the data.

Each proposal cites a supporting file. Reruns follow the same review, duplicate and conflict rules as `/memory learn`. Print mode only previews proposals.

## Command reference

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

## Settings and models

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

## Settings precedence

1. `/memory master off` disables every project without deleting preferences.
2. `/memory on` or `/memory off` overrides the global default in the current project. Use `/memory inherit` to reset it.
3. `/memory global on` enables projects without an override.

Only `memory.enabled` belongs in project settings. Use `.pi/settings.json` at the Git root or, outside Git, the working directory. Learner and automation settings are global.

Changes apply on the next operation. The footer refreshes with a request or Memory command.

Disabling Memory stops recall and learning. It does not erase existing data or session context. Trusted projects still allow confirmed `forget`, `clear` and `delete-checkpoint` commands.

## Learner and approval

- `/memory model` opens the picker. Choose a provider/model or use `/memory model reset` to inherit the session model (`null`).
- The learner handles learning, bootstrap and checkpoint drafts. It does not change the chat model. Provider charges may apply.
- Direct saves and keyword recall require no learner call.
- `confirmLearning: false` skips the extra batch dialog, not candidate review and approval.
- `confirmOverwrite: false` skips the extra dialog for explicit slash-command updates to unpinned observations. Tool and learner updates still need approval.

## Automatic learning and recall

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

## Optional local semantic recall (macOS)

1. With [Bun](https://bun.sh/) available, run `node bin/setup-memory-granite.mjs` from this checkout. If Pi uses a custom `--agent-dir`, pass that directory as the script's argument. Setup downloads pinned Granite model weights and the local runtime; Memory does not install or download anything on its own.
2. Add `"semanticRecall": true` under `memory` in the **global** Pi `settings.json`, then restart Pi. Memory and `autoRecall` must also be enabled in the trusted project. Project settings cannot enable semantic recall.
3. Try `/memory preview <query>` to see which matches came from Granite. Indexing starts in the background. Until the helper and vectors are ready, preview and automatic recall use keyword results. Direct `/memory search`, `/memory recall`, and the memory tool's lookups are unchanged.

Granite runs locally and can surface unrelated observations; exact keyword matches keep their existing priority. Turn `semanticRecall` off to stop new semantic lookups. The setting does not delete cached vectors or the installed model. Setup prints the active `granite-*` runtime directory. If you rerun setup, you can remove older `granite-*` directories under the agent’s `memory` directory after closing all Pi sessions; keep the active directory.

## Storage, security and troubleshooting

- **Location:** `~/.pi/agent/memory/memory.db` or `memory/memory.db` under the selected agent directory. The database is not encrypted.
- **Access:** Unix storage directories are owner-only. SQLite files and exports use restrictive permissions. JSON exports include session and message IDs. Manage copies separately.
- **Deletion:** SQLite deletion does not guarantee erasure from the database, WAL, backups, logs or exports. Memory cannot protect against code running as your user.
- **Scanning:** Gitleaks runs locally even without the guard extension. Set absolute `GITLEAKS_PATH` or `GITLEAKS_CONFIG` paths if needed. Scan failure or a match blocks writes and learner requests.
- **Sensitive data:** Never store credentials or personal information. Pattern scanning can miss secrets.
- **Schema v3:** Migration runs in a transaction. It preserves IDs, text, keys, categories, project links, revisions, timestamps and provenance. It derives titles and summaries locally and rebuilds FTS5 when available.
- **Migration failure:** The database is not deleted or recreated. See [Upgrading](installation.md#upgrading) before switching versions.
- **Consolidation:** Conflicts are suggestions. Confirmed exact duplicates remain readable by ID and in exports, linked to the retained observation but excluded from recall.
- **Capacity:** Archived and expired observations still count. Check `/memory stats` for limits and `/memory show <id>` for details. Keep observations concise and searchable.
- **Status `off`:** Check `/memory` for effective settings.
- **Status `unavailable`:** Check project trust, settings, Node version and directory permissions. Symlinked project settings paths are refused. Restart Pi after changing worktrees or initializing Git.

No external embedding service, raw transcript import or Claude-Mem database importer is used.
