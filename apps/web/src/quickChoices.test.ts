import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractQuickChoices } from "./quickChoices.js";

describe("extractQuickChoices", () => {
  it("turns a short numbered answer request into buttons", () => {
    assert.deepEqual(
      extractQuickChoices("어떤 방식으로 진행할까요?\n\n1. 지금 커밋\n2. 테스트를 더 추가\n3. 여기서 멈춤"),
      [
        { id: "1-2", label: "지금 커밋", response: "선택: 1. 지금 커밋" },
        { id: "2-3", label: "테스트를 더 추가", response: "선택: 2. 테스트를 더 추가" },
        { id: "3-4", label: "여기서 멈춤", response: "선택: 3. 여기서 멈춤" },
      ],
    );
  });

  it("does not reinterpret ordinary numbered documentation as a user choice", () => {
    assert.deepEqual(extractQuickChoices("설치 순서입니다.\n1. 의존성 설치\n2. 빌드\n3. 배포"), []);
    assert.deepEqual(extractQuickChoices("무엇을 할까요?\n1. 한 가지"), []);
  });
});
