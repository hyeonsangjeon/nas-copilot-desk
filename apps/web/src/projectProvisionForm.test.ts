import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { projectDestination, suggestedProjectName } from "./projectProvisionForm.js";

describe("project provision form helpers", () => {
  it("suggests a folder name from GitHub SSH and HTTPS URLs", () => {
    assert.equal(suggestedProjectName("git@github.com:example/sample-app.git"), "sample-app");
    assert.equal(suggestedProjectName("https://github.com/example/sample-app"), "sample-app");
  });

  it("builds a stable destination preview", () => {
    assert.equal(projectDestination("/workspaces/", "sample-app"), "/workspaces/sample-app");
    assert.equal(projectDestination("/workspaces", ""), "/workspaces");
  });
});
