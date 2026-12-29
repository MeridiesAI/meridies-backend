import assert from "node:assert/strict";
import { test } from "node:test";
import { CIP_GROUPS } from "../../src/lib/cipCodes.js";
import { majorCredit, majorToCips, offersGroup } from "../../src/lib/cipMatch.js";

// A typed major to 4-digit CIP groups, and the credit a school earns (lib/cipMatch.ts; spec "Majors").

test("the data: 4-digit codes, titles, no residency or basic-skills families", () => {
  assert.ok(CIP_GROUPS.length > 350);
  for (const [code, title] of CIP_GROUPS) {
    assert.match(code, /^\d{4}$/);
    assert.ok(title.length > 0);
    assert.ok(!["21", "32", "33", "34", "35", "36", "37", "53", "60", "61", "99"].includes(code.slice(0, 2)), code);
  }
});

test("nicknames and tracks", () => {
  assert.deepEqual(majorToCips("CS"), ["1107"]);
  assert.deepEqual(majorToCips("Poli Sci"), ["4510"]);
  assert.deepEqual(majorToCips("bio"), ["2601"]);
  assert.deepEqual(majorToCips("Pre-Med"), ["2601", "2602", "4005"]);
  assert.deepEqual(majorToCips("pre-law"), ["4510", "3801", "5401"]);
});

test("titles: a 4-digit group's or a 6-digit program's", () => {
  assert.deepEqual(majorToCips("Mechanical Engineering"), ["1419"]);
  assert.deepEqual(majorToCips("Marine Biology and Biological Oceanography"), ["2613"]);
  assert.deepEqual(majorToCips("Neuroscience"), ["2615", "4227"]);
  assert.deepEqual(majorToCips("Applied Economics"), ["4506"]);
  assert.deepEqual(majorToCips("11.0701"), ["1107"]);
});

test("word overlap finds close wording; nonsense maps to nothing", () => {
  assert.deepEqual(majorToCips("Marine Biology"), ["2613"]);
  assert.deepEqual(majorToCips("Ecology and Evolutionary Biology"), ["2613"]);
  assert.deepEqual(majorToCips("Mechanical Engineering for my robot club"), ["1419"]);
  assert.deepEqual(majorToCips("asdf qwerty"), []);
  assert.deepEqual(majorToCips(""), []);
  assert.deepEqual(majorToCips("Undecided"), []);
});

test("credit: same group 1.0, same family 0.4, else 0; a dealbreaker passes only on the group", () => {
  const school = new Set(["2601", "4005"]);
  assert.equal(majorCredit(["2601"], school), 1);
  assert.equal(majorCredit(["2613"], school), 0.4);
  assert.equal(majorCredit(["1107"], school), 0);
  assert.equal(majorCredit([], school), 0);
  assert.equal(offersGroup(["2613"], school), false);
  assert.equal(offersGroup(["2613", "4005"], school), true);
});

test("review of #269: one shared word is not a match, slashes map each part, common majors land right", () => {
  assert.deepEqual(majorToCips("Health Sciences"), ["5100"], "not 0109 Animal Sciences");
  assert.deepEqual(majorToCips("Urban Studies"), ["4512"], "not Forestry");
  assert.deepEqual(majorToCips("Aerospace"), ["1402"]);
  assert.deepEqual(majorToCips("Applied Math"), ["2703"]);
  assert.deepEqual(majorToCips("Entrepreneurship"), ["5207"]);
  assert.deepEqual(majorToCips("Spanish"), ["1609"]);
  assert.deepEqual(majorToCips("Physical Therapy"), ["5123"]);
  assert.deepEqual(majorToCips("Psychology/Neuroscience"), ["4201", "2615", "4227"]);
  assert.deepEqual(majorToCips("Animal Health Technology"), majorToCips("Animal Health Technology"), "stable");
  assert.deepEqual(majorToCips("Underwater Basket Weaving"), []);
});

test("broad majors map to the whole 2-digit family (review follow-up 1)", async () => {
  const { covers, offersGroup, majorCredit, trackOf } = await import("../../src/lib/cipMatch.js");
  assert.deepEqual(majorToCips("Engineering"), ["14"]);
  assert.deepEqual(majorToCips("engineering"), ["14"]);
  assert.deepEqual(majorToCips("Social Sciences"), ["45"]);
  assert.deepEqual(majorToCips("Visual and Performing Arts"), ["50"]);
  // A specific major stays one group; a nickname still wins over a family name.
  assert.deepEqual(majorToCips("Mechanical Engineering"), ["1419"]);
  assert.deepEqual(majorToCips("Psychology"), ["4201"]);
  // A school with any engineering group covers "Engineering"; a lone family code never covers a different family.
  assert.equal(covers(new Set(["1409"]), "14"), true);
  assert.equal(covers(new Set(["2601"]), "14"), false);
  assert.equal(offersGroup(["14"], new Set(["1419"])), true);
  assert.equal(offersGroup(["1419"], new Set(["1409"])), false);
  assert.equal(majorCredit(["14"], new Set(["1407"])), 1);
  assert.equal(majorCredit(["1419"], new Set(["1407"])), 0.4);
  assert.equal(trackOf("Pre-Med")?.key, "pre_med");
  assert.equal(trackOf("Biology"), null);
});
