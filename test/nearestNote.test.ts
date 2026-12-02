import { test } from "node:test";
import assert from "node:assert/strict";
import { nearestNote } from "../src/format.js";

test("a finding with a nearest token names it", () => {
  assert.equal(nearestNote({ severity: "near-miss", nearestToken: "--color-brand" }), " (nearest: --color-brand)");
});

test("an unrecognized value with no nearest token says no token is close enough", () => {
  assert.equal(nearestNote({ severity: "unrecognized" }), " (no token within matching distance)");
});

test("a finding that is not unrecognized and has no nearest token adds nothing", () => {
  assert.equal(nearestNote({ severity: "missing" }), "");
});
