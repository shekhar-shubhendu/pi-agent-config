import { confirmAction, type Access } from "./operations.ts";
import { duplicateSignature, keywords, normalizeContent, type Memory } from "./records.ts";
import type { ArchiveProposal } from "./store.ts";

// Suggestions are bounded and advisory. Text similarity cannot establish
// which decision is true or current; only equivalent records may be archived.
export function consolidationPlan(rows: Memory[], date = new Date().toISOString()) {
  const active = rows.filter(row => row.archivedInto === null);
  const groups = new Map<string, Memory>();
  const archive: ArchiveProposal[] = [];
  const hints: string[] = [];
  const outside = active.filter(row => row.expiresAt !== null && row.expiresAt <= date);
  for (const row of active) {
    const signature = duplicateSignature(row);
    const canonical = groups.get(signature);
    if (!canonical) groups.set(signature, row); // Store supplies pin/priority order.
    else if (!row.pinned && archive.length < 10) archive.push({ canonical, redundant: row });
    else if (row.pinned && hints.length < 10) hints.push(`Equivalent pinned observations #${canonical.id} and #${row.id}; kept both.`);
  }
  if (outside.length) hints.push(`Expired (review for outdated knowledge): ${outside.slice(0, 10).map(row => `#${row.id}`).join(", ")}.`);
  const negation = /\b(?:never|not|avoid|disable[ds]?)\b/i;
  const distinct = [...groups.values()].slice(0, 200).map(row => ({ row,
    words: new Set(keywords(`${row.key} ${row.title} ${row.summary}`)),
    facts: new Set(row.facts.map(normalizeContent)), tags: new Set(row.tags.map(normalizeContent)), files: new Set(row.relatedFiles),
  }));
  for (let i = 0; i < distinct.length && hints.length < 12; i++) {
    const a = distinct[i];
    for (let j = i + 1; j < distinct.length && hints.length < 12; j++) {
      const b = distinct[j];
      const shared = [...a.words].filter(word => b.words.has(word)).length;
      const subject = shared >= 2 && shared / (a.words.size + b.words.size - shared) >= 0.4;
      const overlap = [...a.facts].some(fact => b.facts.has(fact));
      const filesOrTags = [...a.tags].some(tag => b.tags.has(tag)) || [...a.files].some(file => b.files.has(file));
      const pair = `#${a.row.id} and #${b.row.id}`;
      if (subject && a.row.type === "decision" && b.row.type === "decision" && negation.test(a.row.content) !== negation.test(b.row.content)) {
        hints.push(`Potentially contradictory decisions: ${pair}. Verify their scope and current repo state.`);
      } else if (overlap || subject) hints.push(`Overlapping facts or subject: ${pair}. Review for a manual update or merge.`);
      else if (filesOrTags) hints.push(`Shared files or tags: ${pair}. Consider grouping these observations.`);
    }
  }
  return { archive, hints };
}

export async function consolidate(access: Access, tell: (text: string) => void) {
  const { store } = access.enabled();
  const { archive, hints } = consolidationPlan(store.list(5_000));
  const proposals = archive.map(({ canonical, redundant }) => `Retain #${canonical.id}; archive equivalent #${redundant.id}, retaining its source and timestamps.`);
  if (!proposals.length && !hints.length) return tell("No consolidation recommendations found.");
  tell([...proposals, ...hints].join("\n"));
  if (!archive.length) return;
  if (!await confirmAction(access.confirm, "Archive these exact project memory duplicates?", proposals.join("\n"), access.signal)) {
    return tell("No observations archived.");
  }
  const count = access.enabled().store.archiveDuplicates(archive);
  tell(`Archived ${count} equivalent ${count === 1 ? "observation" : "observations"}; no data deleted.`);
}
