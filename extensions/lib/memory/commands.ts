import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { consolidate } from "./consolidation.ts";
import { selectModel } from "../model-picker.ts";
import { setMemoryLearnerModel, type MemoryConfig } from "./config.ts";
import { forgetMemory, writeMemory, type Access } from "./operations.ts";
import { cleanText, validateCandidate, type Source } from "./records.ts";
import { fullObservation, indexLine } from "./retrieval.ts";
import type { IndexMemory } from "./store.ts";

const COMMANDS = ["on", "off", "private", "search"];
export const memoryCompletions = (prefix: string) => COMMANDS.filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
const LEARNER_NOTICE = "Memory sends bounded, secret-scanned excerpts of current project files and normal turns to the selected learner. Use /memory private for a turn or /memory off to pause.";

export function memoryNotice(ctx: ExtensionCommandContext, text: string, type: "info" | "warning" | "error" = "info") {
  if (ctx.hasUI) ctx.ui.notify(text, type);
  else process.stderr.write(`${text}\n`);
}

interface CommandState {
  ctx: ExtensionCommandContext;
  access: Access;
  settingsPath: string;
  config(): MemoryConfig;
  setEnabled(enabled: boolean): void;
  setPrivate(): void;
  refresh(): void;
  preview(): string | undefined;
}

export async function memoryCommand(args: string, state: CommandState) {
  const { ctx, access } = state;
  const command = args.trim();
  const tell = (text: string) => memoryNotice(ctx, text);
  const select = (title: string, options: string[]) => ctx.ui.select(title, options, { signal: access.signal });
  const enable = () => { tell(LEARNER_NOTICE); state.setEnabled(true); tell("Project memory is on."); };
  const pause = () => { state.setEnabled(false); tell("Project memory is paused. Existing observations and pending work are kept."); };
  if (command === "on") return enable();
  if (command === "off") return pause();
  if (command === "private") { state.setPrivate(); return tell("The next user turn will not access or contribute to project memory."); }
  const source: Source = { type: "manual", session: ctx.sessionManager.getSessionId() };
  async function inspect(rows: IndexMemory[]) {
    if (!rows.length) return tell("No matching project memories.");
    const labels = rows.map(indexLine);
    if (!ctx.hasUI) return tell(labels.join("\n"));
    const picked = await select("Select a project memory", labels);
    if (picked === undefined) return;
    const id = rows[labels.indexOf(picked)]?.id;
    if (id === undefined) return;
    const store = access.admin();
    const row = store.get(id);
    if (!row) return tell("Memory no longer exists.");
    tell(fullObservation(row, store.mergedFrom(id)));
    const pin = row.pinned ? "Unpin" : "Pin";
    const action = await select(`Memory #${id}: ${row.title}`, ["Timeline", pin, ...(store.automationEnabled() ? ["Correct"] : []), "Forget"]);
    if (action === "Timeline") {
      const page = access.admin().timeline(id);
      if (page) tell([...page.before, page.anchor, ...page.after].map(indexLine).join("\n"));
    } else if (action === pin) {
      if (access.admin().pin(id, !row.pinned)) tell(`${pin === "Pin" ? "Pinned" : "Unpinned"} #${id}.`);
    } else if (action === "Forget") {
      if (await forgetMemory(access, id, false)) tell(`Forgot #${id}.`);
    } else if (action === "Correct") {
      const text = await ctx.ui.editor(`Correct memory #${id}`, row.content);
      if (text === undefined) return;
      if (access.admin().get(id)?.revision !== row.revision) throw new Error("Memory changed while editing; retry the edit.");
      const result = await writeMemory(access, { candidate: validateCandidate({ content: text }, row), source, id, authorize: "command" });
      tell(result.state === "saved" ? `Updated #${id}.` : "No changes made.");
    }
  }
  const search = (query: string) => inspect(access.admin().search(cleanText(query, 2_000), 25));
  if (/^search\s+/u.test(command)) return search(command.slice(6));
  if (command) return tell("Use /memory for the menu, or /memory on, off, private, or search <query>.");

  const store = access.admin();
  const status = store.automationStatus();
  const config = state.config();
  const count = store.count();
  const failures = (n: number) => !n ? "" : n >= 4 ? " · paused after repeated failures; refresh to retry" : ` · retrying (${n} failed)`;
  tell(`Project memory: ${status.enabled ? "on" : "off"} · ${count}/${config.maxMemoriesPerProject ?? "unlimited"} observations${config.maxMemoriesPerProject !== null && count >= config.maxMemoriesPerProject ? " · observation limit reached" : ""}\n` +
    `Working-tree bootstrap: ${status.bootstrappedAt ?? "not yet run"}${failures(status.bootstrapFailures)}\n` +
    `Capture: ${status.pending} pending · last processed ${status.capturedAt ?? "never"}${failures(status.turnFailures)}\n` +
    `Learner: ${config.learner.model ?? "session model"}` + (status.admissionWarning ? `\n${status.admissionWarning}` : ""));
  if (!ctx.hasUI) return;
  const toggle = status.enabled ? "Pause" : "Enable automatic memory";
  switch (await select("Project memory", [toggle, "Search", "Browse", "Preview startup context", "Choose learner",
    ...(status.enabled ? ["Add observation", "Consolidate duplicates", "Refresh working-tree memory and retry capture"] : [])])) {
    case "Pause": return pause();
    case "Enable automatic memory": return enable();
    case "Search": {
      const query = await ctx.ui.input("Search project memory");
      if (query?.trim()) return search(query);
      break;
    }
    case "Browse": return inspect(access.admin().list(30));
    case "Preview startup context": return tell(status.enabled ? state.preview() ?? "No startup context yet." : "Memory is paused.");
    case "Choose learner": {
      const result = await selectModel(ctx, { title: "Select Memory learner model", currentSpec: config.learner.model ?? undefined });
      if (result.cancelled) return;
      access.signal.throwIfAborted();
      access.admin();
      setMemoryLearnerModel(state.settingsPath, result.spec);
      tell(`Memory learner: ${result.spec ?? "session model"}.`);
      break;
    }
    case "Add observation": {
      const text = await ctx.ui.editor("Add a project observation", "");
      if (!text?.trim()) return;
      const result = await writeMemory(access, { candidate: validateCandidate({ content: text }), source, authorize: "command" });
      tell(result.state === "saved" ? `Saved #${result.memory?.id}.` : "No changes made.");
      break;
    }
    case "Consolidate duplicates": return consolidate(access, tell);
    case "Refresh working-tree memory and retry capture": state.refresh(); return tell("Memory refresh scheduled.");
  }
}
