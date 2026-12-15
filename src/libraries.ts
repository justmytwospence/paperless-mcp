import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as config from "./config.js";

/** Groups of tools a library can offer; unset means all of them. */
export const TOOLSETS = ["search", "read", "citations", "file", "notes", "organize"] as const;
export type Toolset = (typeof TOOLSETS)[number];

/** OpenAlex enrichment: which custom fields hold what (names, created when missing). */
export interface OpenAlexConfig {
  doiField: string;
  authorsField: string;
  journalField: string;
  yearField: string;
  openalexField: string;
  retractedField: string;
  abstractField: string;
  reviewTag: string;
  refreshDays: number;
}

/**
 * A library: one MCP endpoint over part of Paperless. A server can host several
 * (`PAPERLESS_MCP_LIBRARIES`), each with its own documents, uploads and index.
 */
export interface Library {
  /** URL segment: served at /<name>/mcp. "default" (the env-only setup) is at /mcp. */
  name: string;
  /** One line telling agents what this library holds. */
  description?: string;
  documentTypes: string[];
  excludeDocumentTypes: string[];
  uploadDocumentType?: string;
  /** Enables post_document_from_file: a folder of agent-<name>/ subfolders. */
  uploadRoot?: string;
  /** Directory for this library's semantic index; unset disables semantic search. */
  dataDir?: string;
  /** The tool groups this library offers. */
  toolsets: Set<Toolset>;
  /** False: no create_tag tool, and the server never creates a tag itself. */
  createTags: boolean;
  /** False: post_document_from_file does not tag uploads with the agent folder's name. */
  uploaderTag: boolean;
  /** Enriches papers from OpenAlex while indexing, and enables the citation tools. */
  openalex?: OpenAlexConfig;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

const openalexSchema = z
  .object({
    doi_field: z.string().optional(),
    authors_field: z.string().optional(),
    journal_field: z.string().optional(),
    year_field: z.string().optional(),
    openalex_field: z.string().optional(),
    /** Accepted for 3.5.0-3.5.2 configs and ignored: citation counts are no longer stored. */
    cited_by_field: z.string().optional(),
    retracted_field: z.string().optional(),
    abstract_field: z.string().optional(),
    review_tag: z.string().optional(),
    refresh_days: z.number().int().positive().optional(),
  })
  .strict();

const librarySchema = z
  .object({
    name: z.string().regex(NAME, "name: lowercase letters, digits and dashes"),
    description: z.string().optional(),
    document_types: z.array(z.string()).optional(),
    exclude_document_types: z.array(z.string()).optional(),
    upload_document_type: z.string().optional(),
    upload_root: z.string().optional(),
    semantic_search: z.boolean().optional(),
    toolsets: z.array(z.enum(TOOLSETS)).min(1).optional(),
    create_tags: z.boolean().optional(),
    uploader_tag: z.boolean().optional(),
    openalex: openalexSchema.optional(),
  })
  .strict()
  .refine((l) => !(l.document_types?.length && l.exclude_document_types?.length), {
    message: "use document_types or exclude_document_types, not both",
  })
  .refine((l) => !l.toolsets?.includes("citations") || l.openalex, {
    message: 'toolsets: "citations" needs an openalex block',
  });

const fileSchema = z.object({ libraries: z.array(librarySchema).min(1) }).strict();

export function parseLibraries(json: unknown, dataDir: string): Library[] {
  const parsed = fileSchema.parse(json);
  const names = new Set<string>();
  return parsed.libraries.map((l) => {
    if (names.has(l.name)) throw new Error(`library "${l.name}" is defined twice`);
    names.add(l.name);
    return {
      name: l.name,
      description: l.description,
      documentTypes: l.document_types ?? [],
      excludeDocumentTypes: l.exclude_document_types ?? [],
      uploadDocumentType: l.upload_document_type,
      uploadRoot: l.upload_root,
      dataDir: dataDir && l.semantic_search !== false ? path.join(dataDir, l.name) : undefined,
      toolsets: new Set<Toolset>(l.toolsets ?? TOOLSETS),
      createTags: l.create_tags ?? true,
      uploaderTag: l.uploader_tag ?? true,
      openalex: l.openalex && {
        doiField: l.openalex.doi_field ?? "DOI",
        authorsField: l.openalex.authors_field ?? "Authors",
        journalField: l.openalex.journal_field ?? "Journal",
        yearField: l.openalex.year_field ?? "Year",
        openalexField: l.openalex.openalex_field ?? "OpenAlex",
        retractedField: l.openalex.retracted_field ?? "Retracted",
        abstractField: l.openalex.abstract_field ?? "Abstract",
        reviewTag: l.openalex.review_tag ?? "metadata-check",
        refreshDays: l.openalex.refresh_days ?? 30,
      },
    };
  });
}

/**
 * Libraries from PAPERLESS_MCP_LIBRARIES (a JSON file path, or inline JSON), or a
 * single "default" library from the plain environment variables.
 */
export function loadLibraries(): Library[] {
  const raw = process.env.PAPERLESS_MCP_LIBRARIES?.trim();
  if (!raw) {
    return [
      {
        name: "default",
        documentTypes: config.DOCUMENT_TYPES,
        excludeDocumentTypes: config.EXCLUDE_DOCUMENT_TYPES,
        uploadDocumentType: config.UPLOAD_DOCUMENT_TYPE || undefined,
        uploadRoot: config.UPLOAD_ROOT || undefined,
        dataDir: config.DATA_DIR || undefined,
        toolsets: new Set<Toolset>(TOOLSETS),
        createTags: true,
        uploaderTag: true,
      },
    ];
  }
  const text = raw.startsWith("{") ? raw : readFileSync(raw, "utf8");
  try {
    return parseLibraries(JSON.parse(text), config.DATA_DIR);
  } catch (err) {
    throw new Error(`PAPERLESS_MCP_LIBRARIES: ${err instanceof Error ? err.message : String(err)}`);
  }
}
