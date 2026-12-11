import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type PaperlessAPI } from "../api/PaperlessAPI.js";
import { documentUrl, LINK_GUIDANCE, pageUrl } from "../api/documentLinks.js";
import * as config from "../config.js";
import { findPage, openPdf, renderPage } from "../pdf/render.js";
import { pageAt, pageStarts } from "../search/pages.js";
import { READ_ONLY, registerTool } from "./utils/register.js";

export function registerPageTools(server: McpServer, api: PaperlessAPI) {
  registerTool(
    server,
    "get_document_page",
    "Show one page of a document as an image: use it for tables, figures, equations or layout that the text garbles, or to check a passage in context. " +
      "Give page, or a passage's offset (from semantic_search) to find its page." +
      LINK_GUIDANCE,
    {
      id: z.number().int().positive().describe("The document ID"),
      page: z.number().int().min(1).optional().describe("1-based page number."),
      offset: z.number().int().min(0).optional().describe("A character offset in the document text, as semantic_search passages report."),
      max_px: z.number().int().min(600).max(2000).optional().describe("Longest side of the image in pixels (default 1600)."),
    },
    READ_ONLY,
    async (args) => {
      if ((args.page === undefined) === (args.offset === undefined)) {
        throw new Error("Pass page or offset (from a semantic_search passage), not both.");
      }
      const file = await api.downloadPdf(args.id, config.MAX_FILE_SIZE_BYTES);
      if (!file.contentType?.toLowerCase().startsWith("application/pdf")) {
        throw new Error(`Document ${args.id} is not a PDF; page images need one.`);
      }
      const pdf = await openPdf(file.data);
      try {
        let page = args.page;
        if (args.offset !== undefined) {
          const res = await api.getDocuments(`?id__in=${args.id}&fields=id,content,page_count&page_size=1`);
          const doc = res.results?.[0];
          const content = doc?.content ?? "";
          page = pageAt(pageStarts(content, doc?.page_count), args.offset) ?? undefined;
          if (page === undefined) {
            page = (await findPage(pdf, content.slice(args.offset, args.offset + 400))) ?? undefined;
          }
          if (page === undefined) {
            throw new Error(`Could not locate offset ${args.offset} in the PDF's pages; pass page instead.`);
          }
        }
        if (page! < 1 || page! > pdf.numPages) throw new Error(`Document ${args.id} has ${pdf.numPages} pages.`);
        const jpeg = await renderPage(pdf, page!, args.max_px ?? config.PAGE_MAX_PX);
        const info = {
          id: args.id,
          page,
          pages: pdf.numPages,
          web_url: documentUrl(args.id),
          page_url: pageUrl(args.id, page),
        };
        return {
          content: [
            { type: "image" as const, mimeType: "image/jpeg", data: jpeg.toString("base64") },
            { type: "text" as const, text: JSON.stringify(info) },
          ],
        };
      } finally {
        await pdf.close();
      }
    }
  );
}

