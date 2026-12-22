import { createHash } from "node:crypto";

export const CATEGORIES = ["architecture", "decision", "preference", "convention", "command", "learning", "constraint", "task", "general"] as const;
export type Category = typeof CATEGORIES[number];
export const OBSERVATION_TYPES = [...CATEGORIES, "discovery", "bugfix", "feature", "refactor"] as const;
export type ObservationType = typeof OBSERVATION_TYPES[number];
export const MAX_CONTENT_BYTES = 2_000;

export interface Observation {
  type: ObservationType;
  title: string;
  summary: string;
  facts: string[];
  tags: string[];
  relatedFiles: string[];
}

// Keep legacy fields usable by slash commands, bootstrap, and old callers.
export interface Candidate extends Partial<Observation> {
  key: string;
  category: Category;
  content: string;
  importance: number;
  expiresAt: string | null;
}

export interface Source {
  type: "manual" | "learn" | "automatic" | "import";
  session: string;
  message?: string;
  evidenceAt?: number;
}

export interface Memory extends Omit<Candidate, keyof Observation>, Observation {
  details: string;
  archivedInto: number | null;
  id: number;
  pinned: number;
  sourceType: Source["type"];
  sourceSession: string;
  sourceMessage: string | null;
  evidenceAt: number | null;
  createdAt: string;
  updatedAt: string;
  confirmedAt: string | null;
  revision: number;
}

export function cleanText(value: unknown, maxBytes: number): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > maxBytes) throw new Error(`Text must be 1–${maxBytes} bytes.`);
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (!text || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(text.replace(/[\n\t]/g, ""))) throw new Error("Text is empty or contains unsupported control characters.");
  return text;
}

export function normalizeContent(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim().replace(/[.!?]+$/, "");
}

export function compactText(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/gu, " ").trim());
  return chars.length <= max ? chars.join("") : chars.slice(0, max - 1).join("") + "…";
}

function oneLine(value: unknown, maxBytes: number): string {
  const text = cleanText(value, maxBytes);
  if (/[\n\t]/.test(text)) throw new Error("Observation field must be a single line.");
  return text;
}

export function textList(value: unknown, limit: number, bytes: number): string[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error(`Expected a list of up to ${limit} entries.`);
  return [...new Set(value.map(item => oneLine(item, bytes)))];
}

export function projectFiles(value: unknown): string[] {
  const paths = textList(value, 10, 200);
  if (paths.some(path => /[\\:]/.test(path) || path.split("/").some(part => !part || part === "." || part === ".."))) {
    throw new Error("Related files must be project-relative paths.");
  }
  return paths;
}

export function observation(candidate: Candidate): Observation {
  return {
    type: candidate.type ?? candidate.category,
    title: candidate.title ?? compactText(candidate.content, 80),
    summary: candidate.summary ?? compactText(candidate.content, 150),
    facts: candidate.facts ?? [], tags: candidate.tags ?? [], relatedFiles: candidate.relatedFiles ?? [],
  };
}

export function formatObservation(candidate: Candidate): string {
  const row = observation(candidate);
  return [row.title, row.summary === row.title ? "" : row.summary, candidate.content === row.summary ? "" : candidate.content,
    row.facts.length ? `Facts:\n${row.facts.map(fact => `- ${fact}`).join("\n")}` : "",
    row.tags.length ? `Tags: ${row.tags.join(", ")}` : "", row.relatedFiles.length ? `Files: ${row.relatedFiles.join(", ")}` : ""
  ].filter(Boolean).join("\n");
}

const OBS_KEYS = ["type", "title", "summary", "facts", "tags", "relatedFiles"] as const;

export function validateCandidate(value: unknown, defaults?: Candidate): Candidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a memory object.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["content", "details", "key", "category", "importance", "expiresAt", ...OBS_KEYS].includes(key))) {
    throw new Error("Unknown memory field.");
  }
  if (input.content !== undefined && input.details !== undefined) throw new Error("Use either details or content, not both.");
  const inputContent = input.details !== undefined ? input.details : input.content !== undefined ? input.content : defaults?.content ?? input.summary;
  const content = cleanText(inputContent, MAX_CONTENT_BYTES);
  const key = input.key ?? defaults?.key ?? `note.${createHash("sha256").update(normalizeContent(content)).digest("hex").slice(0, 24)}`;
  if (typeof key !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(key)) throw new Error("Use a lower-case memory key of up to 80 letters, digits, dots, underscores or hyphens.");
  const type = input.type === undefined ? (input.category === undefined ? defaults?.type : undefined) : input.type;
  if (type !== undefined && (typeof type !== "string" || !OBSERVATION_TYPES.includes(type as ObservationType))) throw new Error("Invalid observation type.");
  const category = input.category ?? (input.type === undefined ? defaults?.category :
    CATEGORIES.includes(type as Category) ? type : "general") ?? "general";
  if (typeof category !== "string" || !CATEGORIES.includes(category as Category)) throw new Error("Invalid memory category.");
  const importance = input.importance ?? defaults?.importance ?? 3;
  if (typeof importance !== "number" || !Number.isInteger(importance) || importance < 1 || importance > 5) throw new Error("Importance must be an integer from 1 to 5.");
  const expiresAt = Object.hasOwn(input, "expiresAt") ? input.expiresAt : defaults?.expiresAt ?? null;
  if (expiresAt !== null && (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt)) {
    throw new Error("Expiration must be null or a canonical UTC ISO timestamp (YYYY-MM-DDTHH:mm:ss.sssZ).");
  }
  const candidate: Candidate = { content, key, category: category as Category, importance, expiresAt };
  if (type !== undefined) candidate.type = type as ObservationType;
  // Legacy edits regenerate text derived from the previous content, but keep
  // independently authored metadata unless the editor supplied replacements.
  const inherited = (field: "title" | "summary", max: number) => {
    const old = defaults?.[field];
    return old === undefined || old === compactText(defaults!.content, max) ? undefined : old;
  };
  const title = input.title === undefined ? inherited("title", 80) : oneLine(input.title, 160);
  const summary = input.summary === undefined ? inherited("summary", 150) : oneLine(input.summary, 320);
  if (title !== undefined) candidate.title = title;
  if (summary !== undefined) candidate.summary = summary;
  for (const field of ["facts", "tags", "relatedFiles"] as const) {
    if (input[field] === undefined && defaults?.[field] === undefined) continue;
    const value = input[field] === undefined ? defaults?.[field] : input[field];
    candidate[field] = field === "relatedFiles" ? projectFiles(value) : textList(value, 8, field === "tags" ? 60 : 350);
  }
  return candidate;
}

export function memoryId(value: unknown): number {
  const id = typeof value === "string" && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : value;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("Expected a positive memory ID.");
  return id;
}

const STOPWORDS = new Set("a an and are as at be by can do does for from how i in is it of on or our project should that the this to use was what when where which who will with you please tell help could would explain".split(" "));
export function keywords(query: string): string[] {
  return [...new Set((query.slice(0, 8_192).normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]{2,40}/gu) ?? []).filter(term => !STOPWORDS.has(term)))].slice(0, 20);
}

export function duplicateSignature(row: Memory): string {
  // Use exact text: case, punctuation and whitespace can affect commands.
  const asSet = (values: string[]) => [...new Set(values)].sort();
  return JSON.stringify([row.type, row.category, row.title, row.summary, row.content,
    asSet(row.facts), asSet(row.tags), asSet(row.relatedFiles), row.expiresAt]);
}
