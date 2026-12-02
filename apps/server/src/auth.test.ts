import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import { assertIdentityOnlyScope, parseCookies, validateGitHubAuthorizationResponse } from "./auth.js";

describe("auth utilities", () => {
  it("rejects malformed cookie percent encoding with a client-safe error", () => {
    assert.throws(
      () => parseCookies("__Host-desk_session=%E0%A4%A"),
      (error) => error instanceof ClientSafeError && error.code === "malformed_cookie",
    );
  });

  it("rejects broadened OAuth scopes for the identity-only GitHub app", () => {
    assert.doesNotThrow(() => assertIdentityOnlyScope({}));
    assert.doesNotThrow(() => assertIdentityOnlyScope({ scope: "" }));
    assert.throws(
      () => assertIdentityOnlyScope({ scope: "read:user" }),
      (error) => error instanceof ClientSafeError && error.code === "github_scope_not_allowed",
    );
  });

  it("accepts GitHub's RFC 9207 issuer in OAuth callbacks", () => {
    const callbackUrl = new URL("https://desk.example.test/auth/github/callback");
    callbackUrl.searchParams.set("code", "test-code");
    callbackUrl.searchParams.set("state", "test-state");
    callbackUrl.searchParams.set("iss", "https://github.com/login/oauth");

    const params = validateGitHubAuthorizationResponse(callbackUrl, "test-state", "test-client");

    assert.equal(params.get("code"), "test-code");
  });
});
