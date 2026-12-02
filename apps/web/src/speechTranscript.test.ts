import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeSpeechPrompt, mergeSpeechCandidates } from "./speechTranscript.js";

describe("speech transcript", () => {
  it("collapses cumulative Android recognition candidates", () => {
    assert.equal(mergeSpeechCandidates([
      "브랜치",
      "브랜치",
      "브랜치 삭제하고",
      "그 브랜치 삭제하고",
      "브랜치 삭제하고 그 브랜치 삭제하고",
      "브랜치 삭제하고 그 브랜치 삭제하고 그 다음 뭐 해야 되는지 찾아봐",
    ]), "브랜치 삭제하고 그 브랜치 삭제하고 그 다음 뭐 해야 되는지 찾아봐");
  });

  it("keeps independent recognition segments in order", () => {
    assert.equal(
      mergeSpeechCandidates(["현재 브랜치를 삭제하고", "그 다음 테스트를 실행해"]),
      "현재 브랜치를 삭제하고 그 다음 테스트를 실행해",
    );
  });

  it("joins spoken text to an existing typed prompt once", () => {
    assert.equal(composeSpeechPrompt("먼저 확인해", [
      { transcript: "브랜치", isFinal: false },
      { transcript: "브랜치 목록을", isFinal: false },
      { transcript: "브랜치 목록을 보여줘", isFinal: true },
    ]), "먼저 확인해 브랜치 목록을 보여줘");
  });
});
