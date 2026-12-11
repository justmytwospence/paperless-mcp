import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaperlessAPI } from "../api/PaperlessAPI.js";
import { setPublicUrl } from "../api/documentLinks.js";
import { withClient } from "../test/mcp.js";
import { registerPageTools } from "./pages.js";

setPublicUrl("https://p.test");

/** A two-page PDF: "alpha" on page 1, "omega" on page 2. */
function twoPagePdf(): Buffer {
  const stream = (text: string) => `BT /F1 36 Tf 72 700 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
    `<< /Length ${stream("alpha page one and more words here").length} >>\nstream\n${stream("alpha page one and more words here")}\nendstream`,
    `<< /Length ${stream("omega page two and more words here").length} >>\nstream\n${stream("omega page two and more words here")}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, "latin1");
}

function fakeApi(contentType = "application/pdf", content = "alpha text omega text", pageCount = 2) {
  return {
    downloadPdf: async () => ({ data: twoPagePdf(), contentType }),
    getDocuments: async () => ({ results: [{ id: 7, content, page_count: pageCount }] }),
  } as unknown as PaperlessAPI;
}

const call = (api: PaperlessAPI, args: Record<string, unknown>) =>
  withClient(
    (s) => registerPageTools(s, api),
    async (client) => {
      const res = await client.callTool({ name: "get_document_page", arguments: args });
      out = res as typeof out;
    }
  );
let out: { isError?: boolean; content: Array<{ type: string; mimeType?: string; data?: string; text?: string }> };

test("a page comes back as a JPEG with its position", async () => {
  await call(fakeApi(), { id: 7, page: 2 });
  assert.ok(!out.isError);
  assert.equal(out.content[0].type, "image");
  assert.equal(out.content[0].mimeType, "image/jpeg");
  assert.ok(Buffer.from(out.content[0].data!, "base64").subarray(0, 2).equals(Buffer.from([0xff, 0xd8])));
  assert.deepEqual(JSON.parse(out.content[1].text!), {
    id: 7, page: 2, pages: 2,
    web_url: "https://p.test/documents/7/details",
    page_url: "https://p.test/api/documents/7/preview/#page=2",
  });
});

test("an offset is turned into a page, by form feeds or by the PDF's own text", async () => {
  await call(fakeApi("application/pdf", "alpha\n\fomega"), { id: 7, offset: 8 });
  assert.equal(JSON.parse(out.content[1].text!).page, 2);
  // No usable form feeds: the text is found in the PDF itself.
  await call(fakeApi("application/pdf", "alpha page one stuff omega page two", 9), { id: 7, offset: 21 });
  assert.equal(JSON.parse(out.content[1].text!).page, 2);
});

test("text welded from two columns is still placed by voting over word runs", async () => {
  // Not contiguous in the PDF, but its word runs are all on page 2.
  await call(fakeApi("application/pdf", "alpha page one x junk\nzzz omega page two and\nqqq more words here", 9), { id: 7, offset: 22 });
  assert.equal(JSON.parse(out.content[1].text!).page, 2);
});

test("page and offset are exclusive, pages are bounded, and non-PDFs are refused", async () => {
  await call(fakeApi(), { id: 7 });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text!, /not both/);
  await call(fakeApi(), { id: 7, page: 1, offset: 0 });
  assert.equal(out.isError, true);
  await call(fakeApi(), { id: 7, page: 3 });
  assert.match(out.content[0].text!, /has 2 pages/);
  await call(fakeApi("image/png"), { id: 7, page: 1 });
  assert.match(out.content[0].text!, /not a PDF/);
});
