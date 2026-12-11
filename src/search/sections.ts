// Section headings in OCR text, found by line shape. Papers rarely survive OCR with
// real structure, so this is a heuristic: it labels passages (and the text that is
// embedded with them), and a wrong or missing label costs nothing else.

export type SectionKind =
  | "abstract"
  | "introduction"
  | "background"
  | "methods"
  | "results"
  | "discussion"
  | "conclusion"
  | "references"
  | "acknowledgements"
  | "appendix";

export interface Heading {
  /** Offset of the heading's line in the text. */
  offset: number;
  /** The heading as written, with its number ("4.1 The Effect"). */
  title: string;
  /** "4.1" for numbered headings, null otherwise. */
  number: string | null;
  kind: SectionKind | null;
  /** The top-level numbered heading above this one ("4 Empirical Results"). */
  parentTitle: string | null;
}

const CANON: Array<[SectionKind, RegExp]> = [
  ["abstract", /^(?:abstract|summary)$/i],
  ["introduction", /^introduction$/i],
  ["background", /^(?:background|preliminaries|related work|literature review)$/i],
  [
    "methods",
    /^(?:methods?|materials and methods|methodology|study design|models?|approach|data|data and methods|experimental setup|setup)$/i,
  ],
  [
    "results",
    /^(?:results|results and discussion|experiments|empirical results|evaluation|simulations?|simulation study|findings)$/i,
  ],
  ["discussion", /^(?:discussion|general discussion|limitations)$/i],
  ["conclusion", /^(?:conclusions?|concluding remarks|summary and conclusions?)$/i],
  ["references", /^(?:references|bibliography|literature cited|works cited)$/i],
  ["acknowledgements", /^(?:acknowledge?ments?|funding)$/i],
  ["appendix", /^(?:appendix(?: [a-z0-9]+)?|appendices|supplementary (?:material|information))$/i],
];

const NUMBERED = /^((?:\d{1,2})(?:\.\d{1,2}){0,3}\.?|[IVX]{1,5}\.|[A-H]\.)\s+(.+)$/;

function canon(title: string): SectionKind | null {
  const t = title.replace(/[\s:.]+$/, "").trim();
  for (const [kind, re] of CANON) if (re.test(t)) return kind;
  return null;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]+/g, " ").trim();
const stripDot = (n: string) => n.replace(/\.$/, "");
const isUpper = (s: string) => s === s.toUpperCase() && /[A-Z]/.test(s);

export function detectHeadings(text: string): Heading[] {
  const lines: Array<{ offset: number; text: string }> = [];
  let pos = 0;
  for (const raw of text.split("\n")) {
    // A form feed ends the previous page: the line itself starts after it.
    const lead = raw.length - raw.replace(/^\f+/, "").length;
    lines.push({ offset: pos + lead, text: raw.replace(/\f/g, "").trim() });
    pos += raw.length + 1;
  }

  // A line that repeats is a running header or footer, not a heading.
  const counts = new Map<string, number>();
  for (const l of lines) {
    if (l.text.length < 3 || l.text.length > 80) continue;
    const key = norm(l.text.replace(/^\S+\s+/, ""));
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const out: Heading[] = [];
  const byNumber = new Map<string, Heading>();
  for (let i = 0; i < lines.length; i++) {
    const { offset } = lines[i];
    let line = lines[i].text;
    if (line.length < 3 || line.length > 80) continue;

    const plain = canon(line);
    if (plain) {
      out.push({ offset, title: line, number: null, kind: plain, parentTitle: null });
      continue;
    }

    const m = NUMBERED.exec(line);
    if (!m) continue;
    const [, number, restRaw] = m;
    let rest = restRaw;
    const top = number.split(".")[0];
    if (/^\d+$/.test(top) && Number(top) > 20) continue;
    const words = rest.split(/\s+/);
    if (words.length > 10 || !/^[A-Z][A-Za-z-]{2,}/.test(words[0])) continue;
    if (/[.,;]$/.test(rest) || /\d{3,}|[=<>]/.test(rest)) continue;
    const letters = (rest.match(/[A-Za-z]/g) ?? []).length;
    if (letters < 0.7 * rest.replace(/\s/g, "").length) continue;
    if ((counts.get(norm(rest)) ?? 0) > 1) continue;

    let next = i + 1;
    while (next < lines.length && !lines[next].text) next++;
    const nextText = next < lines.length ? lines[next].text : "";
    if (/^[a-z]/.test(nextText)) continue;
    // "3 REPRESENTATION OF" / "SELECTION BIAS": a title wrapped over two lines.
    if (isUpper(rest) && nextText && isUpper(nextText) && nextText.split(/\s+/).length <= 6 && !NUMBERED.test(nextText)) {
      rest = `${rest} ${nextText}`;
      line = `${number} ${rest}`;
    }

    const n = stripDot(number);
    let kind = canon(rest);
    let parentTitle: string | null = null;
    if (/^\d/.test(n) && n.includes(".")) {
      const parts = n.split(".");
      parentTitle = byNumber.get(parts[0])?.title ?? null;
      for (let k = parts.length - 1; k >= 1 && !kind; k--) {
        kind = byNumber.get(parts.slice(0, k).join("."))?.kind ?? null;
      }
    }
    const heading: Heading = { offset, title: line, number: n, kind, parentTitle };
    out.push(heading);
    byNumber.set(n, heading);
  }
  return out;
}

/** The section a text offset falls in: the last heading at or before it. */
export function sectionAt(
  headings: Heading[],
  offset: number
): { section: string | null; kind: SectionKind | null } {
  let lo = 0;
  let hi = headings.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (headings[mid].offset <= offset) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return { section: null, kind: null };
  const h = headings[found];
  const section = (h.parentTitle ? `${h.parentTitle} > ${h.title}` : h.title).slice(0, 120);
  return { section, kind: h.kind };
}
