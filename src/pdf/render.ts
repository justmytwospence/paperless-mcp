// Page images and page lookup from a PDF, with pdfjs and a native canvas: no
// system libraries, no subprocesses.

import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export interface OpenPdf {
  numPages: number;
  // pdfjs types are not worth importing here; the functions below are the surface.
  doc: any;
  close(): Promise<void>;
}

export async function openPdf(data: Uint8Array): Promise<OpenPdf> {
  const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const root = path.dirname(require.resolve("pdfjs-dist/package.json"));
  const task = pdfjs.getDocument({
    data: new Uint8Array(data),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
    standardFontDataUrl: `${pathToFileURL(path.join(root, "standard_fonts")).href}/`,
    cMapUrl: `${pathToFileURL(path.join(root, "cmaps")).href}/`,
    cMapPacked: true,
  });
  const doc = await task.promise;
  return { numPages: doc.numPages, doc, close: () => task.destroy() };
}

/** One page as a JPEG whose longest side is `maxPx`. */
export async function renderPage(pdf: OpenPdf, pageNo: number, maxPx: number): Promise<Buffer> {
  const { createCanvas } = await import("@napi-rs/canvas");
  const page = await pdf.doc.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: maxPx / Math.max(base.width, base.height) });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvas, viewport }).promise;
  page.cleanup();
  return canvas.encode("jpeg", 80);
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The first page whose own text contains the start of `snippet`, or null. */
export async function findPage(pdf: OpenPdf, snippet: string): Promise<number | null> {
  const want = squash(snippet);
  if (want.length < 8) return null;
  const pages: string[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.doc.getPage(n);
    const content = await page.getTextContent();
    pages.push(squash(content.items.map((i: { str?: string }) => i.str ?? "").join(" ")));
    page.cleanup();
  }
  for (const len of [60, 30]) {
    const probe = want.slice(0, len);
    if (probe.length < Math.min(len, 8)) continue;
    const at = pages.findIndex((p) => p.includes(probe));
    if (at >= 0) return at + 1;
  }
  // Paperless's text of a two-column page can weld the columns line by line, so the
  // snippet is not contiguous in the PDF. Vote instead: every run of three words
  // that is contiguous on some page counts for the pages that have it.
  const words = snippet.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const votes = new Array<number>(pages.length).fill(0);
  for (let i = 0; i + 3 <= words.length; i++) {
    const shingle = words.slice(i, i + 3).join("");
    if (shingle.length < 10) continue;
    const on = pages.flatMap((p, n) => (p.includes(shingle) ? [n] : []));
    if (on.length > 0 && on.length <= 2) for (const n of on) votes[n]++;
  }
  const best = Math.max(...votes);
  return best >= 2 && votes.indexOf(best) === votes.lastIndexOf(best) ? votes.indexOf(best) + 1 : null;
}
