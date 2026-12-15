import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLibraries } from "./libraries.js";

test("libraries parse with per-library index directories", () => {
  const libs = parseLibraries(
    {
      libraries: [
        { name: "papers", document_types: ["Academic"], upload_root: "/uploads/papers" },
        { name: "household", exclude_document_types: ["Academic"], semantic_search: false },
      ],
    },
    "/data"
  );
  assert.deepEqual(
    libs.map((l) => [l.name, l.documentTypes, l.excludeDocumentTypes, l.uploadRoot, l.dataDir]),
    [
      ["papers", ["Academic"], [], "/uploads/papers", "/data/papers"],
      ["household", [], ["Academic"], undefined, undefined],
    ]
  );
});

test("without a data directory no library has semantic search", () => {
  const [lib] = parseLibraries({ libraries: [{ name: "a" }] }, "");
  assert.equal(lib.dataDir, undefined);
});

test("bad library definitions are refused", () => {
  for (const bad of [
    { libraries: [] },
    { libraries: [{ name: "Bad Name" }] },
    { libraries: [{ name: "a" }, { name: "a" }] },
    { libraries: [{ name: "a", document_types: ["X"], exclude_document_types: ["Y"] }] },
    { libraries: [{ name: "a", typo_field: 1 }] },
  ]) {
    assert.throws(() => parseLibraries(bad, "/data"), Error, JSON.stringify(bad));
  }
});

test("toolsets default to all and can be narrowed", () => {
  const [all, some] = parseLibraries(
    { libraries: [{ name: "a" }, { name: "b", toolsets: ["search", "read"] }] },
    "/data"
  );
  assert.equal(all.toolsets.size, 6);
  assert.deepEqual([...some.toolsets].sort(), ["read", "search"]);
});

test("tag creation and uploader tags default on and can be turned off", () => {
  const [on, off] = parseLibraries(
    { libraries: [{ name: "a" }, { name: "b", create_tags: false, uploader_tag: false }] },
    "/data"
  );
  assert.deepEqual([on.createTags, on.uploaderTag, off.createTags, off.uploaderTag], [true, true, false, false]);
  assert.throws(() => parseLibraries({ libraries: [{ name: "a", create_tags: "no" }] }, "/data"));
});

test("unknown toolsets and citations without openalex are refused", () => {
  for (const bad of [
    { libraries: [{ name: "a", toolsets: ["nope"] }] },
    { libraries: [{ name: "a", toolsets: [] }] },
    { libraries: [{ name: "a", toolsets: ["citations"] }] },
  ]) {
    assert.throws(() => parseLibraries(bad, "/data"), Error, JSON.stringify(bad));
  }
});

test("openalex defaults are filled in", () => {
  const [lib] = parseLibraries(
    { libraries: [{ name: "a", toolsets: ["citations"], openalex: { refresh_days: 7 } }] },
    "/data"
  );
  assert.deepEqual(lib.openalex, {
    doiField: "DOI", authorsField: "Authors", journalField: "Journal", yearField: "Year",
    openalexField: "OpenAlex", retractedField: "Retracted",
    abstractField: "Abstract", reviewTag: "metadata-check", refreshDays: 7,
  });
});
