-- SQLite schema shipped before structured observations.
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
PRAGMA user_version = 2;
