import { strict as assert } from "node:assert";
import { test } from "node:test";
import { displayMoment, filterMomentSubMoments } from "../src/lib/analysis-perspective";
import type { MomentRecord, MomentTypeRecord, SubMomentRecord } from "../src/lib/domain";

const offense = { id: "offense", code: "OO" } as MomentTypeRecord;
const defense = { id: "defense", code: "DO" } as MomentTypeRecord;
const original = { id: "original", perspective: "opponent" } as SubMomentRecord;
const otherTeam = { id: "other", perspective: "team" } as SubMomentRecord;
const moment = { id: "moment", momentTypeId: offense.id, momentType: offense, subMoments: [original, otherTeam] } as MomentRecord;

test("each perspective retains only its own submoments and shares the same moment", () => {
  assert.deepEqual(filterMomentSubMoments(moment, "opponent").subMoments, [original]);
  assert.deepEqual(filterMomentSubMoments(moment, "team").subMoments, [otherTeam]);
  assert.equal(moment.subMoments.length, 2);
});

test("reports invert the moment type and filter submoments for the chosen team", () => {
  const opponent = displayMoment(moment, [offense, defense], "opponent");
  const team = displayMoment(moment, [offense, defense], "team");
  assert.equal(opponent.momentTypeId, "offense");
  assert.equal(team.momentTypeId, "defense");
  assert.deepEqual(opponent.subMoments.map((sub) => sub.id), ["original"]);
  assert.deepEqual(team.subMoments.map((sub) => sub.id), ["other"]);
});
