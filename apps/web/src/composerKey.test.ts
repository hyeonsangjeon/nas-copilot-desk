import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composerKeyAction, type ComposerKeyInput } from "./composerKey.js";

const ENTER: ComposerKeyInput = {
  key: "Enter",
  shiftKey: false,
  repeat: false,
  isComposing: false,
  keyCode: 13,
  sendDisabled: false,
  mobile: false,
};

describe("composer keyboard behavior", () => {
  it("submits Enter and preserves Shift+Enter as a newline", () => {
    assert.equal(composerKeyAction(ENTER), "submit");
    assert.equal(composerKeyAction({ ...ENTER, shiftKey: true }), "default");
  });

  it("keeps Enter as a newline on mobile", () => {
    assert.equal(composerKeyAction({ ...ENTER, mobile: true }), "default");
    assert.equal(composerKeyAction({ ...ENTER, mobile: true, repeat: true }), "default");
    assert.equal(composerKeyAction({ ...ENTER, mobile: true, sendDisabled: true }), "default");
  });

  it("does not submit IME confirmation, key repeats, or disabled sends", () => {
    assert.equal(composerKeyAction({ ...ENTER, isComposing: true }), "default");
    assert.equal(composerKeyAction({ ...ENTER, keyCode: 229 }), "default");
    assert.equal(composerKeyAction({ ...ENTER, repeat: true }), "block");
    assert.equal(composerKeyAction({ ...ENTER, sendDisabled: true }), "block");
  });

  it("leaves other keys unchanged", () => {
    assert.equal(composerKeyAction({ ...ENTER, key: "a" }), "default");
  });
});
