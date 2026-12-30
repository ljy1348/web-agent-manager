import { tomlArg } from "../core/windows-command";
import type { ModelOptions } from "../providers/provider";
import type { Provider } from "../../shared/types";
import { TextError } from "../core/text-error";

// 위임으로 만든 새 자식 채팅을 지정 모델·추론 강도로 띄우기 위한 실행 옵션(#169).
export interface LaunchModel {
  model: string;
  effort: string | null;
}

// CLI 인자로 넘기므로 공백·따옴표·셸 문자를 막는다. 실제 모델 ID(gpt-6.1-sol, claude-opus-5-5[1m] 등) 형식만 허용한다.
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\-[\]]{0,79}$/;
const EFFORT_PATTERN = /^[a-z][a-z-]{0,19}$/;

// 공급자별 모델·추론 강도 CLI 인자. 각 CLI가 project profile에서 이미 쓰는 것과 같은 플래그다.
export function modelLaunchArgs(provider: Provider, launch: LaunchModel): string[] {
  const args = ["--model", launch.model];
  if (!launch.effort) return args;
  // Codex 모델 목록은 CLI 값 xhigh를 화면용 id extra-high로 바꿔 보여주므로(codex-usage-collector) CLI에는 원래 값으로 넘긴다.
  if (provider === "codex") return [...args, "--config", `model_reasoning_effort=${tomlArg(launch.effort === "extra-high" ? "xhigh" : launch.effort)}`];
  if (provider === "claude") return [...args, "--effort", launch.effort];
  return [...args, "--reasoning-effort", launch.effort];
}

// 요청한 모델·추론 강도를 검증한다. 공급자 모델 목록을 알고 있으면 그 목록에 있는 값만 허용해, 없는 모델을 추측해 띄우지 않게 한다.
export function resolveLaunchModel(provider: Provider, model: unknown, effort: unknown, options: ModelOptions | null): LaunchModel | null {
  if (model === undefined || model === null || model === "") {
    if (effort !== undefined && effort !== null && effort !== "") throw new TextError("추론 강도(effort)는 모델(model)과 함께 지정해야 합니다.");
    return null;
  }
  if (typeof model !== "string" || !MODEL_PATTERN.test(model.trim())) throw new TextError("모델 ID 형식이 올바르지 않습니다.");
  const modelId = model.trim();
  let effortId: string | null = null;
  if (effort !== undefined && effort !== null && effort !== "") {
    if (typeof effort !== "string" || !EFFORT_PATTERN.test(effort.trim())) throw new TextError("추론 강도(effort) 형식이 올바르지 않습니다.");
    effortId = effort.trim();
  }
  // Claude 목록의 id는 화면 선택용(alias:opus·exact:opus-5)이고 실제 CLI 값은 resolvedModelId라, 둘 중 무엇으로 지정해도 실제 ID로 띄운다.
  const choice = options?.models.find((item) => item.id === modelId || item.resolvedModelId === modelId);
  if (options?.models.length && !choice) {
    throw new TextError("{provider}에서 쓸 수 없는 모델입니다: {id}. web_agent_manager_list_models로 목록을 확인하세요(가능: {items}).", { provider, id: modelId, items: options.models.map((item) => item.id).join(", ") });
  }
  const cliModel = choice?.resolvedModelId ?? modelId;
  if (effortId && options?.efforts.length && !options.efforts.some((item) => item.id === effortId)) {
    throw new TextError("{provider}에서 쓸 수 없는 추론 강도입니다: {id}(가능: {items}).", { provider, id: effortId, items: options.efforts.map((item) => item.id).join(", ") });
  }
  return { model: cliModel, effort: effortId };
}

// 채팅 표시용 모델 값. Codex 앱 서버 경로는 이 값의 첫 단어를 모델 ID로 쓴다(codexModelId).
export function launchModelLabel(launch: LaunchModel): string {
  return launch.effort ? `${launch.model} ${launch.effort}` : launch.model;
}
