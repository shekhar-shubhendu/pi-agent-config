/**
 * Model list for the shared picker. Kept free of runtime host imports so it can
 * be unit tested; the TUI lives in `model-picker.ts`.
 */
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export interface ModelCandidate {
  provider: string;
  id: string;
}

export type ResolveModelResult =
  | { ok: true; spec: string; provider: string; id: string; authConfigured: boolean }
  | { ok: false; error: string };

export interface SelectableModelItem {
  spec: string | undefined;
  id: string;
  provider?: string;
  name?: string;
  authConfigured: boolean;
  searchText: string;
}

export type ModelPick = { cancelled: true } | { cancelled: false; spec: string | undefined; authConfigured: boolean };

export function buildSelectableModelItems(
  registry: ModelRegistry,
  currentSpec: string | undefined,
): SelectableModelItem[] {
  const available = registry.getAvailable();
  const availableSet = new Set(available.map((m) => `${m.provider}/${m.id}`));
  const pool = available.length > 0 ? available : registry.getAll();

  const modelItems: SelectableModelItem[] = pool.map((m) => {
    const spec = `${m.provider}/${m.id}`;
    const distinctName = m.name && m.name !== m.id ? m.name : undefined;
    return {
      spec,
      id: m.id,
      provider: m.provider,
      name: distinctName,
      authConfigured: availableSet.has(spec),
      searchText: `${m.id} ${m.provider} ${spec} ${distinctName ?? ""}`.trim(),
    };
  });

  modelItems.sort((a, b) => {
    if (a.spec === currentSpec && b.spec !== currentSpec) return -1;
    if (a.spec !== currentSpec && b.spec === currentSpec) return 1;
    const provCmp = (a.provider ?? "").localeCompare(b.provider ?? "");
    if (provCmp !== 0) return provCmp;
    return a.id.localeCompare(b.id);
  });

  const sessionDefaultItem: SelectableModelItem = {
    spec: undefined,
    id: "(Use session default)",
    authConfigured: true,
    searchText: "default session inherit reset clear",
  };

  return [sessionDefaultItem, ...modelItems];
}

function findMatchingModels(spec: string, candidates: readonly ModelCandidate[]): ModelCandidate[] {
  const exactFull = candidates.filter((m) => `${m.provider}/${m.id}` === spec);
  if (exactFull.length > 0) return exactFull;
  const lower = spec.toLowerCase();
  const ciFull = candidates.filter((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
  if (ciFull.length > 0) return ciFull;
  const exactId = candidates.filter((m) => m.id === spec);
  if (exactId.length > 0) return exactId;
  const ciId = candidates.filter((m) => m.id.toLowerCase() === lower);
  if (ciId.length > 0) return ciId;
  return [];
}

/** Resolve a `provider/model` or bare model id against the model registry. */
export function resolveReviewerModelSpec(
  rawSpec: string,
  availableModels: readonly ModelCandidate[],
  allModels: readonly ModelCandidate[] = availableModels,
): ResolveModelResult {
  const spec = rawSpec.trim();
  if (!spec) {
    return { ok: false, error: "Model specification cannot be empty." };
  }
  const availableMatches = findMatchingModels(spec, availableModels);
  if (availableMatches.length === 1) {
    const m = availableMatches[0];
    return { ok: true, spec: `${m.provider}/${m.id}`, provider: m.provider, id: m.id, authConfigured: true };
  }
  if (availableMatches.length > 1) {
    const list = availableMatches.map((m) => `${m.provider}/${m.id}`).join(", ");
    return { ok: false, error: `Ambiguous model "${spec}". Specify provider/model: ${list}` };
  }
  const allMatches = findMatchingModels(spec, allModels);
  if (allMatches.length === 1) {
    const m = allMatches[0];
    return { ok: true, spec: `${m.provider}/${m.id}`, provider: m.provider, id: m.id, authConfigured: false };
  }
  if (allMatches.length > 1) {
    const list = allMatches.map((m) => `${m.provider}/${m.id}`).join(", ");
    return { ok: false, error: `Ambiguous model "${spec}". Specify provider/model: ${list}` };
  }
  const lower = spec.toLowerCase();
  const pool = availableModels.length > 0 ? availableModels : allModels;
  const suggestions = pool
    .map((m) => `${m.provider}/${m.id}`)
    .filter((full) => full.toLowerCase().includes(lower))
    .slice(0, 5);
  const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
  return { ok: false, error: `Model "${spec}" not found in model registry.${hint}` };
}

/**
 * Non-TUI selection: build the labels for the already-filtered list and hand
 * them to `ui.select()`. The filtering itself is done by the caller so the TUI
 * and non-TUI paths share one fuzzy matcher.
 */
export async function selectModelFromList(
  items: readonly SelectableModelItem[],
  filtered: readonly SelectableModelItem[],
  currentSpec: string | undefined,
  select: (labels: string[]) => Promise<string | undefined>,
): Promise<ModelPick> {
  const list = filtered.length > 0 ? filtered : items;
  const optionMap = new Map<string, SelectableModelItem>();
  const labels: string[] = [];
  for (const item of list) {
    const base = item.spec ?? item.id;
    const label = item.spec === currentSpec ? `${base} (current)` : base;
    optionMap.set(label, item);
    labels.push(label);
  }
  const chosen = await select(labels);
  if (!chosen) return { cancelled: true };
  const item = optionMap.get(chosen);
  if (!item) return { cancelled: true };
  return { cancelled: false, spec: item.spec, authConfigured: item.authConfigured };
}
