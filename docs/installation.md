# Installation and configuration

- [Requirements](#requirements)
- [Install selected extensions](#install-selected-extensions)
- [Install the full package](#install-the-full-package)
- [Try a workflow](#try-a-workflow)
- [Configuration](#configuration)
- [Upgrading](#upgrading)

## Requirements

- [Pi](https://pi.dev/) 1.10.0 or later, with `pi` on `PATH`.
- Node.js 24+ for the installer and tests. Pi loads the TypeScript extensions without a build step.
- [Gitleaks](https://github.com/gitleaks/gitleaks) before installing the full package or using the guard. If the guard cannot scan content, it blocks it.
- A LiteLLM gateway only if you use the LiteLLM extension.

## Install selected extensions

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

- To remove an extension, use `--remove` with its ID and the same scope you used to install it. Then run `/reload`.
- Removing an extension does not erase its settings or any Memory data.

## Install the full package

```sh
pi install git:github.com/shekhar-shubhendu/pi-agent-config
```

- Add `-l` for a project-local install.
- From a local clone, run `pi install .` instead.
- To try an extension without installing it, run `pi -e extensions/reviewer.ts` from the clone. Repeat `-e` for each additional file or use absolute paths from another directory.
- To load extensions from `.pi/extensions/`, copy the selected `.ts` files along with their companion `.md` files and the `extensions/lib/` directory.

## Try a workflow

- Run install commands in a shell, then start Pi or run `/reload`.
- Installing Memory or Advisor makes its commands available but leaves it off.
- Check [where data goes](data-and-privacy.md) before sharing project material.

### Review changes without replacing Pi's tools

```sh
npx github:shekhar-shubhendu/pi-agent-config reviewer
```

- Check `/review status`, then run `/review staged`.
- Undo: `/review off` stops new reviews.

### Resume this project tomorrow

```sh
npx github:shekhar-shubhendu/pi-agent-config memory
```

- Install Gitleaks, trust the project and run `/memory on`.
- Work normally. Memory learns from current files and completed turns in the background.
- In a new session the model receives a short handoff and can look up prior decisions. `/memory` shows status and controls; `/memory off` pauses learning and recall.

### Choose a model through a gateway

```sh
npx github:shekhar-shubhendu/pi-agent-config litellm
```

- Export `LITELLM_API_KEY` before starting Pi. Run `/litellm setup http://localhost:4000` with your gateway URL.
- Check `/litellm models` and choose one with `/model`.
- Undo: select a non-gateway model and [remove the extension](#install-selected-extensions).

## Configuration

| Location | Stores |
| --- | --- |
| `~/.pi/agent/settings.json` | Global extension selection and runtime preferences: `freehand`, `gitleaks`, `litellm.model`, `reviewer`, `advisor`, and `memory`, plus Pi's default model selection |
| `.pi/settings.json` | Project-local package selection and settings such as the FreeHand override and compaction |
| `~/.pi/agent/memory/memory.db` | Per-project Memory consent and stored observations |
| `~/.pi/agent/litellm.json` | Gateway URL, API-key variable name, catalog path, and optional routing settings |
| `~/.pi/agent/litellm-models.json` | Cached gateway model catalog |

- The paths above assume Pi's default agent directory. `PI_CODING_AGENT_DIR` can override it.
- Extensions share a [settings helper](../extensions/lib/settings.ts) that validates known keys, locks and atomically writes changes, and lets active Pi sessions pick up supported changes without a reload.

## Upgrading

1. Close Pi sessions. Back up `settings.json`, project overrides and the entire `memory/` directory, including any SQLite sidecar files. Keep backups private.
2. For an unpinned Git install, run `pi update git:github.com/shekhar-shubhendu/pi-agent-config`. Use the source shown by `pi list` if it differs.
3. Restart Pi and check the status of the extensions you use. For Memory, open `/memory`.

To pin a fresh full install, replace `<commit>` with a Git commit you have reviewed:

```sh
pi install 'git:github.com/shekhar-shubhendu/pi-agent-config@<commit>'
```

- `pi update` does not change a pinned commit. Change the ref yourself when you want to upgrade.
- Before downgrading, check Memory’s database schema. Older versions refuse newer databases. Restore a matching backup if needed.
