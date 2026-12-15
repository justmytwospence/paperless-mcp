// Checks a paper against OpenAlex while it is being indexed, and writes what OpenAlex
// knows into Paperless custom fields: the work's id, retraction flag, abstract and
// (once the title confirms it is the same work) authors, journal and year. Only
// facts that rarely change are stored, so a refresh almost never writes: every write
// makes Paperless re-index the document. Citation counts are fetched live instead.
// A title that does not match writes nothing and tags the document for a human.

import type { PaperlessAPI } from "../api/PaperlessAPI.js";
import type { CustomField, CustomFieldInstance } from "../api/types.js";
import type { OpenAlexConfig } from "../libraries.js";
import type { VectorStore } from "../search/store.js";
import type { IndexableDoc } from "../search/sync.js";
import {
  abstractText,
  bareDoi,
  doiCandidates,
  formatAuthors,
  type OpenAlexClient,
  type OpenAlexWork,
  titlesMatch,
} from "./openalex.js";

const DAY = 86_400_000;

export interface EnricherOptions {
  /** Title searches cost ten lookups each, so they need an API key. */
  canSearch: boolean;
  /** False: the review tag is used only if it already exists (default true). */
  createTags?: boolean;
  log?: (message: string) => void;
  now?: () => number;
}

interface Fields {
  doi: CustomField;
  authors: CustomField;
  journal: CustomField;
  year: CustomField;
  openalex: CustomField;
  retracted: CustomField;
  abstract: CustomField;
  /** Null when the review tag does not exist and may not be created. */
  reviewTag: number | null;
}

export class Enricher {
  private fields: Fields | null = null;
  private disabled: string | null = null;

  constructor(
    private readonly api: PaperlessAPI,
    private readonly store: VectorStore,
    private readonly client: OpenAlexClient,
    readonly cfg: OpenAlexConfig,
    private readonly opts: EnricherOptions
  ) {}

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  private log(message: string) {
    (this.opts.log ?? console.error)(`[enrich] ${message}`);
  }

  /** Finds (and creates, where it may) the custom fields and the review tag. Run once per sync pass. */
  async ensureSetup(): Promise<void> {
    try {
      const existing = new Map(((await this.api.getCustomFields()).results || []).map((f) => [f.name, f]));
      const need = async (name: string, type: string, create: boolean) => {
        let f = existing.get(name);
        if (!f) {
          if (!create) throw new Error(`field "${name}" not found`);
          f = await this.api.createCustomField({ name, data_type: type });
          existing.set(name, f);
        } else if (create && f.data_type !== type) {
          throw new Error(`field "${name}" is ${f.data_type}, expected ${type}`);
        }
        return f;
      };
      const c = this.cfg;
      const fields = {
        doi: await need(c.doiField, "url", false),
        authors: await need(c.authorsField, "string", false),
        journal: await need(c.journalField, "string", false),
        year: await need(c.yearField, "string", false),
        openalex: await need(c.openalexField, "url", true),
        retracted: await need(c.retractedField, "boolean", true),
        abstract: await need(c.abstractField, "longtext", true),
      };
      const tags = (await this.api.getTags()).results || [];
      let tag = tags.find((t) => t.name === c.reviewTag);
      if (!tag && this.opts.createTags !== false) tag = await this.api.createTag({ name: c.reviewTag });
      this.fields = { ...fields, reviewTag: tag?.id ?? null };
      this.disabled = null;
    } catch (err) {
      this.fields = null;
      const message = err instanceof Error ? err.message : String(err);
      if (message !== this.disabled) this.log(`enrichment disabled: ${message}`);
      this.disabled = message;
    }
  }

  /** Documents due for another look: past the refresh interval, or failed over a day ago. */
  dueIds(limit: number): number[] {
    const now = this.now();
    const refresh = new Date(now - this.cfg.refreshDays * DAY).toISOString();
    const retry = new Date(now - DAY).toISOString();
    const ids = new Set([
      ...this.store.staleEnrichments(retry, limit, "error"),
      ...this.store.staleEnrichments(refresh, limit),
    ]);
    return [...ids].slice(0, limit);
  }

  private record(doc: IndexableDoc, status: string, openalexId: string | null) {
    this.store.setEnrichment({
      doc_id: doc.id,
      status,
      openalex_id: openalexId,
      checked_at: new Date(this.now()).toISOString(),
    });
  }

  /** Returns the document as it is after enrichment (fields merged in). Never throws. */
  async maybeEnrich(doc: IndexableDoc): Promise<IndexableDoc> {
    const f = this.fields;
    if (!f) return doc;
    try {
      const have = this.store.getEnrichment(doc.id);
      if (have) {
        const age = this.now() - Date.parse(have.checked_at);
        if (age < (have.status === "error" ? DAY : this.cfg.refreshDays * DAY)) return doc;
      }

      const value = (field: CustomField) => doc.custom_fields?.find((c) => c.field === field.id)?.value;
      const doi = value(f.doi);
      let work: OpenAlexWork | null = null;
      if (typeof doi === "string" && doi.trim()) {
        work = await this.client.getWork(`doi:${bareDoi(doi)}`);
        if (!work) {
          this.record(doc, "not_found", null);
          return doc;
        }
        if (!work.title || !titlesMatch(doc.title, work.title)) {
          return await this.flag(doc, f, work);
        }
      } else {
        // No DOI on file: try the ones printed in the paper itself, accepting only
        // one whose title is this paper's; then, with a key, a title search.
        for (const candidate of doiCandidates(doc.content ?? "")) {
          const found = await this.client.getWork(`doi:${candidate}`);
          if (found?.title && titlesMatch(doc.title, found.title)) {
            work = { ...found, doi: found.doi ?? `https://doi.org/${candidate}` };
            break;
          }
        }
        if (!work && this.opts.canSearch) {
          const year = Number(/\d{4}/.exec(String(value(f.year) ?? ""))?.[0]) || null;
          work = await this.client.searchTitle(doc.title, year);
          if (!work) {
            this.record(doc, "not_found", null);
            return doc;
          }
        }
        if (!work) {
          this.record(doc, "no_doi", null);
          return doc;
        }
      }

      const wanted = new Map<CustomField, string | number | boolean>();
      wanted.set(f.openalex, work.id);
      wanted.set(f.retracted, Boolean(work.is_retracted));
      const abstract = abstractText(work.abstract_inverted_index);
      if (abstract) wanted.set(f.abstract, abstract);
      if (!(typeof doi === "string" && doi.trim()) && work.doi) wanted.set(f.doi, work.doi);
      const names = (work.authorships ?? []).map((a) => a.author?.display_name).filter((n): n is string => Boolean(n));
      if (names.length) wanted.set(f.authors, formatAuthors(names));
      const journal = work.primary_location?.source?.display_name;
      if (journal) wanted.set(f.journal, journal.slice(0, 128));
      if (work.publication_year) wanted.set(f.year, String(work.publication_year));

      const changed: Record<string, string | number | boolean> = {};
      for (const [field, v] of wanted) if (String(value(field)) !== String(v)) changed[String(field.id)] = v;
      if (Object.keys(changed).length) {
        await this.api.bulkEditDocuments([doc.id], "modify_custom_fields", {
          add_custom_fields: changed,
          remove_custom_fields: [],
        });
      }
      this.record(doc, "enriched", work.id);
      const merged: CustomFieldInstance[] = (doc.custom_fields ?? []).filter((c) => !(String(c.field) in changed));
      for (const [id, v] of Object.entries(changed)) merged.push({ field: Number(id), value: v });
      return { ...doc, custom_fields: merged };
    } catch (err) {
      this.log(`document ${doc.id}: ${err instanceof Error ? err.message : String(err)}`);
      this.record(doc, "error", null);
      return doc;
    }
  }

  private async flag(doc: IndexableDoc, f: Fields, work: OpenAlexWork): Promise<IndexableDoc> {
    const tag = f.reviewTag;
    if (tag === null) {
      this.record(doc, "title_mismatch", work.id);
      this.log(`document ${doc.id}: DOI resolves to a different title ("${work.title}"); not tagged, ${this.cfg.reviewTag} does not exist`);
      return doc;
    }
    if (!doc.tags.includes(tag)) {
      await this.api.bulkEditDocuments([doc.id], "add_tag", { tag });
    }
    this.record(doc, "title_mismatch", work.id);
    this.log(`document ${doc.id}: DOI resolves to a different title ("${work.title}"); tagged ${this.cfg.reviewTag}`);
    return { ...doc, tags: doc.tags.includes(tag) ? doc.tags : [...doc.tags, tag] };
  }
}
