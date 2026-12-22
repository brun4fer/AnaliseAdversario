import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mapInBatches, missingDefaultShortcuts, runSingleFlight } from "../src/lib/default-bootstrap";

test("bounded initialization preserves result order and does not exceed the connection limit", async () => {
  let active = 0, maximum = 0;
  const result = await mapInBatches([1, 2, 3, 4, 5, 6, 7], 3, async (value) => {
    active++; maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, (8 - value) * 2));
    active--; return value * 2;
  });
  assert.deepEqual(result, [2, 4, 6, 8, 10, 12, 14]);
  assert.equal(maximum, 3);
});
test("existing custom shortcuts remain untouched and only missing identities are created", () => {
  const defaults = [{ actionType: "play", targetType: "player", targetId: null, key: "Space" }, { actionType: "toggle", targetType: "moment", targetId: "one", key: "1" }, { actionType: "toggle", targetType: "moment", targetId: "two", key: "2" }];
  const existing = [{ ...defaults[0], key: "P" }, { ...defaults[1], key: "X" }];
  assert.deepEqual(missingDefaultShortcuts(defaults, existing), [defaults[2]]);
  assert.equal(existing[0].key, "P");
});
test("concurrent requests share one initialization per account, and failures can retry", async () => {
  const pending = new Map<string, Promise<void>>();
  let calls = 0;
  await Promise.all(Array.from({ length: 10 }, () => runSingleFlight(pending, "one", async () => { calls++; await new Promise((resolve) => setTimeout(resolve, 5)); })));
  assert.equal(calls, 1);
  await assert.rejects(runSingleFlight(pending, "one", async () => { throw new Error("offline"); }));
  await runSingleFlight(pending, "one", async () => { calls++; });
  assert.equal(calls, 2);
});
