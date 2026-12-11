// Citation questions answered from OpenAlex's reference lists, set against what the
// library holds. The library's side (which papers are here, and what they cite) is
// built once and kept for a few hours: it costs a request per hundred papers.

import type { PaperlessAPI } from "../api/PaperlessAPI.js";
import { documentUrl } from "../api/documentLinks.js";
import type { OpenAlexConfig } from "../libraries.js";
import { type OpenAlexClient, type OpenAlexWork, shortId } from "./openalex.js";

interface Graph {
  /** OpenAlex id (W...) -> the library document. */
  byWork: Map<string, { id: number; title: string }>;
  /** Library document id -> the document, for every document in the library. */
  byId: Map<number, { id: number; title: string }>;
  /** Library document id -> its OpenAlex id. */
  byDoc: Map<number, string>;
  /** Library document id -> the OpenAlex ids it cites. */
  refs: Map<number, string[]>;
}

const DETAIL_SELECT = "id,title,publication_year,doi,cited_by_count,open_access";
const MAX_MISSING_LOOKUP = 300;

const doc = (d: { id: number; title: string }) => ({ id: d.id, title: d.title, web_url: documentUrl(d.id) });

function outside(w: OpenAlexWork) {
  return {
    openalex_id: w.id,
    title: w.title ?? null,
    year: w.publication_year ?? null,
    doi: w.doi ?? null,
    cited_by_count: w.cited_by_count ?? null,
    oa_url: w.open_access?.oa_url ?? null,
  };
}

export class CitationService {
  private graph?: { at: number; value: Promise<Graph> };

  constructor(
    private readonly api: PaperlessAPI,
    private readonly client: OpenAlexClient,
    private readonly cfg: OpenAlexConfig,
    private readonly ttlMs = 6 * 3_600_000,
    private readonly now: () => number = Date.now
  ) {}

  private libraryGraph(): Promise<Graph> {
    if (this.graph && this.now() - this.graph.at < this.ttlMs) return this.graph.value;
    const value = this.build();
    this.graph = { at: this.now(), value };
    value.catch(() => {
      if (this.graph?.value === value) this.graph = undefined;
    });
    return value;
  }

  private async build(): Promise<Graph> {
    const fields = (await this.api.getCustomFields()).results || [];
    const field = fields.find((f) => f.name === this.cfg.openalexField);
    const byWork = new Map<string, { id: number; title: string }>();
    const byDoc = new Map<number, string>();
    const byId = new Map<number, { id: number; title: string }>();
    const refs = new Map<number, string[]>();
    if (!field) return { byWork, byId, byDoc, refs };
    const res = await this.api.getDocuments("?fields=id,title,custom_fields&page_size=100000");
    for (const d of res.results || []) {
      byId.set(d.id, { id: d.id, title: d.title });
      const v = d.custom_fields?.find((c) => c.field === field.id)?.value;
      if (typeof v !== "string" || !v) continue;
      const wid = shortId(v);
      byWork.set(wid, { id: d.id, title: d.title });
      byDoc.set(d.id, wid);
    }
    for (const w of await this.client.worksByIds([...byWork.keys()], "id,referenced_works")) {
      const owner = byWork.get(shortId(w.id));
      if (owner) refs.set(owner.id, (w.referenced_works ?? []).map(shortId));
    }
    return { byWork, byId, byDoc, refs };
  }

  /** What a library paper cites and what cites it, split by whether the library has them. */
  async citations(id: number, limit = 50) {
    const g = await this.libraryGraph();
    const wid = g.byDoc.get(id);
    if (!wid) {
      throw new Error(
        `Document ${id} has no OpenAlex id yet (it is added when the document is indexed, if its DOI resolves).`
      );
    }
    const work = await this.client.getWork(wid);
    const cited = (work?.referenced_works ?? g.refs.get(id) ?? []).map(shortId);
    const inLibrary = cited.filter((w) => g.byWork.has(w));
    const missingIds = cited.filter((w) => !g.byWork.has(w)).slice(0, MAX_MISSING_LOOKUP);
    const missing = (await this.client.worksByIds(missingIds, DETAIL_SELECT))
      .map(outside)
      .sort((a, b) => (b.cited_by_count ?? 0) - (a.cited_by_count ?? 0))
      .slice(0, limit);
    const citedBy = [...g.refs.entries()].filter(([, r]) => r.includes(wid)).map(([d]) => d);
    return {
      id,
      openalex_id: wid,
      cited_by_count: work?.cited_by_count ?? null,
      references_in_library: inLibrary.map((w) => doc(g.byWork.get(w)!)),
      references_missing: missing,
      cited_by_in_library: citedBy.map((d) => doc(g.byId.get(d)!)),
    };
  }

  /** Works the library's papers cite most that the library does not have. */
  async gaps(limit = 20, minCiting = 2) {
    const g = await this.libraryGraph();
    const counts = new Map<string, number[]>();
    for (const [docId, refs] of g.refs) {
      for (const w of new Set(refs)) {
        if (g.byWork.has(w)) continue;
        const list = counts.get(w) ?? [];
        list.push(docId);
        counts.set(w, list);
      }
    }
    const top = [...counts.entries()]
      .filter(([, d]) => d.length >= minCiting)
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .slice(0, limit);
    const details = new Map((await this.client.worksByIds(top.map(([w]) => w), DETAIL_SELECT)).map((w) => [shortId(w.id), w]));
    return {
      coverage: { documents_with_openalex: g.byDoc.size, documents_in_library: g.byId.size },
      gaps: top
        .map(([w, docs]) => ({
          ...outside(details.get(w) ?? { id: w }),
          cited_by_library: docs.map((d) => doc(g.byId.get(d)!)),
        }))
        .sort((a, b) => b.cited_by_library.length - a.cited_by_library.length || (b.cited_by_count ?? 0) - (a.cited_by_count ?? 0)),
    };
  }
}
