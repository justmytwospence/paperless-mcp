let publicBase = "";

// The API base URL may only resolve inside a container network; links handed to a
// user must use the browser-facing URL.
export function setPublicUrl(url: string): void {
  publicBase = url.replace(/\/+$/, "");
}

export function documentUrl(id: unknown): string | null {
  if (!publicBase || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return null;
  }
  return `${publicBase}/documents/${id}/details`;
}

/** The document's PDF opened at a page, in the browser's own viewer (needs a Paperless session). */
export function pageUrl(id: unknown, page: unknown): string | null {
  if (!documentUrl(id) || typeof page !== "number" || !Number.isSafeInteger(page) || page < 1) return null;
  return `${publicBase}/api/documents/${id}/preview/#page=${page}`;
}

export const LINK_GUIDANCE =
  " When answering about a specific document, include a clickable Paperless UI link from its web_url field (not just an ID, title, API URL, or paperless:// resource URI).";
