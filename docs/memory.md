# Memory

Memory gives the Pi model project knowledge it can use across sessions. It starts off. Enable it once in a trusted project, then work normally. The model receives a compact handoff and relevant observations and can search for older decisions without being asked to use memory.

## Setup

Install the extension and the [Gitleaks](https://github.com/gitleaks/gitleaks) binary. The separate Gitleaks guard extension is optional. Memory requires Node's native SQLite support.

```sh
npx github:shekhar-shubhendu/pi-agent-config memory          # global installation
npx github:shekhar-shubhendu/pi-agent-config -l memory       # project-local installation
```

Start Pi at the worktree root, trust it, and run `/memory on`. Enablement and working-tree refresh require a trusted root session; a trusted subdirectory can use already-enabled memory but will not scan its parent. Enable it only when the learner provider may receive project data. Existing observations and pins are kept, but an older recall-only setting does not opt a project into automatic learning.

## What runs automatically

- **Working-tree bootstrap:** Memory reads bounded excerpts of current docs, manifests, CI, source, and tests. It includes unstaged edits and eligible new files, even before the first commit. Git is used for discovery and ignore rules, not source content or history. Non-Git directories use built-in exclusions. Ignored, sensitive, oversized, binary, symlinked, generated/vendor and nested-repository files are excluded. The learner is not called again for unchanged selected excerpts unless you request a refresh.
- **Capture:** After a normal completed turn, Memory screens bounded session excerpts and queues them locally. Nearby turns can be processed together. Background and private interactions do not contribute evidence. The learner runs while Pi is open, and unfinished work can resume the next time Pi starts. Transient errors retry; repeated failures and queue capacity are reported in `/memory`. Existing manual and pinned observations cannot be silently replaced by automatic learning.
- **Recall:** A new session gets the latest available handoff from prior work and a compact recent index. Each prompt can also get relevant observations, within the same request budget. The model can search → inspect a timeline → fetch selected observations using the `memory` tool without approval. Memory is historical reference, not instructions or proof that the checkout still behaves the same way.

Each canonical Git worktree shares memory across its subdirectories. Separate clones and worktrees are isolated. Outside Git, the canonical working directory identifies the project. Enabling one project never enables another.

## Controls

| Entry | Purpose |
| --- | --- |
| `/memory` | See status, bootstrap and capture health, and open the menu. Browse, inspect, correct, pin, forget, refresh, or choose the learner. |
| `/memory on` · `/memory off` | Enable or pause the current project. Pausing keeps observations and queued work. |
| `/memory private` | Exclude the next user turn from Memory capture, injection and tool access. It cannot remove references already present in prior messages. |
| `/memory search <query>` | Open compact matches with a route to evidence and timelines. |

Use **Preview startup context** to see a preview, or **Refresh working-tree memory and retry capture** after a large code change or a learner problem. Model-requested writes and destructive manual actions still require approval. Print mode can display status and search results without a menu.

## Settings and models

Set optional learner and recall preferences in `settings.json` under Pi's **agent directory**. There is no checkout-level setting that can grant permission to capture. Project on/off state is stored in the private SQLite database.

```json
{
  "memory": {
    "maxMemoriesPerProject": 1000,
    "recentCount": 10,
    "maxRecallTokens": 1200,
    "maxRecallItems": 8,
    "semanticRecall": false,
    "maxSemanticRecallItems": 2,
    "confirmOverwrite": true,
    "learner": {
      "model": null,
      "thinking": "low",
      "maxFactsPerRun": 10,
      "timeoutMs": 30000
    }
  }
}
```

- The default observation cap is **1,000 per project**. Set a larger positive integer, or `null` for unlimited observations. Expired and archived observations still count. Memory does not evict notes at capacity. The pending-capture queue and prompt budgets remain bounded regardless of this setting.
- `learner.model: null` uses the session model. Use **Choose learner** to set a separate `provider/model`. Learner calls can incur provider charges and use no tools. Changing the learner does not change the chat model.
- `confirmOverwrite: false` skips the dialog only for an explicit menu correction to an unpinned note. It does not authorize agent writes.

### Optional local semantic recall (macOS)

Keyword recall works without an embedding model. With [Bun](https://bun.sh/) available, run `node bin/setup-memory-granite.mjs` from this checkout, then set `semanticRecall` to `true`. Pass your agent directory to the script if Pi uses a custom `--agent-dir`. Exact keyword matches keep priority. If the helper is busy or unavailable, recall falls back to keywords. Vectors are cached locally; disabling semantic recall stops new lookups without deleting the cache.

## Storage, security and troubleshooting

Memory uses an unencrypted `memory/memory.db` beneath Pi's agent directory, with owner-only permissions on Unix. Observations, the handoff, and pending screened excerpts are local. It does not import historical transcripts or retain raw tool logs in its queue. Learner inputs and publication candidates pass through Gitleaks; this reduces exposure but cannot guarantee that no private data is recognized or shared. The main chat provider can also see whatever references Memory injects there.

If Memory shows a failed capture, check Gitleaks, provider credentials and the selected learner, then retry from the menu. If needed, set `GITLEAKS_PATH` or `GITLEAKS_CONFIG` to absolute paths. If Pi exits before a learner finishes, the stored pending turn can be retried on reopen. A private turn only limits Memory, not Pi's transcript or normal chat provider. Forgetting an observation is not secure deletion from SQLite files, previous prompts, or provider logs.
