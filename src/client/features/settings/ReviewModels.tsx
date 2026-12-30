import React, { useEffect, useState } from "react";
import { api } from "../../api";
import { useComputerApi } from "../../computer-scope";
import { MAX_REVIEW_MODELS, type ReviewModelOptions, type ReviewModelSettings, type RoutingRule } from "../../../shared/work-routing";
import type { Provider } from "../../../shared/types";
import { effortLabel } from "./WorkRoutingCard";
import { t } from "../../lib/i18n";

const reason = (error: unknown): string => error instanceof Error ? error.message : t("처리하지 못했습니다.");
const modelKey = (rule: RoutingRule): string => `${rule.provider}|${rule.model}`;

// 고른 리뷰 모델을 한 줄로 줄인다.
function summary(models: RoutingRule[], providers: ReviewModelOptions[]): string {
  if (!models.length) return t("자동");
  return models.map((rule) => providers.find((item) => item.provider === rule.provider)?.models.find((model) => model.id === rule.model)?.label ?? rule.model).join(" → ");
}

// 1순위와 2순위 모델, 추론 강도를 고른다. 1순위를 비우면 자동이고, 2순위는 1순위를 정해야 고를 수 있다.
function ReviewModelFields({ models, providers, disabled, onChange }: { models: RoutingRule[]; providers: ReviewModelOptions[]; disabled: boolean; onChange: (models: RoutingRule[]) => void }): React.ReactElement {
  const change = (index: number, rule: RoutingRule | null): void => onChange(rule ? [...models.slice(0, index), rule, ...models.slice(index + 1)] : models.filter((_, position) => position !== index));
  return <div className="review-models">{Array.from({ length: MAX_REVIEW_MODELS }, (_, index) => {
    const rule = models[index];
    const name = t("{rank}순위 리뷰 모델", { rank: index + 1 });
    const provider = rule && providers.find((item) => item.provider === rule.provider);
    const listed = provider?.models.some((model) => model.id === rule!.model);
    const taken = new Set(models.filter((_, position) => position !== index).map(modelKey));
    return <div key={index}>
      <label>{name}<select aria-label={name} value={rule ? modelKey(rule) : ""} disabled={disabled || index > models.length} onChange={(event) => {
        const [nextProvider, ...model] = event.target.value.split("|");
        change(index, nextProvider ? { provider: nextProvider as Provider, model: model.join("|"), effort: null } : null);
      }}>
        <option value="">{index ? t("쓰지 않음") : t("자동")}</option>
        {rule && !listed && <option value={modelKey(rule)}>{t("{model} (지금 목록에 없음)", { model: rule.model })}</option>}
        {providers.map((item) => <optgroup key={item.provider} label={item.label}>{item.models.map((model) => { const key = modelKey({ provider: item.provider, model: model.id, effort: null }); return <option key={key} value={key} disabled={taken.has(key)}>{model.label}</option>; })}</optgroup>)}
      </select></label>
      {rule && !!provider?.efforts.length && <select aria-label={t("{name} 추론 강도", { name })} value={rule.effort ?? ""} disabled={disabled} onChange={(event) => change(index, { ...rule, effort: event.target.value || null })}>
        <option value="">{t("추론 강도 기본")}</option>
        {provider.efforts.map((effort) => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
      </select>}
    </div>;
  })}</div>;
}

// 화면에 필요한 목록이 다 있는 응답인지. 없는 채로 그리면 채팅 화면 전체가 멈춘다(#320).
const complete = (data: any): data is ReviewModelSettings => Array.isArray(data?.providers) && Array.isArray(data?.defaults);

// 바꾸면 바로 저장하고, 실패하면 앞의 값으로 되돌린다.
function useReviewModels(path: string, call: typeof api): { settings: ReviewModelSettings | null; saving: boolean; status: string; save: (models: RoutingRule[] | null) => void } {
  const [settings, setSettings] = useState<ReviewModelSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  useEffect(() => {
    let active = true;
    void call(path).then((data) => { if (!active) return; if (complete(data)) setSettings(data); else setStatus(t("이 컴퓨터의 WAM을 업데이트하면 고를 수 있습니다.")); }).catch((error) => { if (active) setStatus(reason(error)); });
    return () => { active = false; };
  }, [path]);
  const save = (models: RoutingRule[] | null): void => {
    setSaving(true); setStatus("");
    void call(path, { method: "PUT", body: JSON.stringify({ models }) }).then((data) => { setSettings(data); setStatus(t("저장했습니다.")); }).catch((error) => setStatus(reason(error))).finally(() => setSaving(false));
  };
  return { settings, saving, status, save };
}

// 모든 채팅이 쓸 리뷰 모델의 기본값을 정한다(#316).
export function ReviewModelsCard(): React.ReactElement {
  const { settings, saving, status, save } = useReviewModels("/admin/review-models", useComputerApi());
  return <article className="card review-models-card"><div className="card-top">{t("코드 리뷰 모델")}</div>
    <p className="muted">{t("AI가 작업을 끝낸 뒤 코드 리뷰를 맡길 모델입니다. 1순위의 한도가 부족하거나 리뷰하다 다 되면 2순위를 씁니다. 채팅의 상세 정보에서 그 채팅만 따로 정할 수 있습니다.")}</p>
    {settings ? <ReviewModelFields models={settings.defaults} providers={settings.providers} disabled={saving} onChange={save} /> : !status && <p className="muted">{t("모델 목록을 확인하는 중…")}</p>}
    <p className="muted">{t("자동으로 두면 벤치마크 점수와 남은 한도로 고릅니다. 남겨 둘 한도는 작업 자동 배정에서 정합니다.")}</p>
    {status && <span className="attachment-status" role="status">{status}</span>}
  </article>;
}

// 채팅 상세 정보에서 그 채팅이 쓸 리뷰 모델을 정한다.
export function ChatReviewModels({ chatId }: { chatId: number }): React.ReactElement {
  const { settings, saving, status, save } = useReviewModels(`/chats/${chatId}/review-models`, api);
  const own = Boolean(settings?.chat);
  return <section><h3>{t("코드 리뷰")}</h3>
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={own} disabled={saving || !settings} onChange={() => save(own ? null : settings!.defaults)} />{t("이 채팅만 리뷰 모델 따로 정하기")}</label>
    {settings && (settings.chat ? <ReviewModelFields models={settings.chat} providers={settings.providers} disabled={saving} onChange={save} /> : <p>{t("설정의 모델: {models}", { models: summary(settings.defaults, settings.providers) })}</p>)}
    <p>{t("작업을 끝낸 AI에게 “리뷰받아 줘”라고 해도 됩니다.")}</p>
    {status && <p role="status">{status}</p>}
  </section>;
}
