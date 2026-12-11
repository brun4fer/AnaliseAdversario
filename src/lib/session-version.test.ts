import assert from "node:assert/strict";
import { test } from "node:test";
import { validAccountSession } from "./session-version";

test("existing sessions remain valid for accounts that have not been reset", () => {
  assert.equal(validAccountSession({}, { sessionVersion: 0, mustChangePassword: false }), true);
});

test("resetting the password revokes previous sessions, including legacy cookies", () => {
  assert.equal(validAccountSession({}, { sessionVersion: 1, mustChangePassword: true }), false);
  assert.equal(validAccountSession({ sessionVersion: 0 }, { sessionVersion: 1, mustChangePassword: true }), false);
  assert.equal(validAccountSession({ sessionVersion: 0 }, { sessionVersion: 2, mustChangePassword: false }), false);
  assert.equal(validAccountSession({ sessionVersion: 1 }, { sessionVersion: 1, mustChangePassword: true }), false);
  assert.equal(validAccountSession({ sessionVersion: 2 }, { sessionVersion: 2, mustChangePassword: false }), true);
});
