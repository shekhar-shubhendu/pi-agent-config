import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runGitleaks } from "../secret-scanner.ts";
import type { MemoryConfig } from "./config.ts";
import { formatObservation, type Candidate, type Memory, type Source } from "./records.ts";
import type { MemoryStore, Plan } from "./store.ts";

export function combinedSignal(...inputs: (AbortSignal | undefined)[]): AbortSignal {
  return AbortSignal.any(inputs.filter((input): input is AbortSignal => input !== undefined));
}

export async function abortable<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([stopped, start()]); }
  finally { signal.removeEventListener("abort", abort); }
}

export async function scanMemoryText(text: string, signal: AbortSignal, cwd: string): Promise<void> {
  let findings;
  try { findings = await runGitleaks(text, signal, { cwd, requireReport: true }); }
  catch {
    signal.throwIfAborted();
    // Gitleaks errors and reports can contain the very input we are protecting.
    throw new Error("Memory could not verify the secret scan. Check Gitleaks and its configuration; the scan was stopped.");
  }
  signal.throwIfAborted();
  if (findings.length) throw new Error("Memory blocked text containing a potential secret.");
}

export const candidateTextForScan = (candidate: Candidate) => `${candidate.key}\n${formatObservation(candidate)}`;

export type Confirm = (title: string, message: string, signal: AbortSignal) => Promise<boolean>;

export async function confirmAction(confirm: Confirm | undefined, title: string, text: string, signal: AbortSignal, timeout = 60_000): Promise<boolean> {
  if (!confirm || signal.aborted) return false;
  const deadline = combinedSignal(signal, AbortSignal.timeout(timeout));
  try {
    const requested = await abortable(deadline, () => confirm(title, text, deadline));
    return requested === true && !deadline.aborted;
  } catch (error) {
    if (deadline.aborted) return false;
    throw error;
  }
}

export function describeProposal(candidate: Candidate, plan: Plan): string {
  const next = `Type: ${candidate.type ?? candidate.category} · Key: ${candidate.key} · Importance: ${candidate.importance}${candidate.expiresAt ? ` · Expires: ${candidate.expiresAt}` : ""}\n${formatObservation(candidate)}`;
  if (plan.kind === "new") return `New memory\n\n${next}`;
  const existing = plan.existing;
  return `${plan.kind === "duplicate" ? "Already remembered" : "Possible update"} #${existing.id}${existing.pinned ? " (pinned)" : ""}\n\n` +
    `Existing (${existing.category} · ${existing.key} · importance ${existing.importance}${existing.expiresAt ? ` · expires ${existing.expiresAt}` : ""}):\n${formatObservation(existing)}\n\nProposed:\n${next}`;
}

export interface Access {
  // Rechecks trust/config after every asynchronous approval or secret scan.
  enabled(): { store: MemoryStore; config: MemoryConfig };
  admin(): MemoryStore;
  confirm?: Confirm;
  appendUsage?: ExtensionAPI["appendUsage"];
  observationWritten?(): void;
  scan(text: string, signal: AbortSignal): Promise<void>;
  signal: AbortSignal;
}

type WriteOptions = { candidate: Candidate; source: Source; id?: number; authorize: "tool" | "command" };

export async function writeMemory(access: Access, options: WriteOptions): Promise<{ state: "saved" | "duplicate" | "skipped"; memory?: Memory }> {
  const { candidate, source, id, authorize } = options;
  const { store, config } = access.enabled();
  const plan = store.plan(candidate, id);
  if (plan.kind === "duplicate") return { state: "duplicate", memory: plan.existing };
  if (authorize === "tool" && !access.confirm) throw new Error("A model request cannot change memory without interactive approval. Use /memory → Add observation in an interactive session.");
  await access.scan(candidateTextForScan(candidate), access.signal);
  if (authorize === "tool" || (authorize === "command" && plan.kind === "update" && (id === undefined || config.confirmOverwrite || plan.existing.pinned))) {
    if (!await confirmAction(access.confirm, "Approve this memory write?", describeProposal(candidate, plan), access.signal)) {
      return { state: "skipped" };
    }
  }
  access.signal.throwIfAborted();
  const current = access.enabled();
  if (current.store !== store) throw new Error("Project changed since review; retry the operation.");
  // If confirmation became required while scanning, don't let an earlier
  // permissive setting authorize an overwrite without a new review.
  if (authorize === "command" && plan.kind === "update" && current.config.confirmOverwrite && !config.confirmOverwrite && id !== undefined && !plan.existing.pinned) {
    throw new Error("Overwrite settings changed; retry with confirmation.");
  }
  const result = store.save(candidate, source, current.config.maxMemoriesPerProject, plan, id);
  if (!result.duplicate) access.observationWritten?.();
  return { state: result.duplicate ? "duplicate" : "saved", memory: result.memory };
}

export async function forgetMemory(access: Access, id: number, modelRequest: boolean): Promise<boolean> {
  const getStore = () => modelRequest ? access.enabled().store : access.admin();
  if (!access.confirm) throw new Error("Forgetting a memory requires interactive approval.");
  const store = getStore();
  const memory = store.get(id);
  if (!memory) throw new Error("Memory not found.");
  if (!await confirmAction(access.confirm, `Forget memory #${id}?`, memory.content, access.signal)) return false;
  access.signal.throwIfAborted();
  if (getStore() !== store || !store.forget(id, memory.revision)) throw new Error("Memory changed since review; retry forget.");
  return true;
}
