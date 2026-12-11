import assert from "node:assert/strict";
import { test } from "node:test";
import { pageAt, pageStarts } from "./pages.js";

test("pageStarts needs one form feed fewer than pages", () => {
  const text = "p1\fp2\fp3";
  assert.deepEqual(pageStarts(text, 3), [0, 3, 6]);
  assert.equal(pageStarts(text, 4), null);
  assert.equal(pageStarts("no breaks at all", 8), null);
  assert.equal(pageStarts(text, null), null);
  assert.deepEqual(pageStarts("single", 1), [0]);
});

test("pageAt finds the page of an offset", () => {
  const starts = [0, 3, 6];
  assert.equal(pageAt(starts, 0), 1);
  assert.equal(pageAt(starts, 2), 1);
  assert.equal(pageAt(starts, 3), 2);
  assert.equal(pageAt(starts, 99), 3);
  assert.equal(pageAt(null, 1), null);
});
