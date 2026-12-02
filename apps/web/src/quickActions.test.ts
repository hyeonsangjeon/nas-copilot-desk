import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filterQuickActions } from "./quickActions.js";

describe("quick action filtering", () => {
  it("finds commands by title, detail, and category", () => {
    assert.deepEqual(filterQuickActions("security").map((item) => item.id), ["security"]);
    assert.ok(filterQuickActions("review").some((item) => item.id === "review"));
    assert.equal(filterQuickActions("no-such-action").length, 0);
  });
});
