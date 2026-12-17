import type { MemoryStore } from "./store.ts";

// Snapshot membership is fixed until a session or setting changes. Only IDs
// and revisions are retained; validate them before disclosing the text again.
export class RecentSnapshot {
  private snapshot?: { count: number; entries: ReturnType<MemoryStore["recentSnapshot"]> };

  clear() { this.snapshot = undefined; }

  prepare(store: () => MemoryStore, count: number) {
    if (this.snapshot?.count !== count) {
      this.clear();
      this.snapshot = { count, entries: store().recentSnapshot(count) };
    }
    return this.snapshot.entries;
  }

  rows(store: () => MemoryStore, count: number) {
    const entries = this.prepare(store, count);
    return entries.length ? store().snapshotRows(entries) : [];
  }
}
