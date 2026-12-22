# pi-agent-config

Seven extensions for the [Pi coding agent](https://pi.dev/). Install just the ones you need to manage context, scan for secrets, use a model gateway, review code, attach images, or pick up work in a later session.

## Quick start

- Install [Pi](https://pi.dev/) 1.10.0 or later and Node.js 24+. Make sure `pi` is on your `PATH`.
- To start with just the code reviewer, run:

  ```sh
  npx github:shekhar-shubhendu/pi-agent-config reviewer
  ```

- Start Pi or run `/reload`, then try `/review staged`.
- To install all seven extensions, put [Gitleaks](https://github.com/gitleaks/gitleaks) on your `PATH` first. The guard is on by default and blocks content if it cannot scan it.

  ```sh
  pi install git:github.com/shekhar-shubhendu/pi-agent-config
  ```

  Start Pi or run `/reload` after installing.

## Extensions

| Extension | What it does | Try in Pi |
| --- | --- | --- |
| [FreeHand-like](docs/extensions.md#freehand-like) | Uses a shorter prompt and lets you manage your context by hand. On by default; hides `read`, `edit`, and `write`. | `/freehand status` |
| [Gitleaks guard](docs/extensions.md#gitleaks-guard) | Scans content locally for secrets before sending it to the model. | `/gitleaks status` |
| [LiteLLM](docs/extensions.md#litellm) | Lists models from your LiteLLM gateway and can pick a model for each request. | `/litellm status` |
| [Reviewer](docs/extensions.md#reviewer) | Reviews your changes in the background using a separate Pi process. | `/review` |
| [Advisor](docs/extensions.md#advisor) | Uses a second model to flag risks as you work. Off by default. | `/advisor` |
| [Image attachments](docs/extensions.md#image-attachments) | Lets you paste or drop images into the chat editor. | `/paste-image` |
| [Memory](docs/memory.md) | Gives the model automatic project memory and cross-session recall after opt-in. | `/memory` |

## Data and permissions

- Read [where data goes](docs/data-and-privacy.md) before sharing project material. Reviews, Advisor, and Memory learning can send project content to a model provider.
- Reviewer is not a sandbox. Its tools run with your workspace permissions.
- Memory stores data locally in an unencrypted database. Recalled notes can go to the chat model.

## Docs

- [Installation, settings, and upgrades](docs/installation.md): choose extensions, install for one project, or change an existing install.
- [Extension reference](docs/extensions.md): commands and options for each extension.
- [Memory guide](docs/memory.md): enable automatic capture, recall, and working-tree bootstrap.

## Contributing

- [Open an issue](https://github.com/shekhar-shubhendu/pi-agent-config/issues) to report a bug or suggest a feature. For bugs, include your Pi and Node.js versions and steps to reproduce it without exposing secrets.
- Read the [contributing guide](docs/contributing.md) for the project layout and how to run tests.
