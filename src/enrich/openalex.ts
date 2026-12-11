// A small OpenAlex client: look a work up by DOI (free), find one by title, and read
// many by id. The key is optional but raises the daily budget tenfold; a title
// search costs ten times a lookup, so the enricher only searches when it has one.

export const WORK_SELECT =
  "id,doi,title,publication_year,authorships,primary_location,cited_by_count,is_retracted,abstract_inverted_index,referenced_works,open_access";

export interface OpenAlexWork {
  id: string;
  doi?: string | null;
  title?: string | null;
  publication_year?: number | null;
  authorships?: Array<{ author?: { display_name?: string } }>;
  primary_location?: { source?: { display_name?: string } | null } | null;
  cited_by_count?: number;
  is_retracted?: boolean;
  abstract_inverted_index?: Record<string, number[]> | null;
  referenced_works?: string[];
  open_access?: { oa_url?: string | null } | null;
}

export const normTitle = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Whether two titles name the same work. Titles drift between a preprint and its
 * published version, and paperless-ai rewords them, so this is lenient: equal or
 * containing each other once spaces and punctuation are gone ("Harness2" vs
 * "Harness^2"), or most of the shorter title's words appearing in the other.
 */
export function titlesMatch(a: string, b: string): boolean {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (!na || !nb) return false;
  const sa = na.replace(/ /g, "");
  const sb = nb.replace(/ /g, "");
  if (sa === sb) return true;
  const [short, long] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
  if (short.length >= 20 && long.includes(short)) return true;
  const ta = new Set(na.split(" "));
  const tb = new Set(nb.split(" "));
  const [few, many] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  if (few.size < 3) return false;
  const shared = [...few].filter((t) => many.has(t)).length;
  return shared / few.size >= 0.6;
}

export function abstractText(inverted: Record<string, number[]> | null | undefined): string | null {
  if (!inverted) return null;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(inverted)) for (const p of positions) words[p] = word;
  const text = words.filter((w) => w !== undefined).join(" ").trim();
  return text || null;
}

/** Author names for a 128-character Paperless string field, shortened with "et al." */
export function formatAuthors(names: string[], max = 128): string {
  const all = names.join(", ");
  if (all.length <= max) return all;
  const tail = ", et al.";
  let out = "";
  for (const n of names) {
    const next = out ? `${out}, ${n}` : n;
    if (next.length + tail.length > max) break;
    out = next;
  }
  return out ? out + tail : names[0].slice(0, max);
}

// A DOI: "10.", a registrant code, "/", then anything up to whitespace. Trailing
// punctuation belongs to the sentence, not the DOI.
const DOI_RE = /\b10\.\d{4,9}\/[^\s"<>]+/gi;
const ARXIV_RE = /\barXiv:\s?(\d{4}\.\d{4,5})(?:v\d+)?/gi;
// Where a paper's front matter ends and the cited works begin.
const REFERENCES_RE = /^\s*(?:\d+\.?\s+)?(?:references|bibliography|literature cited|works cited)\s*$/im;

/**
 * DOIs that may be the paper's own, from the text before its reference list (and
 * at most its first 15,000 characters): DOIs printed in the paper, then arXiv ids
 * as their DataCite DOIs. Ordered by first appearance; the caller confirms each
 * against OpenAlex by title, so a cited paper's DOI in the introduction is harmless.
 */
export function doiCandidates(content: string, max = 3): string[] {
  const refs = REFERENCES_RE.exec(content);
  const head = content.slice(0, Math.min(15_000, refs ? refs.index : Infinity));
  const out: string[] = [];
  const add = (doi: string) => {
    const clean = doi.replace(/[.,;:)\]}'"]+$/, "").toLowerCase();
    if (!out.includes(clean)) out.push(clean);
  };
  for (const m of head.matchAll(DOI_RE)) add(m[0]);
  for (const m of head.matchAll(ARXIV_RE)) add(`10.48550/arxiv.${m[1]}`);
  return out.slice(0, max);
}

export const bareDoi = (v: string) =>
  v.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").toLowerCase();

/** "https://openalex.org/W123" -> "W123". */
export const shortId = (id: string) => id.replace(/^.*\//, "");

export class OpenAlexClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly base = "https://api.openalex.org",
    private readonly timeoutMs = 20_000
  ) {}

  private async get<T>(pathAndQuery: string): Promise<T | null> {
    const res = await this.fetchImpl(`${this.base}${pathAndQuery}`, {
      headers: { Accept: "application/json", ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`OpenAlex ${res.status}`);
    return (await res.json()) as T;
  }

  /** By OpenAlex id ("W123" or its URL) or by DOI ("doi:10.1/x"). Null when unknown. */
  getWork(idOrDoi: string): Promise<OpenAlexWork | null> {
    const ref = idOrDoi.startsWith("doi:") ? `doi:${encodeURI(idOrDoi.slice(4))}` : shortId(idOrDoi);
    return this.get<OpenAlexWork>(`/works/${ref}?select=${WORK_SELECT}`);
  }

  /** The first search result whose title is the query's, or null. */
  async searchTitle(title: string, year: number | null): Promise<OpenAlexWork | null> {
    const filter = year ? `&filter=publication_year:${year - 1}-${year + 1}` : "";
    const res = await this.get<{ results: OpenAlexWork[] }>(
      `/works?search=${encodeURIComponent(title)}&per_page=5&select=${WORK_SELECT}${filter}`
    );
    const want = normTitle(title);
    return res?.results.find((w) => w.title && normTitle(w.title) === want) ?? null;
  }

  async worksByIds(ids: string[], select: string): Promise<OpenAlexWork[]> {
    const out: OpenAlexWork[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100).map(shortId);
      const res = await this.get<{ results: OpenAlexWork[] }>(
        `/works?filter=openalex:${batch.join("|")}&per_page=100&select=${select}`
      );
      out.push(...(res?.results ?? []));
    }
    return out;
  }
}
