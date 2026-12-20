import { describe, expect, it } from "vitest";
import { launchModelLabel, modelLaunchArgs, resolveLaunchModel } from "../src/server/services/launch-model";

// 위임 자식 채팅을 지정 모델로 띄우는 CLI 인자와 검증(#169).
describe("위임 채팅 실행 모델", () => {
  it("공급자별로 project profile과 같은 모델·추론 강도 플래그를 만든다", () => {
    expect(modelLaunchArgs("codex", { model: "gpt-6.1-sol", effort: "high" })).toEqual(["--model", "gpt-6.1-sol", "--config", "model_reasoning_effort=\"high\""]);
    expect(modelLaunchArgs("claude", { model: "claude-opus-5-5[1m]", effort: "max" })).toEqual(["--model", "claude-opus-5-5[1m]", "--effort", "max"]);
    expect(modelLaunchArgs("grok", { model: "grok-4.6", effort: null })).toEqual(["--model", "grok-4.6"]);
    expect(launchModelLabel({ model: "gpt-6.1-sol", effort: "high" })).toBe("gpt-6.1-sol high");
    // 모델 목록의 화면용 id(extra-high)는 Codex CLI 값(xhigh)으로 되돌린다.
    expect(modelLaunchArgs("codex", { model: "gpt-6.1-sol", effort: "extra-high" })).toEqual(["--model", "gpt-6.1-sol", "--config", "model_reasoning_effort=\"xhigh\""]);
  });

  it("CLI 인자로 위험한 값을 막고, 목록이 없으면 형식만 검사한다", () => {
    expect(resolveLaunchModel("codex", undefined, undefined, null)).toBeNull();
    expect(() => resolveLaunchModel("codex", "gpt-6 --sandbox x", null, null)).toThrow(/형식/);
    expect(() => resolveLaunchModel("codex", "gpt-6.1-sol", "high; rm", null)).toThrow(/형식/);
    expect(resolveLaunchModel("codex", " gpt-6.1-sol ", "xhigh", null)).toEqual({ model: "gpt-6.1-sol", effort: "xhigh" });
  });

  it("Claude는 화면 선택용 id나 실제 모델 ID 어느 쪽으로 지정해도 실제 모델 ID로 띄운다", () => {
    const options = {
      provider: "claude" as const,
      models: [
        { index: 1, id: "default", label: "Default", selectionKind: "default" as const, resolvedModelId: "claude-opus-5-5" },
        { index: 2, id: "alias:opus", label: "Opus", selectionKind: "alias" as const, resolvedModelId: "claude-opus-5-5" },
        { index: 3, id: "exact:sonnet-5", label: "Sonnet 5", selectionKind: "exact" as const, resolvedModelId: "claude-sonnet-5" },
      ],
      efforts: [{ index: 1, id: "high", label: "High" }],
    };
    expect(resolveLaunchModel("claude", "alias:opus", "high", options)).toEqual({ model: "claude-opus-5-5", effort: "high" });
    expect(resolveLaunchModel("claude", "claude-sonnet-5", null, options)).toEqual({ model: "claude-sonnet-5", effort: null });
    expect(() => resolveLaunchModel("claude", "opus-9", null, options)).toThrow(/쓸 수 없는 모델/);
  });
});
