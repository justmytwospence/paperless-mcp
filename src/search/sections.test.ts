import assert from "node:assert/strict";
import { test } from "node:test";
import { detectHeadings, sectionAt } from "./sections.js";

const para = "Some body text that goes on.";

test("numbered and canonical headings are found at their offsets", () => {
  const text = ["Abstract", para, "1 Introduction", "Intro text here.", "2 Methods", para, "References", "Doe, J. (2019). A paper."].join("\n");
  const hs = detectHeadings(text);
  assert.deepEqual(hs.map((h) => [h.title, h.kind]), [
    ["Abstract", "abstract"], ["1 Introduction", "introduction"], ["2 Methods", "methods"], ["References", "references"],
  ]);
  assert.equal(hs[1].offset, text.indexOf("1 Introduction"));
});

test("a title wrapped over two upper-case lines is joined", () => {
  const hs = detectHeadings(["3 REPRESENTATION OF", "SELECTION BIAS", "We distinguish two reasons."].join("\n"));
  assert.equal(hs[0].title, "3 REPRESENTATION OF SELECTION BIAS");
});

test("running headers, enumerated prose and reference entries are not headings", () => {
  const text = [
    "500 Spirtes, Meek, and Richardson", para, "502 Spirtes, Meek, and Richardson", para,
    "2. Analytical solutions may be derived using", "independent theoretical arguments", para,
    "12. Smith J, Doe K (2019)", para,
  ].join("\n");
  assert.deepEqual(detectHeadings(text), []);
});

test("subsections inherit the kind and show their parent", () => {
  const text = ["4 Empirical Results", para, "4.1 The Effect", para].join("\n");
  const hs = detectHeadings(text);
  assert.equal(hs[1].kind, "results");
  assert.equal(sectionAt(hs, text.indexOf("4.1") + 5).section, "4 Empirical Results > 4.1 The Effect");
  assert.deepEqual(sectionAt(hs, 3), { section: "4 Empirical Results", kind: "results" });
  assert.deepEqual(sectionAt(hs, -1), { section: null, kind: null });
});

test("form feeds do not hide a heading", () => {
  const hs = detectHeadings(`${para}\n\f3 Discussion\n${para}`);
  assert.equal(hs[0].kind, "discussion");
});
