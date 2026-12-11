import assert from "node:assert/strict";
import { test } from "node:test";
import { setPublicUrl } from "../api/documentLinks.js";
import type { OpenAlexConfig } from "../libraries.js";
import { FakePaperless } from "../test/fakePaperless.js";
import { CitationService } from "./citations.js";
import { OpenAlexClient } from "./openalex.js";

setPublicUrl("https://p.test");

const cfg = { openalexField: "OpenAlex" } as OpenAlexConfig;
const W = (n: number) => `https://openalex.org/W${n}`;

// Library: doc 1 = W1 (cites W2, W50, W51), doc 2 = W2 (cites W50), doc 3 has no OpenAlex id.
function setup() {
  const paperless = new FakePaperless();
  paperless.customFields = [{ id: 7, name: "OpenAlex", data_type: "url", document_count: 0 }];
  paperless.add({ id: 1, title: "Paper one", custom_fields: [{ field: 7, value: W(1) }] });
  paperless.add({ id: 2, title: "Paper two", custom_fields: [{ field: 7, value: W(2) }] });
  paperless.add({ id: 3, title: "Paper three" });
  const works: Record<string, any> = {
    W1: { id: W(1), cited_by_count: 5, referenced_works: [W(2), W(50), W(51)] },
    W2: { id: W(2), cited_by_count: 9, referenced_works: [W(50)] },
    W50: { id: W(50), title: "Classic", publication_year: 1999, doi: "https://doi.org/10.1/classic", cited_by_count: 9000, open_access: { oa_url: "https://oa/classic.pdf" } },
    W51: { id: W(51), title: "Minor", publication_year: 2010, doi: null, cited_by_count: 3, open_access: { oa_url: null } },
  };
  const urls: string[] = [];
  const fetchImpl = (async (u: string) => {
    urls.push(String(u));
    const url = new URL(String(u));
    const single = /^\/works\/(W\d+)$/.exec(url.pathname);
    if (single) return new Response(JSON.stringify(works[single[1]]), { status: 200 });
    const ids = url.searchParams.get("filter")!.replace("openalex:", "").split("|");
    return new Response(JSON.stringify({ results: ids.map((i) => works[i]).filter(Boolean) }), { status: 200 });
  }) as typeof fetch;
  const service = new CitationService(paperless.api, new OpenAlexClient("", fetchImpl), cfg);
  return { service, urls };
}

test("citations split a paper's references by whether the library has them", async () => {
  const { service } = setup();
  const one = await service.citations(1);
  assert.equal(one.cited_by_count, 5);
  assert.deepEqual(one.references_in_library, [{ id: 2, title: "Paper two", web_url: "https://p.test/documents/2/details" }]);
  assert.deepEqual(one.references_missing.map((r) => [r.openalex_id, r.cited_by_count, r.oa_url]), [
    [W(50), 9000, "https://oa/classic.pdf"], [W(51), 3, null],
  ]);
  assert.deepEqual(one.cited_by_in_library, []);
  const two = await service.citations(2);
  assert.deepEqual(two.cited_by_in_library.map((d) => d.id), [1]);
  assert.equal((await service.citations(1, 1)).references_missing.length, 1);
});

test("a document without an OpenAlex id says why", async () => {
  const { service } = setup();
  await assert.rejects(service.citations(3), /no OpenAlex id yet/);
});

test("gaps list what the library cites most and does not hold", async () => {
  const { service, urls } = setup();
  const g = await service.gaps(10, 1);
  assert.deepEqual(g.coverage, { documents_with_openalex: 2, documents_in_library: 3 });
  assert.deepEqual(g.gaps.map((x) => [x.openalex_id, x.cited_by_library.map((d) => d.id)]), [
    [W(50), [1, 2]], [W(51), [1]],
  ]);
  assert.equal(g.gaps[0].doi, "https://doi.org/10.1/classic");
  const strict = await service.gaps(10, 2);
  assert.deepEqual(strict.gaps.map((x) => x.openalex_id), [W(50)]);
  // The library side is built once.
  assert.equal(urls.filter((u) => u.includes("referenced_works") && !u.includes("W1?")).length, 1);
});
