import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { keywords, normalizeContent, type Candidate, type Memory, type Source } from "./records.ts";
import type { Project } from "./project.ts";

const SCHEMA_VERSION = 2;
const INITIAL_SCHEMA = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY NOT NULL, root TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL, category TEXT NOT NULL
      CHECK (category IN ('architecture','decision','preference','convention','command','learning','constraint','task','general')),
    content TEXT NOT NULL, normalized TEXT NOT NULL,
    importance INTEGER NOT NULL CHECK (importance BETWEEN 1 AND 5),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    source_type TEXT NOT NULL CHECK (source_type IN ('manual','learn','automatic','import')),
    source_session TEXT NOT NULL, source_message TEXT, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, expires_at TEXT, confirmed_at TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    UNIQUE(project_id, key)
  ) STRICT;
  CREATE INDEX memories_normalized ON memories(project_id, normalized);
  CREATE INDEX memories_priority ON memories(project_id, pinned DESC, importance DESC, updated_at DESC);
`;

const FTS_SCHEMA = `
  CREATE VIRTUAL TABLE memory_fts USING fts5(content, key, category, content='memories', content_rowid='id');
  CREATE TRIGGER memory_fts_insert AFTER INSERT ON memories BEGIN
    INSERT INTO memory_fts(rowid, content, key, category) VALUES (new.id, new.content, new.key, new.category);
  END;
  CREATE TRIGGER memory_fts_delete AFTER DELETE ON memories BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, content, key, category) VALUES ('delete', old.id, old.content, old.key, old.category);
  END;
  CREATE TRIGGER memory_fts_update AFTER UPDATE OF content, key, category ON memories BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, content, key, category) VALUES ('delete', old.id, old.content, old.key, old.category);
    INSERT INTO memory_fts(rowid, content, key, category) VALUES (new.id, new.content, new.key, new.category);
  END;
  INSERT INTO memory_fts(memory_fts) VALUES ('rebuild');
`;

const FIELDS = `m.id, m.key, m.category, m.content, m.importance, m.pinned,
  m.source_type AS sourceType, m.source_session AS sourceSession, m.source_message AS sourceMessage,
  m.created_at AS createdAt, m.updated_at AS updatedAt, m.expires_at AS expiresAt,
  m.confirmed_at AS confirmedAt, m.revision`;
const ACTIVE = "(m.expires_at IS NULL OR m.expires_at > ?)";
const PRIORITY = "m.pinned DESC, m.importance DESC, m.updated_at DESC, m.id DESC";
const now = () => new Date().toISOString();

function retryBusy<T>(action: () => T): T {
  for (let attempt = 0;; attempt++) {
    try { return action(); }
    catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (attempt === 2 || code === undefined || ![5, 6].includes(code & 255)) throw error;
      // Bound the synchronous wait between SQLite lock attempts.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 15 * (attempt + 1));
    }
  }
}

function transaction<T>(db: DatabaseSync, action: () => T): T {
  return retryBusy(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

function secureFile(path: string, create: boolean) {
  // Do not open and close an existing database or sidecar via a raw fd:
  // POSIX would release SQLite's process-wide locks on that inode.
  if (create) {
    try { closeSync(openSync(path, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && !create) return;
  if (!stat?.isFile() || stat.nlink !== 1) throw new Error("Memory storage must be a private regular file.");
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) {
    try { chmodSync(path, 0o600); }
    catch (error) { if (create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

function prepareDatabase(path: string) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Memory storage must be a real directory.");
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  secureFile(path, true);
  for (const suffix of ["-wal", "-shm", "-journal"]) secureFile(path + suffix, false);
}

function supportsFts(db: DatabaseSync): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE temp.memory_fts_probe USING fts5(value); DROP TABLE temp.memory_fts_probe;");
    return true;
  } catch (error) {
    if (/no such module: fts5/i.test(String(error))) return false;
    throw error;
  }
}

function initialize(db: DatabaseSync): boolean {
  const fts = supportsFts(db);
  const schemaVersion = () => Number(db.prepare("PRAGMA user_version").get()?.user_version);
  const current = schemaVersion();
  if (current > SCHEMA_VERSION) throw new Error("Memory database was created by a newer extension version.");
  // v1 is the base schema; v2 adds the optional full text index. A fallback
  // database can gain the index when next opened on an FTS5-enabled build.
  const hasFts = () => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts'").get();
  if (current < SCHEMA_VERSION || fts !== hasFts()) {
    transaction(db, () => {
      const version = schemaVersion();
      if (version > SCHEMA_VERSION) throw new Error("Unsupported memory schema version.");
      if (version === 0) db.exec(INITIAL_SCHEMA);
      if (fts && !hasFts()) db.exec(FTS_SCHEMA);
      if (!fts && hasFts()) {
        // Cannot drop an FTS virtual table without its module. Remove its
        // write hooks and mark it stale until FTS is usable again.
        db.exec(`DROP TRIGGER IF EXISTS memory_fts_insert;
          DROP TRIGGER IF EXISTS memory_fts_delete;
          DROP TRIGGER IF EXISTS memory_fts_update;`);
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }
  if (fts && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts_insert'").get()) {
    transaction(db, () => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts_insert'").get()) {
        db.exec(`DROP TABLE memory_fts; ${FTS_SCHEMA}`);
      }
    });
  }
  return fts;
}

export type Plan = { kind: "new" } | { kind: "duplicate" | "update"; existing: Memory };

export class MemoryStore {
  private db: DatabaseSync;
  private project: Project;
  readonly fts: boolean;

  constructor(path: string, project: Project) {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite) throw new Error("Memory requires Node.js with native SQLite support.");
    prepareDatabase(path);
    this.project = { ...project };
    this.db = new sqlite.DatabaseSync(path, { enableForeignKeyConstraints: true, allowExtension: false });
    try {
      this.db.exec("PRAGMA busy_timeout = 150; PRAGMA synchronous = NORMAL;");
      retryBusy(() => this.db.exec("PRAGMA journal_mode = WAL"));
      this.fts = initialize(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  count(): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM memories WHERE project_id = ?").get(this.project.id)?.n);
  }

  countExpired(): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM memories WHERE project_id = ? AND expires_at <= ?")
      .get(this.project.id, now())?.n);
  }

  get(id: number): Memory | undefined {
    return this.db.prepare(`SELECT ${FIELDS} FROM memories m WHERE m.project_id = ? AND m.id = ?`)
      .get(this.project.id, id) as unknown as Memory | undefined;
  }

  list(limit = 50, pinnedActive = false): Memory[] {
    return this.db.prepare(`SELECT ${FIELDS} FROM memories m WHERE m.project_id = ?
      ${pinnedActive ? `AND m.pinned = 1 AND ${ACTIVE}` : ""} ORDER BY ${PRIORITY} LIMIT ?`)
      .all(this.project.id, ...(pinnedActive ? [now()] : []), limit) as unknown as Memory[];
  }

  search(query: string, limit = 25): Memory[] {
    const terms = keywords(query);
    if (!terms.length) return [];
    const score = terms.map(() => "(instr(lower(m.content || ' ' || m.key || ' ' || m.category), ?) > 0)").join(" + ");
    if (this.fts) {
      // Allow only tokenizer-derived terms and quote each separately. Never
      // pass FTS operators, prefix wildcards or user-defined column names through.
      const match = terms.map(term => `"${term}"`).join(" OR ");
      return this.db.prepare(`SELECT ${FIELDS}, (${score}) AS rank FROM memory_fts JOIN memories m ON m.id = memory_fts.rowid
        WHERE memory_fts MATCH ? AND m.project_id = ? AND ${ACTIVE}
        ORDER BY rank DESC, ${PRIORITY} LIMIT ?`)
        .all(...terms, match, this.project.id, now(), limit) as unknown as Memory[];
    }
    return this.db.prepare(`SELECT ${FIELDS}, (${score}) AS rank FROM memories m
      WHERE m.project_id = ? AND ${ACTIVE} AND rank > 0 ORDER BY rank DESC, ${PRIORITY} LIMIT ?`)
      .all(...terms, this.project.id, now(), limit) as unknown as Memory[];
  }

  plan(candidate: Candidate, id?: number): Plan {
    const byKey = this.db.prepare(`SELECT ${FIELDS} FROM memories m WHERE m.project_id = ? AND m.key = ?`)
      .get(this.project.id, candidate.key) as unknown as Memory | undefined;
    const normalized = normalizeContent(candidate.content);
    const stamp = now();
    const duplicate = this.db.prepare(`SELECT ${FIELDS} FROM memories m
      WHERE m.project_id = ? AND m.normalized = ? AND ${ACTIVE} AND m.id != ? ORDER BY ${PRIORITY} LIMIT 1`)
      .get(this.project.id, normalized, stamp, id ?? 0) as unknown as Memory | undefined;
    if (id !== undefined) {
      const target = this.get(id);
      if (!target) throw new Error("Memory not found.");
      if (byKey && byKey.id !== id) throw new Error("That memory key is already in use.");
      if (target.expiresAt === candidate.expiresAt && target.category === candidate.category && target.importance === candidate.importance &&
          target.key === candidate.key && normalizeContent(target.content) === normalized) return { kind: "duplicate", existing: target };
      if (duplicate) return { kind: "duplicate", existing: duplicate };
      return { kind: "update", existing: target };
    }
    if (byKey && (!byKey.expiresAt || byKey.expiresAt > stamp) && normalizeContent(byKey.content) === normalized) {
      return { kind: "duplicate", existing: byKey };
    }
    if (duplicate) return { kind: "duplicate", existing: duplicate };
    if (byKey) return { kind: "update", existing: byKey };
    // Near matches are potential conflicts, never treated as equivalent facts.
    // Keep this deliberately conservative for short commands and facts.
    const words = new Set(keywords(candidate.content));
    if (words.size >= 8) {
      for (const existing of this.search(candidate.content, 20)) {
        if (existing.category !== candidate.category) continue;
        const other = new Set(keywords(existing.content));
        const shared = [...words].filter(word => other.has(word)).length;
        if (shared >= 8 && shared / (words.size + other.size - shared) >= 0.85) return { kind: "update", existing };
      }
    }
    return { kind: "new" };
  }

  save(candidate: Candidate, source: Source, max: number, reviewed: Plan, id?: number) {
    return transaction(this.db, () => this.saveInTransaction(candidate, source, max, reviewed, id));
  }

  saveBatch(entries: { candidate: Candidate; plan: Plan }[], source: Source, max: number): number {
    return transaction(this.db, () => {
      let saved = 0;
      for (const { candidate, plan } of entries) {
        if (plan.kind === "duplicate") continue;
        if (source.type === "automatic" && (plan.kind !== "new" || this.plan(candidate).kind !== "new")) continue;
        if (!this.saveInTransaction(candidate, source, max, plan).duplicate) saved++;
      }
      return saved;
    });
  }

  private saveInTransaction(candidate: Candidate, source: Source, max: number, reviewed: Plan, id?: number) {
    const plan = this.plan(candidate, id);
    if (plan.kind === "duplicate") return { memory: plan.existing, duplicate: true };
    if (plan.kind !== reviewed.kind || (plan.kind === "update" && reviewed.kind === "update" &&
        (plan.existing.id !== reviewed.existing.id || plan.existing.revision !== reviewed.existing.revision))) {
      throw new Error("Memory changed since review; retry the operation.");
    }
    const date = now();
    const stableKey = id === undefined && plan.kind === "update" ? plan.existing.key : candidate.key;
    const values = [stableKey, candidate.category, candidate.content, normalizeContent(candidate.content),
      candidate.importance, source.type, source.session, source.message ?? null, date,
      candidate.expiresAt, source.type === "automatic" ? null : date];
    if (plan.kind === "update") {
      if (source.type === "automatic") throw new Error("Automatic learning cannot replace memories.");
      this.db.prepare(`UPDATE memories SET key = ?, category = ?, content = ?, normalized = ?, importance = ?,
        source_type = ?, source_session = ?, source_message = ?, updated_at = ?, expires_at = ?, confirmed_at = ?, revision = revision + 1
        WHERE project_id = ? AND id = ?`).run(...values, this.project.id, plan.existing.id);
      return { memory: this.get(plan.existing.id)!, duplicate: false };
    }
    if (this.count() >= max) throw new Error("Project memory is at capacity. Expired entries still count; use /memory list or stats, then forget an entry or increase the limit.");
    this.db.prepare("INSERT INTO projects(id, root, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(this.project.id, this.project.root, this.project.name, date);
    const result = this.db.prepare(`INSERT INTO memories(key, category, content, normalized, importance,
      source_type, source_session, source_message, updated_at, expires_at, confirmed_at, project_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...values, this.project.id, date);
    return { memory: this.get(Number(result.lastInsertRowid))!, duplicate: false };
  }

  pin(id: number, pinned: boolean): boolean {
    return transaction(this.db, () => !!this.db.prepare(`UPDATE memories SET pinned = ?, updated_at = ?, revision = revision + 1
      WHERE project_id = ? AND id = ?`).run(Number(pinned), now(), this.project.id, id).changes);
  }

  forget(id: number, revision: number): boolean {
    return transaction(this.db, () => !!this.db.prepare("DELETE FROM memories WHERE project_id = ? AND id = ? AND revision = ?")
      .run(this.project.id, id, revision).changes);
  }

  clear(reviewed: Pick<Memory, "id" | "revision">[]): number {
    return transaction(this.db, () => {
      const actual = this.list(5_001);
      if (actual.length !== reviewed.length || actual.some((row, i) => row.id !== reviewed[i].id || row.revision !== reviewed[i].revision)) {
        throw new Error("Memory changed since review; retry clear.");
      }
      return Number(this.db.prepare("DELETE FROM memories WHERE project_id = ?").run(this.project.id).changes);
    });
  }
}
