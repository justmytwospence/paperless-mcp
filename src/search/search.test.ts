import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setPublicUrl } from "../api/documentLinks.js";
import { RequestThrottledError } from "../api/requestPolicy.js";
import { fakeEmbedder } from "../test/fakeEmbedder.js";
import { FakePaperless } from "../test/fakePaperless.js";
import { SemanticSearch } from "./search.js";
import { VectorStore } from "./store.js";
import { Syncer } from "./sync.js";

setPublicUrl("https://p.test");

const LONG_BOOK = Array.from({ length: 400 }, (_, i) =>
  i === 390
    ? "Chapter twenty: the Gibbs sampler for hierarchical shrinkage priors."
    : `Filler sentence ${i} about nothing in particular.`
).join(" ");

function setup(opts: { file?: string; model?: string } = {}) {
  const paperless = new FakePaperless();
  paperless.add({ id: 1, title: "Bayesian hierarchical models", content: "Partial pooling of group means with hierarchical priors.", tags: [1], created_date: "2020-05-01" });
  paperless.add({ id: 2, title: "Electricity bill", content: "Your power invoice for March. Amount due.", tags: [2], created_date: "2024-03-01" });
  paperless.add({ id: 3, title: "A long textbook", content: LONG_BOOK, tags: [1], created_date: "2015-01-01" });
  const embedder = fakeEmbedder(opts.model);
  const store = new VectorStore(opts.file ?? ":memory:", embedder.model, embedder.dims);
  const syncer = new Syncer(paperless.api, store, embedder, {
    chunkTokens: 40,
    overlapTokens: 8,
    retryDelayMs: 0,
    log: () => {},
  });
  const search = new SemanticSearch(paperless.api, store, embedder, () => syncer.getStatus());
  return { paperless, embedder, store, syncer, search };
}

test("reconcile indexes every document and reports full coverage", async () => {
  const { syncer, store } = setup();
  await syncer.reconcile();
  const status = syncer.getStatus();
  assert.equal(status.documents_indexed, 3);
  assert.equal(status.documents_total, 3);
  assert.equal(status.last_error, null);
  assert.ok(store.counts().chunks > 20, "the long book is chunked to the end");
});

test("semantic_search ranks by meaning and returns passages with offsets", async () => {
  const { syncer, search, paperless } = setup();
  await syncer.reconcile();
  const res = await search.search({ query: "hierarchical priors partial pooling", hybrid: false });
  assert.equal(res.results[0].id, 1);
  assert.equal(res.results[0].web_url, "https://p.test/documents/1/details");
  assert.deepEqual(res.results[0].matched_by, ["semantic"]);
  assert.equal(res.index.complete, true);

  // A passage deep in a long document is found, and its offset reads it back.
  const deep = await search.search({ query: "Gibbs sampler shrinkage", hybrid: false, limit: 1 });
  const hit = deep.results[0];
  assert.equal(hit.id, 3);
  const passage = hit.passages.find((p) => p.kind === "content")!;
  const content = paperless.docs.get(3)!.content!;
  assert.match(content.slice(passage.offset!, passage.offset! + passage.length!), /Gibbs sampler/);
});

test("filters are applied by Paperless before ranking", async () => {
  const { syncer, search } = setup();
  await syncer.reconcile();
  const res = await search.search({ query: "invoice power march", tag_ids: [1], hybrid: false });
  assert.ok(res.results.every((r) => r.id !== 2));
  const dated = await search.search({ query: "invoice", created_after: "2023-01-01", hybrid: false });
  assert.deepEqual(dated.results.map((r) => r.id), [2]);
});

test("hybrid fuses keyword hits and marks how each document matched", async () => {
  const { syncer, search } = setup();
  await syncer.reconcile();
  const res = await search.search({ query: "invoice" });
  const bill = res.results.find((r) => r.id === 2)!;
  assert.deepEqual(bill.matched_by, ["semantic", "keyword"]);
  assert.equal(bill.keyword_rank, 1);
  assert.equal(res.results[0].id, 2);
});

test("a failed keyword leg reports partial search instead of silently implying hybrid success", async () => {
  const { syncer, paperless, embedder, store } = setup();
  await syncer.reconcile();
  const api = paperless.api;
  const getDocuments = api.getDocuments.bind(api);
  api.getDocuments = (q = "") => q.includes("?query=") ? Promise.reject(new Error("private upstream error")) : getDocuments(q);
  const search = new SemanticSearch(api, store, embedder, () => ({ ...syncer.getStatus(), last_error: "pending index gap" }));
  const result = await search.search({ query: "invoice" });
  assert.ok(result.results.length);
  assert.equal(result.index.complete, false, "counts alone must not hide an index error");
  assert.deepEqual(result.warnings, ["Keyword search unavailable; results use the semantic leg only."]);
  assert.ok(result.results.every((d) => !d.matched_by.includes("keyword")));
  assert.ok(!JSON.stringify(result).includes("private upstream error"));
  store.close();
});

test("indexing does not multiply the HTTP layer's exhausted 429 retries", async () => {
  const { paperless, embedder, store } = setup();
  const api = paperless.api;
  const getDocuments = api.getDocuments.bind(api);
  let throttled = 0;
  api.getDocuments = (q = "") => {
    if (q.includes("id__in=2&")) { throttled++; return Promise.reject(new RequestThrottledError(Date.now() + 1000)); }
    return getDocuments(q);
  };
  const syncer = new Syncer(api, store, embedder, { chunkTokens: 40, overlapTokens: 8, retryDelayMs: 0, log: () => {} });
  await syncer.reconcile();
  assert.equal(throttled, 1);
  assert.equal(syncer.getStatus().documents_indexed, 2);
  assert.match(syncer.getStatus().last_error!, /429/);
  store.close();
});

test("unchanged documents are not re-embedded; a tag change re-embeds only metadata", async () => {
  const { syncer, embedder, paperless } = setup();
  await syncer.reconcile();
  const before = embedder.calls.flat().length;

  paperless.update(3, {}, new Date(Date.now() + 1000).toISOString());
  await syncer.incremental();
  assert.equal(embedder.calls.flat().length, before, "modified bump with same text: no embedding");

  paperless.update(3, { tags: [1, 2] }, new Date(Date.now() + 2000).toISOString());
  await syncer.incremental();
  const embedded = embedder.calls.flat().slice(before);
  assert.ok(embedded.length >= 1 && embedded.length <= 2, `only metadata chunks, got ${embedded.length}`);
  assert.ok(embedded.every((t) => t.includes("Tags:") || !t.includes("Filler")));
});

test("content edits are picked up by the incremental pass", async () => {
  const { syncer, search, paperless } = setup();
  await syncer.reconcile();
  paperless.update(2, { content: "Quarterly dividend statement from the brokerage." }, new Date(Date.now() + 5000).toISOString());
  await syncer.incremental();
  const res = await search.search({ query: "dividend brokerage", hybrid: false, limit: 1 });
  assert.equal(res.results[0].id, 2);
});

test("new notes are indexed by reconcile even though modified did not change", async () => {
  const { syncer, search, paperless } = setup();
  await syncer.reconcile();
  const doc = paperless.docs.get(2)!;
  doc.notes = [{ id: 1, note: "Annotation: compare with the zebrafish experiment.", created: "", user: { id: 1, username: "s" } }];
  await syncer.reconcile();
  const res = await search.search({ query: "zebrafish experiment", hybrid: false });
  const hit = res.results.find((r) => r.id === 2)!;
  assert.ok(hit.similarity! > 0);
  assert.equal(hit.passages[0].kind, "meta");
  assert.match(hit.passages[0].text, /zebrafish/);
});

test("deleted documents leave the index", async () => {
  const { syncer, search, paperless } = setup();
  await syncer.reconcile();
  paperless.docs.delete(2);
  await syncer.reconcile();
  assert.equal(syncer.getStatus().documents_indexed, 2);
  const res = await search.search({ query: "invoice power", hybrid: false });
  assert.ok(res.results.every((r) => r.id !== 2));
});

test("the index survives a restart, and a model change rebuilds it", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pmcp-index-"));
  const file = path.join(dir, "index.db");
  try {
    const a = setup({ file });
    await a.syncer.reconcile();
    a.store.close();

    const b = setup({ file });
    assert.equal(b.store.counts().documents, 3);
    await b.syncer.reconcile();
    assert.equal(b.embedder.calls.length, 0, "nothing re-embedded after restart");
    b.store.close();

    const c = setup({ file, model: "another-model" });
    assert.equal(c.store.counts().documents, 0);
    c.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a document that cannot be fetched is retried, then skipped without stopping the pass", async () => {
  const { syncer, paperless } = setup();
  paperless.failures.set(2, 1); // fails once: the retry succeeds
  paperless.failures.set(3, 99); // keeps failing
  await syncer.reconcile();
  const status = syncer.getStatus();
  assert.equal(status.documents_indexed, 2, "documents 1 and 2 indexed despite 3");
  assert.match(status.last_error!, /1 document\(s\) not indexed.*3 \(terminated\)/);

  await syncer.incremental();
  assert.ok(syncer.getStatus().last_error, "an incremental success does not hide the reconcile gap");

  paperless.failures.delete(3);
  await syncer.reconcile();
  assert.equal(syncer.getStatus().documents_indexed, 3);
  assert.equal(syncer.getStatus().last_error, null);
});

const filler = (tag: string, n: number) =>
  Array.from({ length: n }, (_, i) => `Filler ${tag} sentence ${i} about nothing in particular.`).join(" ");

test("passages carry their section and page when the text can be paged", async () => {
  const { syncer, search, paperless } = setup();
  paperless.add({
    id: 4,
    title: "A paged paper",
    page_count: 3,
    content: `Abstract\n${filler("a", 25)}\n\f2 Methods\nWe draw zebrafish samples with the zebra sampler. ${filler("b", 25)}\n\fReferences\nSmith J (2019) Other work.`,
    tags: [1],
  });
  await syncer.reconcile();
  const res = await search.search({ query: "zebra sampler zebrafish samples", hybrid: false, limit: 1 });
  assert.equal(res.results[0].id, 4);
  const p = res.results[0].passages[0];
  assert.equal(p.section, "2 Methods");
  assert.equal(p.section_kind, "methods");
  assert.equal(p.page, 2);
  assert.equal(p.page_url, "https://p.test/api/documents/4/preview/#page=2");
});

test("without matching form feeds, passages have a section but no page", async () => {
  const { syncer, search, paperless } = setup();
  paperless.add({ id: 4, title: "Unpaged", page_count: 8, content: `Abstract\nzebra sampler text\n${filler("a", 5)}` });
  await syncer.reconcile();
  const res = await search.search({ query: "zebra sampler", hybrid: false, limit: 1 });
  assert.equal(res.results[0].passages[0].page, null);
  assert.equal(res.results[0].passages[0].page_url, null);
  assert.equal(res.results[0].passages[0].section, "Abstract");
});

test("reference-list passages are left out unless asked for", async () => {
  const { syncer, search, paperless } = setup();
  paperless.add({
    id: 4,
    title: "Quokka survey",
    content: `Abstract\nA short survey of other things entirely.\nReferences\nQuokkas of Rottnest quokka habitat quokka counts (2001).`,
  });
  await syncer.reconcile();
  const plain = await search.search({ query: "quokka habitat counts", hybrid: false, rerank: false });
  assert.ok(plain.results.find((r) => r.id === 4)!.passages.every((p) => p.section_kind !== "references"));
  const withRefs = await search.search({ query: "quokka habitat counts", hybrid: false, rerank: false, include_references: true });
  assert.equal(withRefs.results[0].id, 4);
  assert.equal(withRefs.results[0].passages[0].section_kind, "references");
});

test("the cross-encoder decides the order, and rerank: false keeps fusion order", async () => {
  const { syncer, search, paperless, embedder } = setup();
  // Close in meaning to the query, but the second says exactly what was asked.
  paperless.add({ id: 4, title: "Fusion favourite", content: "Notes on sampler convergence. Chains converge sometimes, say sampler people." });
  paperless.add({ id: 5, title: "Cross-encoder favourite", content: "Why do short chains converge so quickly? Short chains converge quickly under sampler warmup." });
  await syncer.reconcile();
  const q = "why do short chains converge quickly";
  const plain = await search.search({ query: q, hybrid: false, rerank: false });
  assert.equal(plain.reranked, false);
  assert.equal(embedder.reranked.length, 0);
  const re = await search.search({ query: q, hybrid: false });
  assert.equal(re.reranked, true);
  assert.equal(re.results[0].id, 5);
  assert.ok(re.results[0].rerank_score! > 0.5);
  assert.ok(re.results[0].passages[0].rerank_score !== null);
  // Candidates were read beyond `limit`, but only `limit` come back.
  const one = await search.search({ query: q, hybrid: false, limit: 1 });
  assert.equal(one.results.length, 1);
  assert.equal(one.results[0].id, 5);
  assert.ok(embedder.reranked.at(-1)!.length > 1);
});

test("a reranker that fails leaves fusion results and a warning", async () => {
  const { syncer, paperless, embedder, store } = setup();
  await syncer.reconcile();
  embedder.rerank = async () => { throw new Error("model gone"); };
  const search = new SemanticSearch(paperless.api, store, embedder, () => syncer.getStatus());
  const res = await search.search({ query: "hierarchical priors partial pooling", hybrid: false });
  assert.equal(res.reranked, false);
  assert.equal(res.results[0].id, 1);
  assert.deepEqual(res.warnings, ["Reranker unavailable; results use fusion ranking."]);
  assert.equal(res.results[0].passages[0].rerank_score, null);
});

test("results carry OpenAlex's retraction flag when the library is enriched", async () => {
  const { syncer, paperless, embedder, store } = setup();
  paperless.customFields.push({ id: 5, name: "Retracted", data_type: "boolean", document_count: 0 });
  paperless.add({ id: 4, title: "Withdrawn study", content: "Quokka habitat counts.", custom_fields: [{ field: 5, value: true }] });
  paperless.add({ id: 5, title: "Sound study", content: "Quokka habitat counts again.", custom_fields: [{ field: 5, value: false }] });
  await syncer.reconcile();
  const search = new SemanticSearch(paperless.api, store, embedder, () => syncer.getStatus(), "Retracted");
  const res = await search.search({ query: "quokka habitat counts", hybrid: false, rerank: false });
  assert.equal(res.results.find((r) => r.id === 4)!.retracted, true);
  assert.equal(res.results.find((r) => r.id === 5)!.retracted, false);
  assert.equal((await new SemanticSearch(paperless.api, store, embedder, () => syncer.getStatus()).search({ query: "quokka", hybrid: false })).results[0].retracted, null);
});
