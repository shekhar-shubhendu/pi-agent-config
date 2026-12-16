import { createHash } from "node:crypto";

export const CATEGORIES = ["architecture", "decision", "preference", "convention", "command", "learning", "constraint", "task", "general"] as const;
export type Category = typeof CATEGORIES[number];
export const MAX_CONTENT_BYTES = 2_000;

export interface Candidate {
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
}

export interface Memory extends Candidate {
  id: number;
  pinned: number;
  sourceType: Source["type"];
  sourceSession: string;
  sourceMessage: string | null;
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

export function validateCandidate(value: unknown, defaults?: Candidate): Candidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a memory object.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["content", "key", "category", "importance", "expiresAt"].includes(key))) {
    throw new Error("Unknown memory field.");
  }
  const content = cleanText(input.content, MAX_CONTENT_BYTES);
  const key = input.key ?? defaults?.key ?? `note.${createHash("sha256").update(normalizeContent(content)).digest("hex").slice(0, 24)}`;
  if (typeof key !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(key)) throw new Error("Use a lower-case memory key of up to 80 letters, digits, dots, underscores or hyphens.");
  const category = input.category ?? defaults?.category ?? "general";
  if (typeof category !== "string" || !CATEGORIES.includes(category as Category)) throw new Error("Invalid memory category.");
  const importance = input.importance ?? defaults?.importance ?? 3;
  if (typeof importance !== "number" || !Number.isInteger(importance) || importance < 1 || importance > 5) throw new Error("Importance must be an integer from 1 to 5.");
  const expiresAt = Object.hasOwn(input, "expiresAt") ? input.expiresAt : defaults?.expiresAt ?? null;
  if (expiresAt !== null && (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt)) {
    throw new Error("Expiration must be null or a canonical UTC ISO timestamp (YYYY-MM-DDTHH:mm:ss.sssZ).");
  }
  return { content, key, category: category as Category, importance, expiresAt };
}

export function memoryId(value: unknown): number {
  const id = typeof value === "string" && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : value;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("Expected a positive memory ID.");
  return id;
}

const STOPWORDS = new Set("a an and are as at be by can do does for from how i in is it of on or our project should that the this to use was what when where which who will with you".split(" "));
export function keywords(query: string): string[] {
  return [...new Set((query.slice(0, 8_192).toLowerCase().match(/[\p{L}\p{N}]{2,40}/gu) ?? []).filter(term => !STOPWORDS.has(term)))].slice(0, 20);
}
