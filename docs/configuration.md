# Configuration

Everything is set through environment variables; several libraries are defined in one
JSON document.

## Connection

| Variable | Default | |
|---|---|---|
| `PAPERLESS_URL` | required | Direct Paperless base URL, e.g. `http://paperless:8000`; API redirects are rejected to prevent credential forwarding or write replay |
| `PAPERLESS_API_KEY` | required | API token. The server acts as this user: it sees what the user sees, and uploads are owned by them |
| `PAPERLESS_PUBLIC_URL` | `PAPERLESS_URL` | The URL a browser uses, for the `web_url` links in results (useful when `PAPERLESS_URL` is an internal Docker name) |
| `PAPERLESS_API_VERSION` | `9` | REST API version sent in `Accept`. 9 works with Paperless-ngx 2.x and 3.x |
| `PAPERLESS_MCP_REQUEST_CONCURRENCY` | `4` | Positive integer; aggregate active upstream requests across libraries, tools, resources, source downloads and indexing |
| `PAPERLESS_MCP_REQUEST_MAX_QUEUE` | `64` | Non-negative integer; bounded admission queue (0 fails immediately when busy) |
| `PAPERLESS_MCP_REQUEST_TIMEOUT_MS` | `30000` | Positive integer up to 2147483647; timeout for each admitted upstream request including body consumption |

The queue deadline is 30 seconds. Only Paperless GET/HEAD 429 responses may retry once
after a cooldown of at most 10 seconds; writes are never replayed. These are local
process limits, not a known Paperless REST quota. The zero-call
`paperless://library/load-status` resource reports observed cooldowns and local load.
See [Discovery and request policy](discovery.md) for costs and timeout/retry semantics.

## Transport

| Variable | Default | |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` (`http` in the image) | `stdio` for clients that launch the server; `http` for Streamable HTTP |
| `PORT` | `8000` | HTTP port |
| `MCP_ALLOWED_HOSTS` | any | Comma-separated Host header values to accept (DNS-rebinding protection), e.g. `paperless-mcp,mcp.example.com` |
| `PAPERLESS_MCP_LIBRARY` | first library | Over stdio, which library to serve |

HTTP endpoints: `/mcp` (the single-library setup), `/<name>/mcp` (each named library),
and `/health`:

```json
{ "status": "ok", "name": "paperless-mcp-server", "version": "3.2.2",
  "libraries": { "default": { "index": { "documents_indexed": 812, "documents_total": 1027,
    "chunks": 61420, "syncing": true, "last_sync": "...", "last_error": null } } } }
```

## Semantic search

| Variable | Default | |
|---|---|---|
| `PAPERLESS_MCP_DATA_DIR` | unset (`/data` in the image) | Enables semantic search; the index lives here (`index.db`, or `<name>/index.db` per library) |
| `PAPERLESS_MCP_MODEL_DIR` | unset (`/app/models` in the image) | A directory holding the model files; when set, nothing is downloaded. Unset: downloaded into `<data dir>/models` on first use |
| `PAPERLESS_MCP_EMBEDDING_MODEL` | `Xenova/bge-small-en-v1.5` | Any transformers.js feature-extraction model. Changing it rebuilds the index |
| `PAPERLESS_MCP_EMBED_THREADS` | `1` | CPU threads for embedding. Most of the first build's time; 4 is about 2.3x faster than 1. Chunking and embedding run in a worker thread, so leave a core for the thread answering requests (with a CPU limit of 4, use 3) |
| `PAPERLESS_MCP_CHUNK_TOKENS` | `480` | Chunk size in model tokens (bge's window is 512) |
| `PAPERLESS_MCP_CHUNK_OVERLAP_TOKENS` | `64` | Overlap between consecutive chunks |
| `PAPERLESS_MCP_RERANK_MODEL` | `Xenova/ms-marco-MiniLM-L-6-v2` | Cross-encoder that re-scores a search's best passages (int8, CPU, shipped in the image). Empty disables reranking |
| `PAPERLESS_MCP_RERANK_CANDIDATES` | `60` | Most passages re-scored per search; each costs about 30 ms at 3 threads |
| `PAPERLESS_MCP_PAGE_MAX_PX` | `1600` | Longest side of a `get_document_page` image |
| `OPENALEX_API_KEY` | unset | Free key from openalex.org: raises the daily budget tenfold and lets enrichment search by title when a paper has no DOI. See [OpenAlex enrichment](semantic-search.md#openalex-enrichment) |
| `PAPERLESS_MCP_SYNC_INTERVAL_MINUTES` | `10` | How often changed documents are re-read |
| `PAPERLESS_MCP_RECONCILE_INTERVAL_MINUTES` | `60` | How often every document is re-checked (deletions, new notes) |

Chunk size changes apply to documents as they are next re-indexed; to apply one to the
whole library, delete the index.

## Uploads

| Variable | Default | |
|---|---|---|
| `PAPERLESS_MCP_UPLOAD_ROOT` | unset | Enables `post_document_from_file` (single library; libraries set `upload_root`) |
| `PAPERLESS_MCP_MAX_FILE_BYTES` | 100 MB | Largest file accepted by either upload tool |
| `PAPERLESS_MCP_KEEP_ALIVE_MS` | `120000` | HTTP keep-alive timeout. Keep it above your reverse proxy's idle-connection timeout, or the proxy can reuse a connection the server is closing (a reset request) |

The upload root holds one folder per agent, named `agent-<name>` (lowercase letters,
digits, dashes). Mount it read-only into the server, and each agent's own folder
read-write into that agent only. An agent saves a file into its folder and calls
`post_document_from_file` with `agent-<name>/<file>`; the document is tagged
`agent-<name>`, so everything an agent filed stays reviewable (unless the library sets
`uploader_tag: false`). Paths that leave the agent
folder, symlinks out of the root, empty files and oversized files are refused.

## Libraries

A library is one MCP endpoint over part of Paperless, chosen by document type:

- every list, search (keyword and semantic), read, note, download and edit is confined to
  it, and a document outside it answers exactly like one that does not exist;
- edits cannot give a document a type outside the library; similarity seeds and bulk
  metadata-source document references must also belong to it;
- uploads are filed into it (with its upload type, see below);
- its semantic index holds only its documents;
- `list_document_types` shows only its types, and `create_document_type` is not offered;
- metadata/content/notes/file resource reads use the same scoped methods as tools;
  discovery/prompts/status resources never enumerate documents or sibling libraries.

Tags, correspondents, custom fields and storage paths are shared across Paperless, so a
library sees only those its own documents use, plus any no document uses yet (one just
created). `document_count` counts the library's documents. What only another library
uses is hidden: it is missing from the lists, cannot be attached to a document or
renamed, and answers like an id that does not exist.

Paperless detects duplicate uploads across all of Paperless. When an upload matches a
document in another library, the outcome is still `duplicate` (the file was not filed),
but without that document's id or title. `get_task_status` reports only uploads the
library started (or that created one of its documents); task ids are remembered in
memory, so after a restart a pending upload's task is reported once it has created its
document.

### One library

| Variable | |
|---|---|
| `PAPERLESS_MCP_DOCUMENT_TYPES` | Only these types (comma-separated names or ids) |
| `PAPERLESS_MCP_EXCLUDE_DOCUMENT_TYPES` | Everything except these types, untyped documents included |
| `PAPERLESS_MCP_UPLOAD_DOCUMENT_TYPE` | Type for uploads that do not name one. Default: the only included type, if exactly one is included; otherwise none |

With neither of the first two, the server sees all of Paperless. Served at `/mcp`.

### Several libraries

Set `PAPERLESS_MCP_LIBRARIES` to a JSON file path, or to the JSON itself (anything
starting with `{`):

```json
{
  "libraries": [
    {
      "name": "research",
      "description": "academic papers, preprints and textbooks",
      "document_types": ["Paper", "Book"],
      "upload_document_type": "Paper",
      "upload_root": "/uploads/research"
    },
    {
      "name": "household",
      "description": "bills, contracts, tax forms and other paperwork",
      "exclude_document_types": ["Paper", "Book"],
      "upload_root": "/uploads/household",
      "semantic_search": true
    }
  ]
}
```

| Field | | |
|---|---|---|
| `name` | required | Endpoint `/<name>/mcp`; lowercase letters, digits, dashes; unique |
| `description` | | One line agents read in the server's instructions |
| `document_types` | one of these, or neither | Names or ids to include |
| `exclude_document_types` | | Names or ids to exclude (untyped documents are included) |
| `upload_document_type` | | Type for uploads that do not name one |
| `upload_root` | | Enables `post_document_from_file` for this library |
| `semantic_search` | `true` | Index in `<data dir>/<name>/index.db` (needs `PAPERLESS_MCP_DATA_DIR`) |
| `toolsets` | all | Which groups of tools this library offers (below) |
| `create_tags` | `true` | `false`: no `create_tag` tool, and the server never creates a tag itself: the uploader and review tags are applied only if they already exist |
| `uploader_tag` | `true` | `false`: `post_document_from_file` does not tag uploads `agent-<name>` |
| `openalex` | | Enrich papers from OpenAlex while indexing and offer the citation tools (below) |

### Toolsets

A library offers only the tools of its `toolsets`, and its instructions and prompts follow.
This is enforced by the server, for every client of the endpoint, so a library can be
read-and-file-only however its clients are configured.

| Toolset | Tools |
|---|---|
| `search` | `semantic_search`, `query_documents`, `list_documents` |
| `read` | `get_document`, `get_document_content`, `get_document_page`, `download_document`, `get_document_thumbnail`, `list_tags`, `list_correspondents`, `list_document_types`, `list_custom_fields` |
| `citations` | `get_citations`, `citation_gaps` (needs `openalex`) |
| `file` | `post_document_from_url`, `post_document_from_file`, `get_task_status` |
| `notes` | `list_document_notes`, `create_document_note` |
| `organize` | `update_document`, `bulk_edit_documents`, `create_tag`, `update_tag`, `create_correspondent`, `create_document_type`, `delete_document_note`, and the `filing_review` prompt |

### OpenAlex

`"openalex": {}` turns enrichment and the citation tools on with these defaults; each key
overrides one (see [OpenAlex enrichment](semantic-search.md#openalex-enrichment)):

| Key | Default | |
|---|---|---|
| `doi_field`, `authors_field`, `journal_field`, `year_field` | `DOI`, `Authors`, `Journal`, `Year` | Custom fields that must exist; the DOI is read from the first, the rest are written |
| `openalex_field`, `retracted_field`, `abstract_field` | `OpenAlex`, `Retracted`, `Abstract` | Custom fields written (url, boolean, long text); created when missing |
| `cited_by_field` | | Ignored since 3.5.3 (citation counts are read live); accepted so older configs still load |
| `review_tag` | `metadata-check` | Tag for papers whose DOI resolves to a different title; created when missing (unless `create_tags` is `false`) |
| `refresh_days` | `30` | How often a paper is checked again |

Unknown fields are refused, so a typo fails loudly at startup. A type name that does not
exist in Paperless is reported in the log, and that library answers every call with an
error until it does.

To keep two libraries from ever overlapping or leaving documents out, define one by
inclusion and the other by exclusion of the same types, as above.
