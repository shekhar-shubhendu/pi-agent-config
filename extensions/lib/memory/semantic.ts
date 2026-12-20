import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { abortable, combinedSignal } from "./operations.ts";
import { MAX_RECALL_ITEMS } from "./config.ts";
import { cleanText } from "./records.ts";
import type { IndexMemory, MemoryStore } from "./store.ts";

const LOOKUP_MS = 250;
const INDEX_MS = 30_000;
const MAX_LINE = 1024 * 1024;
const MIN_SIMILARITY = 0.70;
// Keep room for up to 2× lexical candidates and 1× pins that may be deduped.
const MAX_CANDIDATES = MAX_RECALL_ITEMS * 4;

type Model = { modelKey: string; dimensions: number };
export type SemanticHit = { row: IndexMemory; revision: number; similarity: number };
export type SemanticResult = { status: "ready"; modelKey: string; deadline: number; hits: SemanticHit[] }
  | { status: "fallback"; hits: [] };
const fallback = (): SemanticResult => ({ status: "fallback", hits: [] });
type Request = { id: number; reply: PromiseWithResolvers<unknown> };
type Host = {
  child: ChildProcessWithoutNullStreams;
  lifetime: AbortController;
  ready: PromiseWithResolvers<Model>;
  model?: Model;
  pending?: Request;
};

function normalize(vector: unknown, dimensions: number) {
  if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every(Number.isFinite)) throw new Error("Invalid embedding");
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm <= 0) throw new Error("Invalid embedding norm");
  const bytes = Buffer.alloc(dimensions * 4);
  for (let i = 0; i < dimensions; i++) bytes.writeFloatLE(vector[i] / norm, i * 4);
  return bytes;
}
function dot(query: Buffer | undefined, bytes: Uint8Array, dimensions: number) {
  if (bytes.length !== dimensions * 4) return NaN;
  const vector = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let score = 0;
  let norm = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const value = vector.readFloatLE(i);
    norm += value * value;
    if (query) score += query.readFloatLE(i) * value;
  }
  // Only unit vectors produced by normalize() are valid cache entries.
  return Math.abs(norm - 1) < 0.001 ? score : NaN;
}
const order = (a: SemanticHit, b: SemanticHit) => b.similarity - a.similarity || a.row.id - b.row.id;

/** A single local helper and indexing job, owned by a trusted Memory session. */
export class SemanticRecall {
  private host?: Host;
  private job?: Promise<void>;
  private rescan = false;
  private indexIncomplete = false;
  private requestId = 0;
  private repairs = new Set<number>();
  private helperPath: string;
  private lifetime: AbortSignal;
  constructor(helperPath: string, lifetime: AbortSignal) {
    this.helperPath = resolve(helperPath);
    this.lifetime = lifetime;
    lifetime.addEventListener("abort", () => this.stop(), { once: true });
  }

  needsIndexRetry() {
    return this.indexIncomplete || !this.host?.model || this.repairs.size > 0;
  }

  stop() {
    if (this.host) this.stopHost(this.host);
  }
  private stopHost(host: Host) {
    if (this.host !== host) return;
    this.host = undefined;
    this.repairs.clear();
    host.lifetime.abort();
    host.child.stdin.destroy();
    host.child.stdout.destroy();
    host.child.stderr.destroy();
    if (host.child.pid && host.child.exitCode === null && host.child.signalCode === null) {
      host.child.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill("SIGKILL");
      }, 2_000);
      host.child.once("exit", () => clearTimeout(timer));
    }
  }
  private start() {
    this.lifetime.throwIfAborted();
    if (this.host) return this.host;
    const child = spawn(this.helperPath, [], { cwd: dirname(this.helperPath), stdio: "pipe" });
    const host: Host = { child, lifetime: new AbortController(), ready: Promise.withResolvers<Model>() };
    this.host = host;
    const stop = () => this.stopHost(host);
    child.once("error", stop);
    child.once("exit", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    let buffer = "";
    child.stdout.on("data", (text: string) => {
      if (host !== this.host) return;
      try {
        buffer += text;
        if (Buffer.byteLength(buffer) > MAX_LINE) throw new Error("Oversized helper output");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const parsed = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          if (!host.model) {
            const { modelKey, dimensions } = parsed;
            if (typeof modelKey !== "string" || !modelKey || modelKey.length > 256 || !Number.isInteger(dimensions) || dimensions < 1 || dimensions > 4096) throw new Error("Invalid helper identity");
            host.model = { modelKey, dimensions };
            host.ready.resolve(host.model);
          } else {
            const pending = host.pending;
            if (!pending || parsed.id !== pending.id) throw new Error("Unexpected helper response");
            host.pending = undefined;
            pending.reply.resolve(parsed.vectors);
          }
        }
      } catch { stop(); }
    });
    return host;
  }
  private async embed(host: Host, model: Model, inputs: string[], signal: AbortSignal, eligible: () => boolean) {
    const active = combinedSignal(signal, host.lifetime.signal);
    active.throwIfAborted();
    if (host.pending || !eligible()) throw new Error("Embedding unavailable");
    const request = { id: ++this.requestId, reply: Promise.withResolvers<unknown>() };
    try {
      host.pending = request;
      const vectors = await abortable(active, () => {
        host.child.stdin.write(JSON.stringify({ id: request.id, inputs }) + "\n");
        return request.reply.promise;
      });
      if (!Array.isArray(vectors) || vectors.length !== inputs.length) throw new Error("Invalid helper response");
      return vectors.map(vector => vector === null ? null : normalize(vector, model.dimensions));
    } catch (error) { this.stopHost(host); throw error; }
    finally { if (host.pending === request) host.pending = undefined; }
  }

  index(store: MemoryStore, eligible: () => boolean): Promise<void> {
    if (this.lifetime.aborted || !eligible()) { this.stop(); return Promise.resolve(); }
    if (this.job) { this.rescan = true; return this.job; }
    this.indexIncomplete = true;
    const job = setImmediate().then(async () => {
      if (!eligible() || this.lifetime.aborted) return;
      const host = this.start();
      try {
        const ready = combinedSignal(this.lifetime, host.lifetime.signal, AbortSignal.timeout(INDEX_MS));
        const model = await abortable(ready, () => host.ready.promise);
        for (const id of this.repairs) {
          if (!eligible() || this.lifetime.aborted) return;
          const [row] = store.cachedVectors(model.modelKey, id - 1, 1);
          if (row?.id === id && !Number.isFinite(dot(undefined, row.vector, model.dimensions))) store.removeVector(model.modelKey, id, row.vector);
          this.repairs.delete(id);
        }
        let before: { createdAt: string; id: number } | undefined;
        while (!this.lifetime.aborted && eligible()) {
          const rows = store.missingVectors(model.modelKey, model.dimensions, 8, before);
          if (!rows.length) { this.indexIncomplete = false; break; }
          before = rows.at(-1);
          const vectors = await this.embed(host, model, rows.map(row => `${row.title}\n${row.summary}`),
            combinedSignal(this.lifetime, AbortSignal.timeout(INDEX_MS)), eligible);
          if (this.lifetime.aborted || !eligible()) return;
          rows.forEach((row, i) => { if (vectors[i]) store.saveVector(model.modelKey, row, vectors[i]!); });
          await setImmediate();
        }
      } catch { if (!host.model) this.stopHost(host); }
      finally { if (this.lifetime.aborted || !eligible()) this.stopHost(host); }
    }).catch(() => { /* An optional backend cannot fail a Memory operation. */ }).finally(() => {
      if (this.job !== job) return;
      this.job = undefined;
      if (this.rescan) { this.rescan = false; void this.index(store, eligible); }
    });
    this.job = job;
    return job;
  }

  async lookup(store: MemoryStore, raw: string, signal: AbortSignal, eligible: () => boolean): Promise<SemanticResult> {
    const deadline = performance.now() + LOOKUP_MS;
    const active = combinedSignal(signal, this.lifetime, AbortSignal.timeout(LOOKUP_MS));
    const host = this.host;
    const model = host?.model;
    if (!host || !model || host.pending || this.job) return fallback();
    const allowed = () => !active.aborted && performance.now() < deadline && eligible();
    try {
      const query = cleanText(raw, 2_000);
      if (!allowed() || !store.cachedVectors(model.modelKey, 0, 1).length) return fallback();
      const [vector] = await this.embed(host, model, [query], active, allowed);
      if (!vector || !allowed()) return fallback();
      const hits: SemanticHit[] = [];
      let id = 0;
      do {
        if (active.aborted || performance.now() >= deadline || host !== this.host) return fallback();
        const page = store.cachedVectors(model.modelKey, id, 32);
        for (const { vector: bytes, revision, ...row } of page) {
          const similarity = dot(vector, bytes, model.dimensions);
          if (!Number.isFinite(similarity)) this.repairs.add(row.id);
          else if (similarity >= MIN_SIMILARITY) hits.push({ row, revision, similarity });
        }
        hits.sort(order);
        hits.splice(MAX_CANDIDATES);
        if (page.length < 32) break;
        id = page.at(-1)!.id;
        await setImmediate();
      } while (true);
      return allowed() ? { status: "ready", modelKey: model.modelKey, deadline, hits } : fallback();
    } catch { return fallback(); }
  }

  revalidate(store: MemoryStore, result: SemanticResult): SemanticResult {
    if (result.status === "fallback") return result;
    const current = () => !this.lifetime.aborted && this.host?.model?.modelKey === result.modelKey && performance.now() < result.deadline;
    if (!current()) return fallback();
    try {
      const rows = new Map(store.currentVectorRows(result.modelKey, result.hits.map(hit => hit.row.id)).map(row => [row.id, row]));
      if (!current()) return fallback();
      return { ...result, hits: result.hits.flatMap(hit => {
        const row = rows.get(hit.row.id);
        return row?.revision === hit.revision ? [{ ...hit, row }] : [];
      }) };
    } catch { return fallback(); }
  }
}
