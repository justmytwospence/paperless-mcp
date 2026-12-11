import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { VectorStore } from "./store.js";

test("an index written by an older schema is started over", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pmcp-store-"));
  const file = path.join(dir, "index.db");
  try {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('identity', '1:m:4');");
    db.close();
    const store = new VectorStore(file, "m", 4);
    assert.equal(store.getMeta("identity"), "2:m:4");
    assert.equal(store.counts().documents, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enrichment records round-trip and stale ones come back oldest first", () => {
  const store = new VectorStore(":memory:", "m", 4);
  store.setEnrichment({ doc_id: 1, status: "enriched", openalex_id: "W1", checked_at: "2026-01-03T00:00:00Z" });
  store.setEnrichment({ doc_id: 2, status: "no_doi", openalex_id: null, checked_at: "2026-01-01T00:00:00Z" });
  store.setEnrichment({ doc_id: 3, status: "error", openalex_id: null, checked_at: "2026-01-02T00:00:00Z" });
  assert.deepEqual(store.getEnrichment(1), { doc_id: 1, status: "enriched", openalex_id: "W1", checked_at: "2026-01-03T00:00:00Z" });
  assert.deepEqual(store.staleEnrichments("2026-01-10T00:00:00Z", 2), [2, 3]);
  assert.deepEqual(store.staleEnrichments("2026-01-02T12:00:00Z", 10), [2, 3]);
  store.setEnrichment({ doc_id: 2, status: "enriched", openalex_id: "W2", checked_at: "2026-01-09T00:00:00Z" });
  assert.equal(store.getEnrichment(2)!.openalex_id, "W2");
  store.removeDocument(2);
  assert.equal(store.getEnrichment(2), undefined);
  store.close();
});
