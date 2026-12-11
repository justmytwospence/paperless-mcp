import { chunkText } from "./chunk.js";
import { pageAt, pageStarts } from "./pages.js";
import { detectHeadings, sectionAt } from "./sections.js";
import type { StoredChunk } from "./store.js";

/** What indexing one document needs from the model: its changed parts, chunked and embedded. */
export interface PrepareInput {
  title: string;
  /** The metadata text (with notes), or null when it did not change. */
  meta: string | null;
  /** The document content, or null when it did not change. */
  content: string | null;
  chunkTokens: number;
  overlapTokens: number;
  /** Paperless's page count; with it, content chunks get page numbers when the text can be paged. */
  pageCount?: number | null;
  batchSize?: number;
}

/** The two model operations chunking and embedding need, run where the model lives. */
export interface TokenEmbedder {
  embedDocuments(texts: string[]): Promise<Float32Array[]>;
  countTokens(text: string): number;
}

/**
 * Chunks a document's changed parts and embeds every chunk. This is the CPU-heavy
 * half of indexing (tokenizing a book takes seconds), so in production it runs in
 * the embedding worker, off the thread that answers requests.
 */
export async function prepareChunks(input: PrepareInput, model: TokenEmbedder): Promise<StoredChunk[]> {
  const count = (t: string) => model.countTokens(t);
  const titlePrefix = `${input.title}\n\n`;
  // 32 tokens are kept back for the section line embedded with each chunk.
  const budget = Math.max(64, input.chunkTokens - count(titlePrefix) - 32);
  const chunks: Array<Omit<StoredChunk, "embedding"> & { embedText: string }> = [];

  if (input.meta !== null) {
    chunkText(input.meta, {
      maxTokens: input.chunkTokens,
      overlapTokens: input.overlapTokens,
      countTokens: count,
    }).forEach((c, i) =>
      chunks.push({
        chunk_no: -(i + 1),
        kind: "meta",
        start: null,
        end: null,
        text: c.text,
        page: null,
        section: null,
        section_kind: null,
        embedText: i === 0 ? c.text : titlePrefix + c.text,
      })
    );
  }
  if (input.content !== null) {
    const content = input.content;
    const headings = detectHeadings(content);
    const starts = pageStarts(content, input.pageCount);
    // Chunks never cross a heading, so each carries exactly one section label.
    const cuts = [...new Set([0, ...headings.map((h) => h.offset).filter((o) => o > 0), content.length])];
    let chunkNo = 0;
    for (let k = 0; k + 1 < cuts.length; k++) {
      const base = cuts[k];
      for (const c of chunkText(content.slice(base, cuts[k + 1]), {
        maxTokens: budget,
        overlapTokens: input.overlapTokens,
        countTokens: count,
      })) {
        const start = base + c.start;
        const { section, kind } = sectionAt(headings, start);
        chunks.push({
          chunk_no: chunkNo++,
          kind: "content",
          start,
          end: base + c.end,
          text: c.text,
          page: pageAt(starts, start),
          section,
          section_kind: kind,
          embedText: section ? `${input.title}\n${section}\n\n${c.text}` : titlePrefix + c.text,
        });
      }
    }
  }

  const batch = input.batchSize ?? 8;
  const stored: StoredChunk[] = [];
  for (let i = 0; i < chunks.length; i += batch) {
    const slice = chunks.slice(i, i + batch);
    const vectors = await model.embedDocuments(slice.map((c) => c.embedText));
    slice.forEach(({ embedText: _e, ...c }, j) => stored.push({ ...c, embedding: vectors[j] }));
  }
  return stored;
}
