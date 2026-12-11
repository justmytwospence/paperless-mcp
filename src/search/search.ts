import * as config from "../config.js";
import type { PaperlessAPI } from "../api/PaperlessAPI.js";
import { documentUrl, pageUrl } from "../api/documentLinks.js";
import type { Embedder } from "./embed.js";
import type { ChunkHit, VectorStore } from "./store.js";
import type { SyncStatus } from "./sync.js";

export interface SemanticSearchArgs {
  query: string;
  limit?: number;
  hybrid?: boolean;
  passages_per_document?: number;
  passage_chars?: number;
  tag_ids?: number[];
  correspondent_id?: number;
  document_type_id?: number;
  created_after?: string;
  created_before?: string;
  /** Re-score the best passages with the cross-encoder (default true, when one is loaded). */
  rerank?: boolean;
  /** Also match passages from reference lists (default false). */
  include_references?: boolean;
}

export interface Passage {
  text: string;
  kind: "content" | "meta";
  chunk_no: number;
  /** Character offset in the document content, for get_document_content. */
  offset: number | null;
  length: number | null;
  /** 1-based page, when the document's text could be paged. */
  page: number | null;
  page_url: string | null;
  section: string | null;
  section_kind: string | null;
  similarity: number;
  /** Cross-encoder relevance (0..1) when the passage was re-scored. */
  rerank_score: number | null;
}

export interface SearchResult {
  id: number;
  title: string;
  web_url: string | null;
  created_date?: string;
  correspondent?: string | null;
  document_type?: string | null;
  tags?: string[];
  score: number;
  similarity: number | null;
  keyword_rank: number | null;
  matched_by: Array<"semantic" | "keyword">;
  /** OpenAlex's retraction flag, when the library is enriched and the paper was matched. */
  retracted: boolean | null;
  /** Cross-encoder relevance (0..1) of the document's best passage, when re-scored. */
  rerank_score: number | null;
  passages: Passage[];
}

// Reciprocal rank fusion constant; 60 is the value from the original paper and
// the common default. It flattens the head of each list so neither dominates.
const RRF_K = 60;

function filterQuery(args: SemanticSearchArgs): string | null {
  const q = new URLSearchParams();
  if (args.tag_ids?.length) q.set("tags__id__all", args.tag_ids.join(","));
  if (args.correspondent_id !== undefined) q.set("correspondent__id", String(args.correspondent_id));
  if (args.document_type_id !== undefined) q.set("document_type__id", String(args.document_type_id));
  if (args.created_after) q.set("created__date__gte", args.created_after);
  if (args.created_before) q.set("created__date__lte", args.created_before);
  return q.toString() || null;
}

function trimPassage(hit: ChunkHit, maxChars: number): Omit<Passage, "rerank_score"> {
  const text = hit.text.length > maxChars ? `${hit.text.slice(0, maxChars).trimEnd()} ...` : hit.text;
  return {
    text,
    kind: hit.kind,
    chunk_no: hit.chunk_no,
    offset: hit.start,
    length: hit.start === null || hit.end === null ? null : hit.end - hit.start,
    page: hit.page,
    page_url: pageUrl(hit.doc_id, hit.page),
    section: hit.section,
    section_kind: hit.section_kind,
    similarity: Number(hit.similarity.toFixed(4)),
  };
}

export class SemanticSearch {
  constructor(
    private readonly api: PaperlessAPI,
    private readonly store: VectorStore,
    private readonly embedder: Embedder,
    private readonly status: () => SyncStatus,
    /** Name of the custom field holding OpenAlex's retraction flag, to surface it on results. */
    private readonly retractedField?: string
  ) {}

  async search(args: SemanticSearchArgs) {
    const limit = Math.min(Math.max(args.limit ?? 10, 1), 50);
    const perDoc = Math.min(Math.max(args.passages_per_document ?? 2, 0), 5);
    const passageChars = Math.min(Math.max(args.passage_chars ?? 600, 100), 4000);
    const hybrid = args.hybrid ?? true;
    const filters = filterQuery(args);

    // Filters are Paperless's to evaluate: it knows the tags and dates, and its
    // answer also honours permissions. The vector side then ranks within that set.
    let allowed: number[] | null = null;
    if (filters) {
      const res = await this.api.getDocuments(`?${filters}&fields=id&page_size=100000`);
      allowed = (res.results || []).map((d) => d.id);
    }

    const includeRefs = args.include_references ?? false;
    const keep = (h: ChunkHit) => includeRefs || h.section_kind !== "references";

    const queryVec = await this.embedder.embedQuery(args.query);
    const pool = limit * 16;
    const hits = (
      allowed === null ? this.store.nearest(queryVec, pool) : this.store.nearestWithin(queryVec, allowed, pool)
    ).filter(keep);

    const vectorRank = new Map<number, { rank: number; similarity: number }>();
    for (const h of hits) {
      if (!vectorRank.has(h.doc_id)) {
        vectorRank.set(h.doc_id, { rank: vectorRank.size + 1, similarity: h.similarity });
      }
    }

    const keywordRank = new Map<number, number>();
    const warnings: string[] = [];
    if (hybrid) {
      try {
        const res = await this.api.getDocuments(
          `?query=${encodeURIComponent(args.query)}${filters ? `&${filters}` : ""}&fields=id&page_size=${limit * 2}`
        );
        (res.results || []).forEach((d, i) => keywordRank.set(d.id, i + 1));
      } catch {
        // Preserve useful vector results but disclose the missing keyword leg.
        warnings.push("Keyword search unavailable; results use the semantic leg only.");
      }
    }

    const ids = new Set([...vectorRank.keys(), ...keywordRank.keys()]);
    const fused = [...ids]
      .map((id) => {
        const v = vectorRank.get(id);
        const k = keywordRank.get(id);
        const score = (v ? 1 / (RRF_K + v.rank) : 0) + (k ? 1 / (RRF_K + k) : 0);
        return { id, v, k, score };
      })
      .sort((a, b) => b.score - a.score);

    // With a reranker, more candidates than asked for are read, so a passage the
    // cross-encoder likes can lift its document into the answer.
    const rerank = this.embedder.rerank && args.rerank !== false ? this.embedder.rerank.bind(this.embedder) : undefined;
    const candidates = fused.slice(0, rerank ? Math.max(limit, Math.min(limit * 3, 30)) : limit);

    const top = candidates.map((s) => s.id);
    // Every candidate's chunks by similarity, best first.
    const chunksByDoc = new Map<number, ChunkHit[]>();
    if (top.length) {
      for (const hit of this.store.nearestWithin(queryVec, top, top.length * 50).filter(keep)) {
        const list = chunksByDoc.get(hit.doc_id) ?? [];
        list.push(hit);
        chunksByDoc.set(hit.doc_id, list);
      }
    }

    const details = new Map<number, any>();
    let retractedId: number | undefined;
    if (top.length && this.retractedField) {
      retractedId = ((await this.api.getCustomFields()).results || []).find((f) => f.name === this.retractedField)?.id;
    }
    if (top.length) {
      const [docs, tags, correspondents, types] = await Promise.all([
        this.api.getDocuments(
          `?id__in=${top.join(",")}&fields=id,title,created_date,correspondent,document_type,tags${retractedId === undefined ? "" : ",custom_fields"}&page_size=${top.length}`
        ),
        this.api.getTags(),
        this.api.getCorrespondents(),
        this.api.getDocumentTypes(),
      ]);
      const tagNames = new Map((tags.results || []).map((t) => [t.id, t.name]));
      const corrNames = new Map((correspondents.results || []).map((c) => [c.id, c.name]));
      const typeNames = new Map((types.results || []).map((t) => [t.id, t.name]));
      for (const d of docs.results || []) {
        details.set(d.id, {
          title: d.title,
          created_date: d.created_date,
          correspondent: d.correspondent ? corrNames.get(d.correspondent) ?? null : null,
          document_type: d.document_type ? typeNames.get(d.document_type) ?? null : null,
          tags: (d.tags || []).map((t) => tagNames.get(t) ?? String(t)),
          retracted:
            retractedId === undefined
              ? null
              : (() => {
                  const v = d.custom_fields?.find((c) => c.field === retractedId)?.value;
                  return typeof v === "boolean" ? v : null;
                })(),
        });
      }
    }
    // A document missing from Paperless's answer was deleted (or hidden) since
    // it was indexed: leave it out rather than return a dead link.
    const live = candidates.filter((s) => details.has(s.id));

    // Cross-encoder scores per chunk id (logits), for each candidate's two best chunks.
    const chunkScore = new Map<number, number>();
    let reranked = false;
    if (rerank && live.length) {
      const pairs: ChunkHit[] = [];
      for (const s of live) pairs.push(...(chunksByDoc.get(s.id) ?? []).slice(0, 2));
      const sent = pairs.sort((a, b) => b.similarity - a.similarity).slice(0, config.RERANK_CANDIDATES);
      try {
        const scores = await rerank(
          args.query,
          sent.map((h) => `${details.get(h.doc_id).title}\n${h.section ? `${h.section}\n` : ""}${h.text}`)
        );
        sent.forEach((h, i) => chunkScore.set(h.chunk_id, scores[i]));
        reranked = true;
      } catch {
        warnings.push("Reranker unavailable; results use fusion ranking.");
      }
    }

    const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
    const docRerank = (id: number): number | null => {
      let best: number | null = null;
      for (const h of chunksByDoc.get(id) ?? []) {
        const sc = chunkScore.get(h.chunk_id);
        if (sc !== undefined && (best === null || sc > best)) best = sc;
      }
      return best;
    };
    const ordered = reranked
      ? [...live].sort((a, b) => {
          const ra = docRerank(a.id);
          const rb = docRerank(b.id);
          if (ra !== null && rb !== null) return rb - ra;
          if (ra !== null) return -1;
          if (rb !== null) return 1;
          return b.score - a.score;
        })
      : live;

    const results: SearchResult[] = ordered.slice(0, limit).map((s) => {
      const chunks = chunksByDoc.get(s.id) ?? [];
      // Scored passages first (best by the cross-encoder), then the nearest of the rest.
      const picked = [...chunks]
        .sort((a, b) => {
          const sa = chunkScore.get(a.chunk_id);
          const sb = chunkScore.get(b.chunk_id);
          if (sa !== undefined && sb !== undefined) return sb - sa;
          if (sa !== undefined) return -1;
          if (sb !== undefined) return 1;
          return b.similarity - a.similarity;
        })
        .slice(0, perDoc)
        .map((h) => {
          const sc = chunkScore.get(h.chunk_id);
          return { ...trimPassage(h, passageChars), rerank_score: sc === undefined ? null : Number(sigmoid(sc).toFixed(4)) };
        });
      const best = docRerank(s.id);
      return {
        id: s.id,
        ...details.get(s.id),
        web_url: documentUrl(s.id),
        score: Number(s.score.toFixed(5)),
        similarity: s.v ? Number(s.v.similarity.toFixed(4)) : null,
        keyword_rank: s.k ?? null,
        matched_by: [...(s.v ? ["semantic" as const] : []), ...(s.k ? ["keyword" as const] : [])],
        rerank_score: best === null ? null : Number(sigmoid(best).toFixed(4)),
        passages: perDoc > 0 ? picked : [],
      };
    });

    const st = this.status();
    return {
      query: args.query,
      results,
      reranked,
      warnings,
      index: {
        documents_indexed: st.documents_indexed,
        documents_total: st.documents_total,
        syncing: st.syncing,
        complete: st.documents_total !== null && st.documents_indexed >= st.documents_total && !st.last_error,
        last_error: st.last_error,
      },
    };
  }
}
