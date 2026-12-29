import assert from "node:assert/strict";
import { test } from "node:test";
import { majorToCips } from "../../src/lib/cipMatch.js";
import { searchMajors } from "../../src/lib/majorSearch.js";

test("synonyms find the major", () => {
  const cs = searchMajors("cs");
  assert.equal(cs[0]?.cips[0], "1107");
  assert.equal(cs[0]?.kind, "major");
  assert.equal(searchMajors("poli sci")[0]?.cips[0], "4510");
  assert.equal(searchMajors("bio")[0]?.cips[0], "2601");
});

test("pre-med and pre-law are tracks with related majors and a note", () => {
  for (const q of ["pre-med", "premed", "pre med", "pre-law"]) {
    const r = searchMajors(q)[0]!;
    assert.equal(r.kind, "track", q);
    assert.equal(r.isTrack, true);
    assert.ok(r.trackNote && /track, not a major/.test(r.trackNote));
    assert.ok((r.relatedMajors ?? []).length >= 2);
  }
});

test("a broad word offers the whole family first", () => {
  const r = searchMajors("engineering");
  assert.equal(r[0]?.kind, "family");
  assert.deepEqual(r[0]?.cips, ["14"]);
  assert.ok(r.some((x) => x.cips[0] === "1419"), "the specific groups follow");
});

test("every result's label maps back to its codes", () => {
  for (const q of ["eng", "bio", "comp", "art", "music", "nursing", "econ", "history", "marine", "pre", "data"]) {
    for (const r of searchMajors(q)) assert.deepEqual(majorToCips(r.label), r.cips, `${q}: ${r.label}`);
  }
});

test("empty and junk queries", () => {
  assert.deepEqual(searchMajors(""), []);
  assert.deepEqual(searchMajors("   "), []);
  assert.deepEqual(searchMajors("zzzzqqq"), []);
  assert.ok(searchMajors("a", 5).length <= 5);
});
