import { randomUUID } from "node:crypto";
import { statSync, chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { compactText, duplicateSignature, keywords, normalizeContent, observation, type Candidate, type Memory, type ObservationType, type Source } from "./records.ts";
import type { Project } from "./project.ts";

const SCHEMA_VERSION = 5;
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

const INDEXED = ["title", "summary", "content", "tags", "related_files", "facts", "key", "observation_type"];
const cols = INDEXED.join(", ");
const WEIGHTS = [6, 3, 1, 5, 3, 1, 2, 0.5];
const ftsValues = (ref: string) => INDEXED.map(col => `${ref}.${col}`).join(", ");
const deleteIndex = `INSERT INTO memory_fts(memory_fts, rowid, ${cols}) VALUES ('delete', old.id, ${ftsValues("old")});`;
const insertIndex = `INSERT INTO memory_fts(rowid, ${cols}) VALUES (new.id, ${ftsValues("new")});`;
const DROP_HOOKS = `DROP TRIGGER IF EXISTS memory_fts_insert;
  DROP TRIGGER IF EXISTS memory_fts_delete; DROP TRIGGER IF EXISTS memory_fts_update;`;
const FTS_SCHEMA = `
  CREATE VIRTUAL TABLE memory_fts USING fts5(${cols}, content='memories', content_rowid='id');
  CREATE TRIGGER memory_fts_insert AFTER INSERT ON memories BEGIN ${insertIndex} END;
  CREATE TRIGGER memory_fts_delete AFTER DELETE ON memories BEGIN ${deleteIndex} END;
  CREATE TRIGGER memory_fts_update AFTER UPDATE OF ${cols} ON memories BEGIN ${deleteIndex} ${insertIndex} END;
  INSERT INTO memory_fts(memory_fts) VALUES ('rebuild');
`;

const OBSERVATION_SCHEMA = `
  ALTER TABLE memories ADD COLUMN observation_type TEXT NOT NULL DEFAULT 'general';
  ALTER TABLE memories ADD COLUMN title TEXT NOT NULL DEFAULT '';
  ALTER TABLE memories ADD COLUMN summary TEXT NOT NULL DEFAULT '';
  ALTER TABLE memories ADD COLUMN facts TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE memories ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE memories ADD COLUMN related_files TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE memories ADD COLUMN archived_into INTEGER;
  CREATE INDEX memories_session ON memories(project_id, source_session, created_at, id);
  ALTER TABLE projects ADD COLUMN last_learned_at TEXT;
  CREATE TABLE learning_progress (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL, entry_id TEXT NOT NULL, completed_at TEXT NOT NULL,
    PRIMARY KEY(project_id, session_id, entry_id)
  ) STRICT;
  CREATE TABLE checkpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    body TEXT NOT NULL, source_session TEXT NOT NULL, source_message TEXT, created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX checkpoints_project ON checkpoints(project_id, id DESC);
`;

const AUTOMATION_SCHEMA = `
  CREATE TABLE memory_automation (
    project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 0,
    lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    turn_failures INTEGER NOT NULL DEFAULT 0, turn_retry_at INTEGER NOT NULL DEFAULT 0,
    bootstrap_failures INTEGER NOT NULL DEFAULT 0, bootstrap_retry_at INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT, bootstrapped_at TEXT, captured_at TEXT,
    handoff TEXT, handoff_session TEXT, admission_warning TEXT
  ) STRICT;
  CREATE TABLE memory_turns (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    session TEXT NOT NULL, entry TEXT NOT NULL, body TEXT,
    UNIQUE(project_id, session, entry)
  ) STRICT;
  CREATE INDEX memory_turns_pending ON memory_turns(project_id, id) WHERE body IS NOT NULL;
`;

const AUTOMATION_EVIDENCE_SCHEMA = `
  ALTER TABLE memories ADD COLUMN evidence_at INTEGER;
  ALTER TABLE memory_turns ADD COLUMN evidence_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE memory_automation ADD COLUMN refresh INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE memory_automation ADD COLUMN handoff_at INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE memory_forgotten_keys (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL, forgotten_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, key)
  ) STRICT;
`;
const COMPACT = `m.id, m.key, m.observation_type AS type, m.title, m.summary, m.pinned, m.updated_at AS updatedAt`;
const FIELDS = `${COMPACT}, m.category, m.content, m.importance, m.facts, m.tags, m.related_files AS relatedFiles,
  m.archived_into AS archivedInto, m.source_type AS sourceType, m.source_session AS sourceSession, m.source_message AS sourceMessage,
  m.created_at AS createdAt, m.expires_at AS expiresAt, m.confirmed_at AS confirmedAt, m.evidence_at AS evidenceAt, m.revision`;

type SnapshotEntry = Pick<Memory, "id" | "revision">;
export type IndexMemory = Pick<Memory, "id" | "key" | "type" | "title" | "summary" | "pinned" | "updatedAt"> & { rank?: number };
export type SearchFilters = { type?: ObservationType; tag?: string; file?: string; pinned?: boolean };

type RawMemory = Omit<Memory, "details" | "facts" | "tags" | "relatedFiles"> & { facts: string; tags: string; relatedFiles: string };
function decode(raw: unknown): Memory | undefined {
  if (!raw) return undefined;
  const row = raw as RawMemory;
  return { ...row, details: row.content, facts: JSON.parse(row.facts), tags: JSON.parse(row.tags), relatedFiles: JSON.parse(row.relatedFiles) };
}
const ACTIVE = "m.archived_into IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?)";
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
  const hasHooks = () => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts_insert'").get();
  const current = schemaVersion();
  if (current > SCHEMA_VERSION) throw new Error("Memory database was created by a newer extension version.");
  if (current < SCHEMA_VERSION || fts !== hasHooks()) transaction(db, () => {
    const version = schemaVersion(); // Recheck after taking the write lock.
    if (version > SCHEMA_VERSION) throw new Error("Unsupported memory schema version.");
    if (version === 0) db.exec(INITIAL_SCHEMA);
    if (version < 3) {
      db.exec(DROP_HOOKS + OBSERVATION_SCHEMA);
      // Iterate by primary key in bounded batches; never rewrite legacy content.
      const page = db.prepare("SELECT id, content FROM memories WHERE id > ? ORDER BY id LIMIT 250");
      const update = db.prepare("UPDATE memories SET observation_type = category, title = ?, summary = ? WHERE id = ?");
      let id = 0;
      for (;;) {
        const rows = page.all(id);
        if (!rows.length) break;
        for (const row of rows) {
          id = Number(row.id);
          const text = String(row.content);
          update.run(compactText(text, 80), compactText(text, 150), id);
        }
      }
    }
    if (version < 4) db.exec(AUTOMATION_SCHEMA);
    if (version < 5) db.exec(AUTOMATION_EVIDENCE_SCHEMA);
    if (fts && !hasHooks()) db.exec(`DROP TABLE IF EXISTS memory_fts; ${FTS_SCHEMA}`);
    // SQLite without FTS5 cannot drop a virtual table. Disable its hooks;
    // reopening under FTS5 will rebuild the stale (possibly v2) table.
    if (!fts && hasHooks()) db.exec(DROP_HOOKS);
    if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
  return fts;
}

export type ArchiveProposal = { canonical: Memory; redundant: Memory };


export type Plan = { kind: "new" } | { kind: "duplicate"; existing: Memory } | { kind: "update"; existing: Memory };

export type TurnEvidence = { role: string; text: string }[];
export type CaptureTurn = { id: number; session: string; entry: string; body: string; evidenceAt: number };
export type AutomationLease = { token: string; kind: "bootstrap" | "turns"; turns: CaptureTurn[]; refresh: number };
type AutomationStatus = {
  enabled: number; pending: number; refresh: number; fingerprint: string | null; bootstrappedAt: string | null; capturedAt: string | null;
  handoff: string | null; handoffSession: string | null; turnFailures: number; bootstrapFailures: number; admissionWarning: string | null;
};
type AutomationOutput = { observations: { candidate: Candidate; source: Source }[]; handoff?: string; fingerprint?: string; malformedTurnIds?: number[] };

function canUpdateAutomatic(existing: Memory, candidate: Candidate) {
  return existing.key === candidate.key && existing.sourceType === "automatic" && !existing.confirmedAt && !existing.pinned && !existing.archivedInto;
}

export class MemoryStore {
  private db: DatabaseSync;
  private project: Project;
  readonly fts: boolean;
  private path: string;

  constructor(path: string, project: Project) {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite) throw new Error("Memory requires Node.js with native SQLite support.");
    prepareDatabase(path);
    this.path = path;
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

  automationEnabled() {
    return this.db.prepare("SELECT enabled FROM memory_automation WHERE project_id = ?").get(this.project.id)?.enabled === 1;
  }

  automationStatus(): AutomationStatus {
    return this.db.prepare(`SELECT enabled, refresh, fingerprint, bootstrapped_at AS bootstrappedAt,
      captured_at AS capturedAt, handoff, handoff_session AS handoffSession, turn_failures AS turnFailures,
      bootstrap_failures AS bootstrapFailures, admission_warning AS admissionWarning,
      (SELECT count(*) FROM memory_turns WHERE project_id = ? AND body IS NOT NULL) AS pending
      FROM memory_automation WHERE project_id = ?`).get(this.project.id, this.project.id) as AutomationStatus | undefined ?? {
      enabled: 0, pending: 0, refresh: 0, fingerprint: null, bootstrappedAt: null, capturedAt: null, handoff: null, handoffSession: null,
      turnFailures: 0, bootstrapFailures: 0, admissionWarning: null,
    };
  }

  setAutomation(enabled: boolean) {
    transaction(this.db, () => {
      this.registerProject(now());
      this.db.prepare(`INSERT INTO memory_automation(project_id, enabled) VALUES (?, ?)
        ON CONFLICT(project_id) DO UPDATE SET enabled = excluded.enabled, lease = NULL, lease_until = 0
        WHERE enabled != excluded.enabled`).run(this.project.id, Number(enabled));
    });
  }

  requestRefresh() {
    this.db.prepare(`UPDATE memory_automation SET refresh = refresh + 1, turn_retry_at = 0, bootstrap_retry_at = 0,
      turn_failures = 0, bootstrap_failures = 0 WHERE project_id = ? AND enabled = 1`).run(this.project.id);
  }

  captureWarning(message: string | null) {
    this.db.prepare("UPDATE memory_automation SET admission_warning = ? WHERE project_id = ? AND enabled = 1").run(message, this.project.id);
  }

  enqueueTurn(session: string, entry: string, messages: TurnEvidence, evidenceAt = Date.now()) {
    const body = JSON.stringify(messages);
    if (Buffer.byteLength(body) > 16_384) throw new Error("Memory turn exceeds the capture limit.");
    return transaction(this.db, () => {
      if (!this.automationEnabled()) return "paused" as const;
      if (this.db.prepare("SELECT 1 FROM memory_turns WHERE project_id = ? AND session = ? AND entry = ?").get(this.project.id, session, entry)) return "duplicate" as const;
      if (this.automationStatus().pending >= 64) return "full" as const;
      this.db.prepare("INSERT INTO memory_turns(project_id, session, entry, body, evidence_at) VALUES (?, ?, ?, ?, ?)").run(this.project.id, session, entry, body, evidenceAt);
      this.captureWarning(null);
      return "queued" as const;
    });
  }

  claimAutomation(kind: AutomationLease["kind"], time: number, leaseMs: number): AutomationLease | undefined {
    const base = kind === "turns" ? "turn" : "bootstrap";
    return transaction(this.db, () => {
      const token = randomUUID();
      const turns = kind === "turns" ? this.db.prepare(`SELECT id, session, entry, body, evidence_at FROM memory_turns
        WHERE project_id = ? AND body IS NOT NULL ORDER BY id LIMIT 2`).all(this.project.id).map(row => ({
        id: Number(row.id), session: String(row.session), entry: String(row.entry), body: String(row.body), evidenceAt: Number(row.evidence_at),
      })) : [];
      if (kind === "turns" && !turns.length) return;
      const changed = this.db.prepare(`UPDATE memory_automation SET lease = ?, lease_until = ?
        WHERE project_id = ? AND enabled = 1 AND lease_until <= ? AND ${base}_retry_at <= ? AND ${base}_failures < 4`).run(token, time + leaseMs, this.project.id, time, time);
      if (changed.changes) return { token, kind, turns, refresh: kind === "bootstrap" ? this.automationStatus().refresh : 0 };
    });
  }

  ownsAutomation(lease: AutomationLease, time: number) {
    return !!this.db.prepare("SELECT 1 FROM memory_automation WHERE project_id = ? AND lease = ? AND lease_until > ? AND enabled = 1")
      .get(this.project.id, lease.token, time);
  }

  releaseAutomation(lease: AutomationLease) {
    this.db.prepare("UPDATE memory_automation SET lease = NULL, lease_until = 0 WHERE project_id = ? AND lease = ?").run(this.project.id, lease.token);
  }

  failAutomation(lease: AutomationLease, time: number) {
    const base = lease.kind === "turns" ? "turn" : "bootstrap";
    this.db.prepare(`UPDATE memory_automation SET lease = NULL, lease_until = 0,
      ${base}_retry_at = ? + min(300000, 5000 * (1 << min(6, ${base}_failures))), ${base}_failures = ${base}_failures + 1
      WHERE project_id = ? AND lease = ? AND enabled = 1`).run(time, this.project.id, lease.token);
  }

  completeAutomation(lease: AutomationLease, output: AutomationOutput, max: number | null, time: number) {
    return transaction(this.db, () => {
      if (!this.ownsAutomation(lease, time)) return false;
      const date = new Date(time).toISOString();
      let count = max === null ? 0 : this.count();
      const forgotten = this.db.prepare("SELECT forgotten_at FROM memory_forgotten_keys WHERE project_id = ? AND key = ?");
      // Resolve known identities before considering new keys with equivalent
      // content. A new alias must not preempt a supported update.
      const hasKey = this.db.prepare("SELECT 1 FROM memories WHERE project_id = ? AND key = ?");
      const existing = [], additions = [];
      for (const proposal of output.observations) {
        (hasKey.get(this.project.id, proposal.candidate.key) ? existing : additions).push(proposal);
      }
      for (const { candidate, source } of [...existing, ...additions]) {
        const evidenceAt = source.evidenceAt ?? time;
        if (evidenceAt <= Number(forgotten.get(this.project.id, candidate.key)?.forgotten_at ?? -1)) continue;
        const plan = this.plan(candidate);
        if (plan.kind !== "new") {
          const existing = plan.existing;
          if (!canUpdateAutomatic(existing, candidate) || evidenceAt <= (existing.evidenceAt ?? Date.parse(existing.updatedAt))) continue;
          if (plan.kind === "duplicate") {
            // Corroboration still establishes recency without rewriting content.
            this.db.prepare("UPDATE memories SET evidence_at = ?, source_session = ?, source_message = ? WHERE project_id = ? AND id = ?")
              .run(evidenceAt, source.session, source.message ?? null, this.project.id, existing.id);
            continue;
          }
        }
        if (plan.kind === "new" && max !== null && count >= max) continue;
        this.writePlanned(candidate, { ...source, evidenceAt }, plan);
        if (plan.kind === "new") count++;
      }
      if (lease.kind === "turns") {
        const finish = this.db.prepare("UPDATE memory_turns SET body = NULL WHERE project_id = ? AND id = ?");
        for (const turn of lease.turns) finish.run(this.project.id, turn.id);
        this.db.prepare(`UPDATE memory_automation SET turn_failures = 0, turn_retry_at = 0, captured_at = ? WHERE project_id = ?`).run(date, this.project.id);
        const malformed = new Set(output.malformedTurnIds);
        if (malformed.size) this.captureWarning("Malformed queued evidence was discarded; other turns can still be learned.");
        const latest = lease.turns.filter(turn => !malformed.has(turn.id)).reduce<CaptureTurn | undefined>((latest, turn) => !latest || turn.evidenceAt >= latest.evidenceAt ? turn : latest, undefined);
        if (output.handoff !== undefined && latest) this.db.prepare(`UPDATE memory_automation SET handoff = ?, handoff_session = ?, handoff_at = ?
          WHERE project_id = ? AND handoff_at <= ?`).run(output.handoff, latest.session, latest.evidenceAt, this.project.id, latest.evidenceAt);
      } else {
        this.db.prepare(`UPDATE memory_automation SET bootstrap_failures = 0, bootstrap_retry_at = 0,
          bootstrapped_at = CASE WHEN ? IS NOT NULL THEN ? ELSE bootstrapped_at END, fingerprint = coalesce(?, fingerprint),
          refresh = CASE WHEN refresh = ? AND ? IS NOT NULL THEN 0 ELSE refresh END
          WHERE project_id = ?`).run(output.fingerprint ?? null, date, output.fingerprint ?? null, lease.refresh, output.fingerprint ?? null, this.project.id);
      }
      this.releaseAutomation(lease);
      return true;
    });
  }

  count(): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM memories WHERE project_id = ?").get(this.project.id)?.n);
  }

  countExpired(): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM memories WHERE project_id = ? AND expires_at <= ?")
      .get(this.project.id, now())?.n);
  }

  get(id: number): Memory | undefined {
    return decode(this.db.prepare(`SELECT ${FIELDS} FROM memories m WHERE m.project_id = ? AND m.id = ?`)
      .get(this.project.id, id));
  }

  list(limit = 50, pinnedActive = false): Memory[] {
    return this.db.prepare(`SELECT ${FIELDS} FROM memories m WHERE m.project_id = ?
      ${pinnedActive ? `AND m.pinned = 1 AND ${ACTIVE}` : ""} ORDER BY ${PRIORITY} LIMIT ?`)
      .all(this.project.id, ...(pinnedActive ? [now()] : []), limit).map(row => decode(row)!);
  }

  private vectorTable() {
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_vectors'").get();
  }
  missingVectors(model: string, dimensions: number, limit: number, before?: { createdAt: string; id: number }) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memories_vector_backfill'").get()) transaction(this.db, () => this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_vectors (
        memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        vector BLOB NOT NULL CHECK (length(vector) BETWEEN 4 AND 16384 AND length(vector) % 4 = 0)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS memory_vector_text_update
      AFTER UPDATE OF title, summary ON memories
      WHEN old.title IS NOT new.title OR old.summary IS NOT new.summary
      BEGIN DELETE FROM memory_vectors WHERE memory_id = old.id; END;
      CREATE INDEX IF NOT EXISTS memories_vector_backfill
      ON memories(project_id, created_at DESC, id DESC) WHERE archived_into IS NULL;
    `));
    return this.db.prepare(`SELECT ${COMPACT}, m.created_at AS createdAt FROM memories m
      LEFT JOIN memory_vectors v ON v.memory_id = m.id AND v.model = ? AND length(v.vector) = ?
      WHERE m.project_id = ? AND ${ACTIVE} AND v.memory_id IS NULL
        ${before ? "AND (m.created_at, m.id) < (?, ?)" : ""}
      ORDER BY m.created_at DESC, m.id DESC LIMIT ?`)
      .all(model, dimensions * 4, this.project.id, now(), ...(before ? [before.createdAt, before.id] : []), limit) as unknown as (IndexMemory & { createdAt: string })[];
  }
  saveVector(model: string, row: Pick<IndexMemory, "id" | "title" | "summary">, vector: Uint8Array) {
    return this.db.prepare(`INSERT INTO memory_vectors(memory_id, model, vector)
      SELECT m.id, ?, ? FROM memories m WHERE m.id = ? AND m.project_id = ? AND ${ACTIVE}
        AND m.title = ? AND m.summary = ?
      ON CONFLICT(memory_id) DO UPDATE SET model = excluded.model, vector = excluded.vector`)
      .run(model, vector, row.id, this.project.id, now(), row.title, row.summary).changes === 1;
  }
  removeVector(model: string, id: number, bytes: Uint8Array) {
    this.db.prepare(`DELETE FROM memory_vectors WHERE memory_id = ? AND model = ? AND vector = ?
      AND EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_id AND m.project_id = ? AND ${ACTIVE})`)
      .run(id, model, bytes, this.project.id, now());
  }
  private vectorRead<T>(read: () => T[]): T[] {
    this.db.exec("PRAGMA busy_timeout = 0");
    try { return this.vectorTable() ? read() : []; }
    finally { this.db.exec("PRAGMA busy_timeout = 150"); }
  }
  cachedVectors(model: string, afterId: number, limit: number) {
    return this.vectorRead(() => this.db.prepare(`SELECT ${COMPACT}, m.revision, v.vector
      FROM memories m JOIN memory_vectors v ON v.memory_id = m.id AND v.model = ?
      WHERE m.project_id = ? AND ${ACTIVE} AND m.id > ? ORDER BY m.id LIMIT ?`)
      .all(model, this.project.id, now(), afterId, limit) as unknown as (IndexMemory & { revision: number; vector: Uint8Array })[]);
  }
  currentVectorRows(model: string, ids: readonly number[]) {
    if (!ids.length) return [];
    return this.vectorRead(() => this.db.prepare(`SELECT ${COMPACT}, m.revision
      FROM memories m JOIN memory_vectors v ON v.memory_id = m.id AND v.model = ?
      WHERE m.project_id = ? AND ${ACTIVE} AND m.id IN (${ids.map(() => "?").join(", ")})`)
      .all(model, this.project.id, now(), ...ids) as unknown as (IndexMemory & { revision: number })[]);
  }
  recentSnapshot(limit: number): SnapshotEntry[] {
    return this.db.prepare(`SELECT m.id, m.revision FROM memories m WHERE m.project_id = ? AND ${ACTIVE}
      ORDER BY m.created_at DESC, m.id DESC LIMIT ?`).all(this.project.id, now(), limit) as unknown as SnapshotEntry[];
  }
  snapshotRows(entries: SnapshotEntry[]): IndexMemory[] {
    if (!entries.length) return [];
    const rows = this.db.prepare(`SELECT ${COMPACT}, m.revision FROM memories m WHERE m.project_id = ? AND ${ACTIVE}
      AND m.id IN (${entries.map(() => "?").join(", ")})`)
      .all(this.project.id, now(), ...entries.map(entry => entry.id)) as unknown as (IndexMemory & SnapshotEntry)[];
    const byId = new Map(rows.map(row => [row.id, row]));
    return entries.flatMap(({ id, revision }) => {
      const row = byId.get(id);
      return row?.revision === revision ? [row] : [];
    });
  }
  pinned(limit: number): IndexMemory[] {
    return this.db.prepare(`SELECT ${COMPACT} FROM memories m WHERE m.project_id = ? AND m.pinned = 1 AND ${ACTIVE}
      ORDER BY ${PRIORITY} LIMIT ?`).all(this.project.id, now(), limit) as unknown as IndexMemory[];
  }

  search(query: string, limit = 25, filters: SearchFilters = {}): IndexMemory[] {
    const terms = keywords(query);
    if (!terms.length) return [];
    return this.find(terms, limit, filters);
  }

  private find(terms: string[], limit: number, filters: SearchFilters): IndexMemory[] {
    const conditions = ["m.project_id = ?", ACTIVE];
    const bound: (string | number)[] = [this.project.id, now()];
    if (filters.type !== undefined) { conditions.push("m.observation_type = ?"); bound.push(filters.type); }
    if (filters.pinned !== undefined) { conditions.push("m.pinned = ?"); bound.push(Number(filters.pinned)); }
    for (const [value, field] of [[filters.tag, "tags"], [filters.file, "related_files"]] as const) {
      if (value !== undefined) {
        conditions.push(`EXISTS (SELECT 1 FROM json_each(m.${field}) WHERE value = ?${field === "tags" ? " COLLATE NOCASE" : ""})`);
        bound.push(value);
      }
    }
    const where = conditions.join(" AND ");
    if (this.fts) {
      const match = terms.map(term => `"${term}"`).join(" OR ");
      // Count matched spans by field, capped against repetitive long text.
      // Unlike global BM25, other projects cannot alter this row's score.
      const score = INDEXED.map((col, i) => `${WEIGHTS[i]} * min(3, length(highlight(memory_fts, ${i}, char(1), '')) - length(m.${col}))`).join(" + ");
      return this.db.prepare(`SELECT ${COMPACT}, (${score}) AS rank
        FROM memory_fts JOIN memories m ON m.id = memory_fts.rowid WHERE memory_fts MATCH ? AND ${where}
        ORDER BY rank DESC, ${PRIORITY} LIMIT ?`).all(match, ...bound, limit) as unknown as IndexMemory[];
    }
    const score = terms.map(() => INDEXED.map((col, i) => `${WEIGHTS[i]} * (instr(lower(m.${col}), ?) > 0)`).join(" + ")).join(" + ");
    return this.db.prepare(`SELECT ${COMPACT}, (${score}) AS rank FROM memories m WHERE ${where} AND rank > 0
      ORDER BY rank DESC, ${PRIORITY} LIMIT ?`).all(...terms.flatMap(term => INDEXED.map(() => term)), ...bound, limit) as unknown as IndexMemory[];
  }

  related(id: number, limit = 10) {
    const anchor = this.get(id);
    if (!anchor) return undefined;
    type WithSignals = IndexMemory & { stamp: string; tagHits: number; fileHits: number; sessionHit: number };
    const rows = this.db.prepare(`SELECT ${COMPACT}, m.created_at AS stamp,
      (SELECT count(*) FROM json_each(m.tags) a JOIN json_each(?) b ON a.value = b.value COLLATE NOCASE) AS tagHits,
      (SELECT count(*) FROM json_each(m.related_files) a JOIN json_each(?) b ON a.value = b.value) AS fileHits,
      m.source_session = ? AS sessionHit FROM memories m
      WHERE m.project_id = ? AND m.id <> ? AND ${ACTIVE} LIMIT 5000`)
      .all(JSON.stringify(anchor.tags), JSON.stringify(anchor.relatedFiles), anchor.sourceSession, this.project.id, id, now()) as unknown as WithSignals[];
    const concepts = new Set(keywords(`${anchor.key} ${anchor.title} ${anchor.summary}`));
    return rows.flatMap(({ stamp, tagHits, fileHits, sessionHit, ...row }) => {
      const shared = keywords(`${row.key} ${row.title} ${row.summary}`).filter(term => concepts.has(term));
      const links = [...(fileHits ? ["file"] : []), ...(tagHits ? ["tag"] : []), ...(sessionHit ? ["session"] : []),
        ...(shared.length >= 2 ? ["concepts"] : [])];
      if (!links.length) return [];
      const distance = Math.abs(Date.parse(stamp) - Date.parse(anchor.createdAt));
      return [{ ...row, createdAt: stamp, links, score: fileHits * 5 + tagHits * 4 + sessionHit * 2 + Math.min(shared.length, 4), distance }];
    }).sort((a, b) => b.score - a.score || a.distance - b.distance || b.id - a.id).slice(0, limit)
      .map(({ distance: _, score, ...row }) => ({ ...row, rank: score }));
  }

  timeline(id: number, before = 3, after = 3) {
    const anchor = this.get(id);
    if (!anchor) return undefined;
    const related = this.related(id, 5000)!;
    const compare = (a: { createdAt: string; id: number }, b: { createdAt: string; id: number }) =>
      a.createdAt.localeCompare(b.createdAt) || a.id - b.id;
    const dateOrder = related.sort(compare);
    const previous = dateOrder.filter(row => compare(row, anchor) < 0);
    const next = dateOrder.filter(row => compare(row, anchor) > 0);
    const { key, type, title, summary, pinned, updatedAt, createdAt } = anchor;
    return { before: before ? previous.slice(-before) : [], anchor: { id, key, type, title, summary, pinned, updatedAt, createdAt }, after: next.slice(0, after) };
  }

  stats() {
    const counts = this.db.prepare(`SELECT observation_type AS type, count(*) AS count FROM memories WHERE project_id = ?
      AND archived_into IS NULL GROUP BY observation_type ORDER BY observation_type`).all(this.project.id);
    const lastLearned = this.db.prepare("SELECT last_learned_at AS date FROM projects WHERE id = ?").get(this.project.id)?.date;
    const checkpointCount = this.db.prepare("SELECT count(*) AS n FROM checkpoints WHERE project_id = ?").get(this.project.id)?.n;
    const databaseBytes = ["", "-wal"].reduce((sum, suffix) => sum + (statSync(this.path + suffix, { throwIfNoEntry: false })?.size ?? 0), 0);
    const archived = this.db.prepare("SELECT count(*) AS n FROM memories WHERE project_id = ? AND archived_into IS NOT NULL").get(this.project.id)?.n;
    return { counts, lastLearned, checkpointCount, databaseBytes, archived };
  }

  mergedFrom(id: number) {
    return this.db.prepare(`WITH RECURSIVE archived(id) AS (
        SELECT id FROM memories WHERE project_id = ? AND archived_into = ?
        UNION SELECT m.id FROM memories m JOIN archived a ON m.archived_into = a.id WHERE m.project_id = ?
      ) SELECT id FROM archived ORDER BY id LIMIT 100`).all(this.project.id, id, this.project.id).map(row => Number(row.id));
  }

  archiveDuplicates(proposals: ArchiveProposal[]) {
    return transaction(this.db, () => {
      if (proposals.length > 10 || new Set(proposals.map(item => item.redundant.id)).size !== proposals.length) {
        throw new Error("Invalid memory consolidation batch.");
      }
      const update = this.db.prepare(`UPDATE memories SET archived_into = ?, revision = revision + 1
        WHERE project_id = ? AND id = ? AND revision = ?`);
      for (const { canonical, redundant } of proposals) {
        const keep = this.get(canonical.id);
        const archive = this.get(redundant.id);
        if (!keep || !archive || keep.id === archive.id || keep.archivedInto || archive.archivedInto || archive.pinned ||
            keep.revision !== canonical.revision || archive.revision !== redundant.revision || duplicateSignature(keep) !== duplicateSignature(archive)) {
          throw new Error("Memory changed since review; retry consolidation.");
        }
        update.run(keep.id, this.project.id, archive.id, archive.revision);
      }
      return proposals.length;
    });
  }

  plan(candidate: Candidate, id?: number): Plan {
    const byKey = decode(this.db.prepare(`SELECT ${FIELDS} FROM memories m WHERE m.project_id = ? AND m.key = ?`)
      .get(this.project.id, candidate.key));
    const normalized = normalizeContent(candidate.content);
    const stamp = now();
    const duplicates = this.db.prepare(`SELECT ${FIELDS} FROM memories m
      WHERE m.project_id = ? AND m.normalized = ? AND ${ACTIVE} AND m.id != ? ORDER BY ${PRIORITY} LIMIT 25`)
      .all(this.project.id, normalized, stamp, id ?? 0).map(row => decode(row)!);
    const proposed = observation(candidate);
    const same = (other: Memory) => normalizeContent(other.content) === normalized && (
      // A plain remember remains a duplicate of an equivalent stored fact.
      !candidate.type && !candidate.title && !candidate.summary && !candidate.facts?.length && !candidate.tags?.length && !candidate.relatedFiles?.length ||
      JSON.stringify(observation(other)) === JSON.stringify(proposed));
    const duplicate = duplicates.find(same);
    if (id !== undefined) {
      const target = this.get(id);
      if (!target) throw new Error("Memory not found.");
      if (byKey && byKey.id !== id) throw new Error("That memory key is already in use.");
      if (target.expiresAt === candidate.expiresAt && target.category === candidate.category && target.importance === candidate.importance &&
          target.key === candidate.key && same(target)) return { kind: "duplicate", existing: target };
      if (duplicate) return { kind: "duplicate", existing: duplicate };
      return { kind: "update", existing: target };
    }
    if (byKey && !byKey.archivedInto && (!byKey.expiresAt || byKey.expiresAt > stamp) && same(byKey)) {
      return { kind: "duplicate", existing: byKey };
    }
    if (duplicate) return { kind: "duplicate", existing: duplicate };
    if (byKey) return { kind: "update", existing: byKey };
    // Near matches are potential conflicts, never treated as equivalent facts.
    // Keep this deliberately conservative for short commands and facts.
    const words = new Set(keywords(candidate.content));
    if (words.size >= 8) {
      for (const hit of this.search(candidate.content, 20)) {
        const existing = this.get(hit.id);
        if (!existing || existing.type !== proposed.type) continue;
        const other = new Set(keywords(existing.content));
        const shared = [...words].filter(word => other.has(word)).length;
        if (shared >= 8 && shared / (words.size + other.size - shared) >= 0.85) return { kind: "update", existing };
      }
    }
    return { kind: "new" };
  }

  save(candidate: Candidate, source: Source, max: number | null, reviewed: Plan, id?: number) {
    return transaction(this.db, () => this.saveInTransaction(candidate, source, max, reviewed, id));
  }

  private registerProject(date: string) {
    this.db.prepare("INSERT INTO projects(id, root, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(this.project.id, this.project.root, this.project.name, date);
  }

  private saveInTransaction(candidate: Candidate, source: Source, max: number | null, reviewed: Plan, id?: number) {
    const plan = this.plan(candidate, id);
    if (plan.kind === "duplicate" && reviewed.kind !== "update") return { memory: plan.existing, duplicate: true };
    if (plan.kind !== reviewed.kind || (plan.kind === "update" && reviewed.kind === "update" &&
        (plan.existing.id !== reviewed.existing.id || plan.existing.revision !== reviewed.existing.revision))) {
      throw new Error("Memory changed since review; retry the operation.");
    }
    if (plan.kind === "duplicate") return { memory: plan.existing, duplicate: true };
    if (plan.kind === "new" && max !== null && this.count() >= max) throw new Error("Project memory is at capacity. Use /memory to forget an observation or adjust maxMemoriesPerProject.");
    return this.writePlanned(candidate, source, plan, id);
  }

  private writePlanned(candidate: Candidate, source: Source, plan: Exclude<Plan, { kind: "duplicate" }>, id?: number) {
    const date = now();
    const stableKey = id === undefined && plan.kind === "update" ? plan.existing.key : candidate.key;
    const obs = observation(candidate);
    const values = [obs.type, obs.title, obs.summary, JSON.stringify(obs.facts), JSON.stringify(obs.tags), JSON.stringify(obs.relatedFiles), stableKey, candidate.category, candidate.content, normalizeContent(candidate.content),
      candidate.importance, source.type, source.session, source.message ?? null, date,
      candidate.expiresAt, source.type === "automatic" ? null : date, source.evidenceAt ?? null];
    if (plan.kind === "update") {
      if (source.type === "automatic" && !canUpdateAutomatic(plan.existing, candidate)) throw new Error("Automatic learning cannot replace this memory.");
      this.db.prepare(`UPDATE memories SET observation_type = ?, title = ?, summary = ?, facts = ?, tags = ?, related_files = ?, key = ?, category = ?, content = ?, normalized = ?, importance = ?,
        source_type = ?, source_session = ?, source_message = ?, updated_at = ?, expires_at = ?, confirmed_at = ?, evidence_at = ?, archived_into = NULL, revision = revision + 1
        WHERE project_id = ? AND id = ?`).run(...values, this.project.id, plan.existing.id);
      return { memory: this.get(plan.existing.id)!, duplicate: false };
    }
    this.registerProject(date);
    const result = this.db.prepare(`INSERT INTO memories(observation_type, title, summary, facts, tags, related_files, key, category, content, normalized, importance,
      source_type, source_session, source_message, updated_at, expires_at, confirmed_at, evidence_at, project_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...values, this.project.id, date);
    return { memory: this.get(Number(result.lastInsertRowid))!, duplicate: false };
  }

  pin(id: number, pinned: boolean): boolean {
    return transaction(this.db, () => !!this.db.prepare(`UPDATE memories SET pinned = ?, updated_at = ?, revision = revision + 1
      WHERE project_id = ? AND id = ?`).run(Number(pinned), now(), this.project.id, id).changes);
  }

  forget(id: number, revision: number): boolean {
    return transaction(this.db, () => {
      const row = this.get(id);
      if (!row || row.revision !== revision) return false;
      this.db.prepare("DELETE FROM memories WHERE project_id = ? AND id = ?").run(this.project.id, id);
      this.db.prepare(`INSERT INTO memory_forgotten_keys(project_id, key, forgotten_at) VALUES (?, ?, ?)
        ON CONFLICT(project_id, key) DO UPDATE SET forgotten_at = max(forgotten_at, excluded.forgotten_at)`).run(this.project.id, row.key, Date.now());
      return true;
    });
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
