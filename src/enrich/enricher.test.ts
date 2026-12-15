import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenAlexConfig } from "../libraries.js";
import { fakeEmbedder } from "../test/fakeEmbedder.js";
import { FakePaperless } from "../test/fakePaperless.js";
import { VectorStore } from "../search/store.js";
import { Syncer } from "../search/sync.js";
import { Enricher } from "./enricher.js";
import { abstractText, bareDoi, doiCandidates, formatAuthors, OpenAlexClient, titlesMatch } from "./openalex.js";

const cfg: OpenAlexConfig = {
  doiField: "DOI", authorsField: "Authors", journalField: "Journal", yearField: "Year",
  openalexField: "OpenAlex", retractedField: "Retracted",
  abstractField: "Abstract", reviewTag: "metadata-check", refreshDays: 30,
};

const TITLE = "Assessing the convergence of nested R-hat when running many short chains";
const work = (over: Record<string, unknown> = {}) => ({
  id: "https://openalex.org/W9",
  doi: "https://doi.org/10.1/abc",
  title: TITLE,
  publication_year: 2024,
  authorships: [{ author: { display_name: "Charles Margossian" } }, { author: { display_name: "Matthew Hoffman" } }],
  primary_location: { source: { display_name: "Bayesian Analysis" } },
  cited_by_count: 12,
  is_retracted: false,
  abstract_inverted_index: { We: [0], study: [1], chains: [2] },
  ...over,
});

function setup(opts: { doi?: string | null; apiKey?: string; content?: string; createTags?: boolean; route?: (url: string) => Response | undefined } = {}) {
  const paperless = new FakePaperless();
  paperless.customFields = [
    { id: 1, name: "Authors", data_type: "string", document_count: 0 },
    { id: 2, name: "DOI", data_type: "url", document_count: 0 },
    { id: 3, name: "Journal", data_type: "string", document_count: 0 },
    { id: 4, name: "Year", data_type: "string", document_count: 0 },
  ];
  const doi = opts.doi === undefined ? "https://doi.org/10.1/abc" : opts.doi;
  paperless.add({ id: 1, title: TITLE, content: opts.content ?? "Nested R-hat for many short chains.", custom_fields: doi ? [{ field: 2, value: doi }] : [] });
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    return opts.route?.(String(url)) ?? new Response(JSON.stringify(work()), { status: 200 });
  }) as typeof fetch;
  const store = new VectorStore(":memory:", "fake", 64);
  const client = new OpenAlexClient(opts.apiKey ?? "", fetchImpl);
  let now = Date.parse("2026-06-01T00:00:00Z");
  const enricher = new Enricher(paperless.api, store, client, cfg, {
    canSearch: Boolean(opts.apiKey), createTags: opts.createTags, log: () => {}, now: () => now,
  });
  return { paperless, store, urls, enricher, advance: (days: number) => (now += days * 86_400_000) };
}

test("a confirmed DOI writes OpenAlex's stable fields in one edit, and no citation count", async () => {
  const { paperless, enricher, store } = setup();
  await enricher.ensureSetup();
  assert.deepEqual(paperless.customFields.map((f) => [f.name, f.data_type]).slice(4), [
    ["OpenAlex", "url"], ["Retracted", "boolean"], ["Abstract", "longtext"],
  ]);
  assert.ok(paperless.tags.some((t) => t.name === "metadata-check"));
  const out = await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.equal(paperless.bulkEdits.length, 1);
  assert.equal(paperless.bulkEdits[0].method, "modify_custom_fields");
  const written = paperless.bulkEdits[0].parameters.add_custom_fields;
  const id = (name: string) => String(paperless.customFields.find((f) => f.name === name)!.id);
  assert.deepEqual(written, {
    [id("OpenAlex")]: "https://openalex.org/W9", [id("Retracted")]: false,
    [id("Abstract")]: "We study chains", [id("Authors")]: "Charles Margossian, Matthew Hoffman",
    [id("Journal")]: "Bayesian Analysis", [id("Year")]: "2024",
  });
  assert.equal(out.custom_fields.find((c) => c.field === Number(id("Retracted")))!.value, false);
  assert.equal(store.getEnrichment(1)!.status, "enriched");
  assert.equal(store.getEnrichment(1)!.openalex_id, "https://openalex.org/W9");
});

test("a DOI that resolves to another title only tags the document", async () => {
  const { paperless, enricher, store } = setup({
    route: () => new Response(JSON.stringify(work({ title: "A completely different paper about fish" })), { status: 200 }),
  });
  await enricher.ensureSetup();
  const out = await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.deepEqual(paperless.bulkEdits.map((e) => e.method), ["add_tag"]);
  const tag = paperless.tags.find((t) => t.name === "metadata-check")!;
  assert.equal(paperless.bulkEdits[0].parameters.tag, tag.id);
  assert.ok(out.tags.includes(tag.id));
  assert.equal(store.getEnrichment(1)!.status, "title_mismatch");
});

test("with create_tags off, a missing review tag is neither created nor applied", async () => {
  const { paperless, enricher, store } = setup({
    createTags: false,
    route: () => new Response(JSON.stringify(work({ title: "A completely different paper about fish" })), { status: 200 }),
  });
  await enricher.ensureSetup();
  assert.ok(!paperless.tags.some((t) => t.name === "metadata-check"));
  const out = await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.equal(paperless.bulkEdits.length, 0);
  assert.deepEqual(out.tags, paperless.docs.get(1)!.tags);
  assert.equal(store.getEnrichment(1)!.status, "title_mismatch");
});

test("without a DOI and a key there is nothing to look up", async () => {
  const { paperless, enricher, store, urls } = setup({ doi: null });
  await enricher.ensureSetup();
  await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.equal(urls.length, 0);
  assert.equal(store.getEnrichment(1)!.status, "no_doi");
});

test("with a key, a missing DOI is found by an exact title search and filled in", async () => {
  const { paperless, enricher, urls } = setup({
    doi: null,
    apiKey: "k",
    route: (u) => new Response(JSON.stringify({ results: [work({ title: "Something else" }), work()] }), { status: 200 }),
  });
  await enricher.ensureSetup();
  await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.match(urls[0], /\/works\?search=Assessing/);
  assert.doesNotMatch(urls[0], /filter=publication_year/, "no year known, so no year filter");
  assert.equal(paperless.bulkEdits[0].parameters.add_custom_fields["2"], "https://doi.org/10.1/abc");
});

test("a second look within the refresh interval makes no request; after it, one", async () => {
  const { paperless, enricher, urls, advance } = setup();
  await enricher.ensureSetup();
  await enricher.maybeEnrich(paperless.docs.get(1)!);
  const n = urls.length;
  advance(10);
  await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.equal(urls.length, n);
  advance(25);
  assert.deepEqual(enricher.dueIds(10), [1]);
  await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.equal(urls.length, n + 1);
  assert.equal(paperless.bulkEdits.length, 1, "nothing changed, nothing written");
});

test("an OpenAlex failure is recorded and indexing goes on", async () => {
  const { paperless, store, urls, enricher, advance } = setup({ route: () => new Response("no", { status: 500 }) });
  const syncer = new Syncer(paperless.api, store, fakeEmbedder(), { chunkTokens: 40, overlapTokens: 8, retryDelayMs: 0, log: () => {}, enricher });
  await syncer.reconcile();
  assert.equal(syncer.getStatus().documents_indexed, 1);
  assert.equal(store.getEnrichment(1)!.status, "error");
  assert.equal(paperless.bulkEdits.length, 0);
  const n = urls.length;
  advance(2);
  assert.deepEqual(enricher.dueIds(10), [1], "failures are retried after a day");
  await syncer.reconcile();
  assert.ok(urls.length > n);
});

test("indexing enriches once and indexes what was written", async () => {
  const { paperless, store, urls, enricher } = setup();
  const embedder = fakeEmbedder();
  const syncer = new Syncer(paperless.api, store, embedder, { chunkTokens: 40, overlapTokens: 8, retryDelayMs: 0, log: () => {}, enricher });
  await syncer.reconcile();
  await syncer.incremental();
  await syncer.reconcile();
  assert.equal(paperless.bulkEdits.length, 1);
  assert.equal(urls.length, 1);
  const meta = embedder.calls.flat().find((t) => t.includes("Title:"))!;
  assert.match(meta, /Abstract: We study chains/);
  assert.doesNotMatch(meta, /Cited by/);
});

test("setup refuses fields of the wrong type or missing ones", async () => {
  const a = setup();
  a.paperless.customFields.push({ id: 9, name: "Retracted", data_type: "string", document_count: 0 });
  await a.enricher.ensureSetup();
  const out = await a.enricher.maybeEnrich(a.paperless.docs.get(1)!);
  assert.equal(out, a.paperless.docs.get(1)!);
  assert.equal(a.urls.length, 0);
  const b = setup();
  b.paperless.customFields = b.paperless.customFields.filter((f) => f.name !== "Journal");
  await b.enricher.ensureSetup();
  await b.enricher.maybeEnrich(b.paperless.docs.get(1)!);
  assert.equal(b.urls.length, 0);
});

test("helpers: authors fit 128 characters, titles and abstracts normalise", () => {
  const names = Array.from({ length: 30 }, (_, i) => `Author Number${i}`);
  const out = formatAuthors(names);
  assert.ok(out.length <= 128 && out.endsWith(", et al."), out);
  assert.equal(formatAuthors(["A B", "C D"]), "A B, C D");
  assert.equal(bareDoi("https://doi.org/10.1/ABC"), "10.1/abc");
  assert.equal(bareDoi("doi: 10.1/ABC"), "10.1/abc");
  assert.ok(titlesMatch("Bayes Factors", "Bayes factors."));
  assert.ok(titlesMatch("Bayesian workflow for disease transmission modeling", "Bayesian workflow for disease transmission modeling in Stan"));
  assert.ok(!titlesMatch("Fish", "Birds"));
  // Real cases: reworded titles and preprint/published versions are the same work.
  assert.ok(titlesMatch("Harness2: Recursive Agent Harnessing for an Open World", "Harness^2: Recursive Agent Harnessing for an Open World"));
  assert.ok(titlesMatch("Understanding P-Values and Statistical Practice", "Commentary: P Values and Statistical Practice"));
  assert.ok(titlesMatch(
    "Heart Rate Variability with Photoplethysmography in 8 Million Individuals: Results and Scaling Relations with Age, Gender, a…",
    "Heart rate variability with photoplethysmography in 8 million individuals: a cross-sectional study"
  ));
  assert.ok(titlesMatch(
    "Determining the Efficacy, Feasibility, and Impact of Storage Conditions on At-Home Blood Collection Kits for Proteomic Studies",
    "Pilot Study to Determine the Efficacy, Feasibility, and Impact of Storage Conditions on At- Home Blood Collection Kits for Proteomic Studies"
  ));
  // A different chapter of the same book is not.
  assert.ok(!titlesMatch("Existential Risk from Power-Seeking AI", "What Would a Longtermist Society Look Like?"));
  assert.ok(!titlesMatch("Deep learning", "Deep learning for climate"), "two-word titles need a near-exact match");
  assert.equal(abstractText({ b: [1], a: [0], c: [2] }), "a b c");
  assert.equal(abstractText(null), null);
});

test("a DOI printed in the paper is used when its title matches, and filled in", async () => {
  const { paperless, enricher, store, urls } = setup({
    doi: null,
    content: "Bayesian Analysis (2024) DOI: 10.1234/ABC.\nWe cite 10.9999/other here.\nReferences\n10.5555/cited",
  });
  await enricher.ensureSetup();
  await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.match(urls[0], /\/works\/doi:10\.1234\/abc\?/);
  assert.equal(urls.length, 1, "the first candidate matched; no further lookups");
  assert.equal(paperless.bulkEdits[0].parameters.add_custom_fields["2"], "https://doi.org/10.1/abc");
  assert.equal(store.getEnrichment(1)!.status, "enriched");
});

test("a printed DOI of another paper is skipped without tagging anything", async () => {
  const { paperless, enricher, store, urls } = setup({
    doi: null,
    content: "As shown by 10.9999/other, chains converge.",
    route: () => new Response(JSON.stringify(work({ title: "A completely different paper about fish" })), { status: 200 }),
  });
  await enricher.ensureSetup();
  await enricher.maybeEnrich(paperless.docs.get(1)!);
  assert.equal(urls.length, 1);
  assert.equal(paperless.bulkEdits.length, 0, "no tag: the candidate was our guess, not the document's data");
  assert.equal(store.getEnrichment(1)!.status, "no_doi");
});

test("doiCandidates reads the front matter, not the reference list", () => {
  assert.deepEqual(
    doiCandidates("Title\nhttps://doi.org/10.1093/ABC.003.0025.\narXiv:2206.13353v2 [cs.CY]\n(see 10.1234/x),\n1 Introduction\nReferences\n10.2222/cited"),
    ["10.1093/abc.003.0025", "10.1234/x", "10.48550/arxiv.2206.13353"]
  );
  assert.deepEqual(doiCandidates("Body.\nBibliography\n10.2222/cited"), []);
  assert.deepEqual(doiCandidates("x ".repeat(8000) + "10.3333/late"), [], "beyond the first 15,000 characters");
  assert.equal(doiCandidates("10.1234/a 10.1234/b 10.1234/c 10.1234/d").length, 3);
});
