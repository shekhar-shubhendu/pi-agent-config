# Extension reference

- [FreeHand-like](#freehand-like)
- [Gitleaks guard](#gitleaks-guard)
- [LiteLLM](#litellm)
- [Reviewer](#reviewer)
- [Advisor](#advisor)
- [Image attachments](#image-attachments)
- [Memory](memory.md)

FreeHand, Gitleaks, LiteLLM, Reviewer, Advisor, and Memory display their state in Pi's interactive footer. `Gitleaks on` means enabled, not verified. Footer indicators trigger no scans or API calls.

## FreeHand-like

- Enabled by default. Inspired by Microsoft's [FreeHand](https://github.com/microsoft/FreeHand) harness.
- Uses a [short system prompt](../extensions/freehand-like.md), keeps skills and MCP tools available, and hides `read`, `edit`, and `write` by default. File operations go through `bash`.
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

## Gitleaks guard

- Enabled by default. Scans prompts, assistant messages, tool calls and results, system prompt additions, compaction content, outgoing model context, and final provider payloads.
- Blocks or replaces flagged content and notifies you. If Gitleaks cannot run, the guard blocks the content rather than sending it unscanned.
- Put `gitleaks` on `PATH` or set `GITLEAKS_PATH` to the binary. Set `GITLEAKS_CONFIG` to use a custom ruleset.
- Use `/gitleaks on`, `/gitleaks off`, or `/gitleaks status` to manage the guard.

## LiteLLM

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

### Optional task routing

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

## Reviewer

- Enabled by default. Starts a separate Pi process and uses an installed code-review skill when available, otherwise the [bundled review prompt](../extensions/reviewer.md).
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

## Advisor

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

## Image attachments

- Paste or drop a local image path to insert a placeholder such as `[#image 1]`. Remote image URLs stay as text until submission; remove the URL before sending to avoid fetching it.
- Paste from the clipboard with `Ctrl+Shift+V`, `/paste-image [prompt]`, or the `[clipboard]` token.
- Delete a placeholder before submitting to omit that image. Submitted images render in the transcript.
- Image-capable models receive image attachments; text-only models receive base64 data URI text instead.
