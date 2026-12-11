// Page numbers from the form feeds pdftotext puts between pages. Paperless's text
// often has none (or too few) of them, so they are trusted only when they add up:
// n pages must have exactly n - 1 breaks.

/** Offsets where pages 1..n start, or null when the text cannot be paged reliably. */
export function pageStarts(content: string, pageCount: number | null | undefined): number[] | null {
  if (!pageCount || !Number.isInteger(pageCount) || pageCount < 1) return null;
  const starts = [0];
  for (let i = content.indexOf("\f"); i !== -1; i = content.indexOf("\f", i + 1)) starts.push(i + 1);
  return starts.length === pageCount ? starts : null;
}

/** The 1-based page containing an offset. */
export function pageAt(starts: number[] | null, offset: number): number | null {
  if (!starts) return null;
  let lo = 0;
  let hi = starts.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found + 1;
}
