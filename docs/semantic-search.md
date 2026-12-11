# Semantic search

`semantic_search` answers "which documents are about this?" for questions whose answer
does not share your words: "papers on borrowing strength across groups" finds work on
hierarchical models, "the warranty for the dishwasher" finds a scan titled with a model
number.

## What gets indexed

For every document the server can see (in its library):

- **Content chunks**: the OCR text, split into chunks of about 480 model tokens at
  sentence and paragraph boundaries, with 64 tokens of overlap. There is no cap per
  document: a 900-page book is covered to its last page. Each chunk is embedded with the
  document title in front of it, so passages keep their context.
- **Sections and pages**: headings found in the OCR text (numbered headings and the usual
  Abstract, Methods, References...) split the text, so a chunk never crosses one. Each
  chunk is embedded with its section after the title, and results report `section` and
  `section_kind`. When the text's page breaks add up to Paperless's page count, chunks also
  carry `page` and a `page_url` that opens the PDF at that page; otherwise `page` is null
  (many papers have no usable breaks) and `get_document_page` finds a page from an offset by
  reading the PDF itself.
- **A metadata chunk**: title, correspondent, type, tags, date and custom fields, followed
  by the document's notes. Notes you or your agents leave become searchable.

The model is [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5) (384
dimensions, English), run through ONNX on the CPU. Queries get bge's retrieval
instruction prefix; passages do not, as the model was trained. Vectors are stored in
SQLite with [sqlite-vec](https://github.com/asg017/sqlite-vec), one file per library.

## How a query is answered

1. The query is embedded, and the nearest chunks are found by cosine similarity.
2. In parallel, Paperless's own full-text search runs the same query.
3. The two rankings are combined by reciprocal rank fusion (`hybrid: true`, the default),
   so a document that matches exact words and meaning ranks first, and one that only
   matches either still appears. `hybrid: false` ranks by meaning alone.
4. Filters (`tag_ids`, `correspondent_id`, `document_type_id`, `created_after`,
   `created_before`) are evaluated by Paperless first, then ranking happens within that set.
5. The best candidates' top passages are re-scored by a local cross-encoder, which reads
   the query and passage together and orders them far better than comparing embeddings.
   Documents are then ordered by their best passage (`rerank_score`, 0 to 1), and the
   answer reports `reranked: true`. `rerank: false` skips this step; if the model cannot
   run, a `warnings` entry says the fusion order was used. Passages from reference lists
   are left out of ranking and passages unless `include_references` is true.
6. Each document comes back with its best passages (`passages_per_document`, default 2,
   truncated to `passage_chars`, default 600). A content passage carries its `offset` and
   `length` in the document text, so the agent can read around it with
   `get_document_content(id, offset, max_chars)`.

Every response ends with the index's coverage:

```json
"index": { "documents_indexed": 812, "documents_total": 1027, "syncing": true,
           "complete": false, "last_error": null }
```

The agent can see whether indexing is incomplete, but coverage does not prove that a
missing document is absent: the snapshot can be stale or permissions can have changed.
`paperless://library/index-status` exposes this library's cached status without an
upstream request, search, model load or wait. A failed keyword leg returns a `warnings`
entry while preserving available semantic results, rather than silently implying full
hybrid coverage.

## Keeping in sync

- **Incremental pass** (every `PAPERLESS_MCP_SYNC_INTERVAL_MINUTES`, default 10): reads the
  documents modified since the last pass and re-indexes them.
- **Reconcile pass** (at startup, then every `PAPERLESS_MCP_RECONCILE_INTERVAL_MINUTES`,
  default 60): lists every document id, indexes what is missing, drops what was deleted or
  left the library, and catches new notes (which do not change a document's modified time).
- **Only changed text is re-embedded.** Content and metadata are hashed separately: a tag
  or title change re-embeds one small metadata chunk, an OCR fix re-embeds the content.
- A document that cannot be fetched is retried (up to three attempts for transient
  failures), then skipped and retried at the next tick; `last_error` says which, and
  stays set until it is indexed. The HTTP layer may retry a safe read 429 once; the
  indexer does not multiply an exhausted 429 retry. All sync calls share the process
  [admission and timeout policy](discovery.md#local-admission-not-a-rest-quota).
- The newest documents are indexed first: they are the ones most likely asked about.

## Sizing

Measured on a 12-core Intel NUC, fp32, 480-token chunks:

| | 1 thread | 4 threads |
|---|---|---|
| Embedding | ~0.46 s per chunk | ~0.21 s per chunk |
| First build | ~7,000 chunks per hour | ~17,000 chunks per hour |

A chunk is about 1,900 characters of OCR text, roughly a page. A library of 1,000
documents with 130 MB of text (papers and some textbooks) is about 75,000 chunks: around
4.5 hours on four threads. After that, syncing costs seconds a day. The index takes about
4 KB per chunk on disk (75,000 chunks: about 300 MB) and memory stays under 1 GB.

Search keeps working during the build; it simply covers what is indexed so far. The
model runs in its own worker thread, where documents are also chunked (tokenizing a book
takes seconds), so the build does not slow down the server's other tools; give it one
thread fewer than the CPUs the container may use.

## Privacy

Nothing leaves the machine: the model ships inside the image (pinned to a Hugging Face
revision and checksummed at build time), and embedding happens in the server process.
The index holds document text, so treat its directory like the documents themselves.

## OpenAlex enrichment

With an `openalex` block in a library, the indexer checks each paper against
[OpenAlex](https://openalex.org) as it indexes it (and again every `refresh_days`):

- The paper's DOI field is looked up (free). Without one, DOIs printed in the paper's front
  matter (before its reference list) and arXiv ids are tried, and the first whose OpenAlex
  title is the paper's is used. Failing that, and only with `OPENALEX_API_KEY`, an exact title
  search is made (it costs ten lookups).
- If OpenAlex's title is the paper's title, the paper's custom fields are written: `OpenAlex`
  (its id), `Retracted` and `Abstract`, and also `Authors`, `Journal` and `Year`
  from OpenAlex, replacing what was there (the authors field holds at most 128 characters,
  so a long list ends in "et al."). A missing DOI is filled in.
- If the DOI on file resolves to a different title, nothing is written and the paper gets the
  `metadata-check` tag, for a person to look at. A DOI found in the text that resolves to
  another paper (one it cites, say) is simply skipped. A failed or unknown lookup is retried after a day and writes nothing.

Only facts that rarely change are stored. Every write makes Paperless re-index the
document, so a citation count, which changes all the time, is not kept in a field:
`get_citations` reads it live. A refresh therefore writes only when OpenAlex's record really
changed (a retraction, a corrected journal). The abstract is part of the paper's metadata
chunk, so it is searchable, and results show `retracted` for matched papers. Writes use the
same Paperless token as the rest of the server, only these fields and the tag.
`get_citations` and `citation_gaps` read OpenAlex's reference lists (kept in memory for six
hours) against the papers in the library that have an `OpenAlex` field.

## Rebuilding and changing the model

The index is a cache of Paperless. An upgrade that changes what is indexed (3.5.0 added
sections, pages and enrichment records) starts it over by itself, and the library is
re-embedded once. Delete `index.db` (or a library's folder under the
data directory) and the next start rebuilds it. Setting `PAPERLESS_MCP_EMBEDDING_MODEL`
to another transformers.js feature-extraction model also rebuilds it automatically.
Outside the image, the model is downloaded on first use; a first start can fail while the
download is still being written, and succeeds on restart.

## Why not Paperless's own AI index?

Paperless-ngx 3 can build a vector index of its own, but exposes it only through its chat
endpoint, which always generates an LLM answer (with at most three references and no
passages). There is no route that returns ranked documents and passages, so this server
keeps its own index and leaves the reasoning to your agent.
