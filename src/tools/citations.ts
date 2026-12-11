import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { LINK_GUIDANCE } from "../api/documentLinks.js";
import type { CitationService } from "../enrich/citations.js";
import { jsonResult, READ_ONLY, registerTool } from "./utils/register.js";

export function registerCitationTools(server: McpServer, citations: CitationService) {
  registerTool(
    server,
    "get_citations",
    "What a paper cites and what cites it, from OpenAlex: references already in this library (with links), references missing from it " +
      "(with DOI and an open-access PDF link when one exists), and the papers in this library that cite it. " +
      "Needs the document's OpenAlex id, which indexing adds when its DOI resolves." +
      LINK_GUIDANCE,
    {
      id: z.number().int().positive().describe("The document ID"),
      limit: z.number().int().min(1).max(200).optional().describe("Most missing references to list, most cited first (default 50)."),
    },
    READ_ONLY,
    async (args) => jsonResult(await citations.citations(args.id, args.limit))
  );

  registerTool(
    server,
    "citation_gaps",
    "Papers that this library's papers cite most often but that are not in the library: a reading list to fill gaps, " +
      "with DOI and open-access links (from OpenAlex).",
    {
      limit: z.number().int().min(1).max(100).optional().describe("Papers to list (default 20)."),
      min_citing: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Only papers cited by at least this many library papers (default 2)."),
    },
    READ_ONLY,
    async (args) => jsonResult(await citations.gaps(args.limit, args.min_citing))
  );
}
