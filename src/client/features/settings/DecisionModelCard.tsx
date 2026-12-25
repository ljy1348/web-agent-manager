import React, { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import { DECISION_MODELS, type DecisionModelFit, type DecisionSettings } from "../../../shared/decision-models";
import type { MachineCapacity } from "../../../shared/work-routing";
import type { ConnectedComputer } from "../federation/FederationSettingsCard";
import { machineSummary } from "./WorkRoutingCard";

interface Trial { running: boolean; done: number; total: number; correct: number; medianMs: number | null; misses: string[]; error: string | null }
interface State {
  settings: DecisionSettings; machine: MachineCapacity; models: DecisionModelFit[]; recommended: string | null; runtime: boolean; install: string;
  status: "off" | "loading" | "ready" | "error"; active: string | null; detail: string; trial: Trial | null;
}

const STATUS_LABELS: Record<State["status"], string> = { off: "꺼져 있음", loading: "준비하는 중(처음에는 모델을 내려받습니다)", ready: "사용 중", error: "켜지 못함" };
const label = (id: string | null): string => id === "custom" ? "직접 띄운 서버" : DECISION_MODELS.find((model) => model.id === id)?.label ?? "없음";

// 화면에서 누를 곳을 고르는 모델을 컴퓨터마다 고르고, 한국어를 얼마나 알아듣는지 시험한다(#216).
export function DecisionModelCard({ nodes }: { nodes: ConnectedComputer[] }): React.ReactElement {
  const [target, setTarget] = useState("");
  const [state, setState] = useState<State | null>(null);
  const [choice, setChoice] = useState("auto");
  const [url, setUrl] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const path = `${target ? `/federation/nodes/${encodeURIComponent(target)}/api` : ""}/system/decision-model`;

  const load = useCallback(async (first: boolean): Promise<void> => {
    const data = await api(path) as State;
    if (!data?.settings || !Array.isArray(data.models)) throw new Error("이 컴퓨터의 WAM을 업데이트해야 합니다.");
    setState(data);
    if (first) { setChoice(data.settings.choice); setUrl(data.settings.url); }
  }, [path]);
  useEffect(() => {
    let active = true;
    setState(null); setMessage("");
    load(true).catch((error: unknown) => { if (active) setMessage(error instanceof Error ? error.message : "불러오지 못했습니다."); });
    return () => { active = false; };
  }, [load]);
  const waiting = state?.status === "loading" || state?.trial?.running === true;
  // 켜는 중이거나 시험 중일 때만 되풀이해 확인한다.
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => { load(false).catch(() => undefined); }, 2_000);
    return () => clearInterval(timer);
  }, [waiting, load]);

  async function send(suffix: string, options: RequestInit): Promise<void> {
    setSaving(true); setMessage("");
    try { setState(await api(`${path}${suffix}`, options)); } catch (error) { setMessage(error instanceof Error ? error.message : "처리하지 못했습니다."); } finally { setSaving(false); }
  }
  const apply = (enabled: boolean): Promise<void> => send("", { method: "PUT", body: JSON.stringify({ choice, url, enabled }) });

  // 고를 수 있는 항목 하나.
  function option(id: string, title: string, detail: string, disabled = false): React.ReactElement {
    return <label key={id}><input type="radio" name="decision-model" checked={choice === id} disabled={disabled} onChange={() => setChoice(id)} /><span>{title}<small>{detail}</small></span></label>;
  }

  const trial = state?.trial;
  const changed = state && (choice !== state.settings.choice || (choice === "custom" && url !== state.settings.url));
  const missing = state && !state.runtime && choice !== "custom";
  return <article className="card decision-model-card"><div className="card-top">화면 조작 모델</div>
    <p className="muted">말한 것에 맞는 버튼을 빠르게 고르는 작은 모델입니다. 그 컴퓨터 안에서만 돌아 화면 내용이 밖으로 나가지 않습니다. 꺼 두면 Claude, Codex 같은 에이전트가 직접 고르며, 더 느립니다.</p>
    {nodes.length > 0 && <select aria-label="컴퓨터" value={target} onChange={(event) => setTarget(event.target.value)}><option value="">이 컴퓨터</option>{nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}</select>}
    {!state && <p className="muted" role="status">{message || "사양을 확인하는 중…"}</p>}
    {state && <>
      <p className="muted">{machineSummary(state.machine)}</p>
      <p role="status"><strong>{STATUS_LABELS[state.status]}</strong>{state.active ? ` · ${label(state.active)}` : ""}{state.status === "error" && state.detail ? ` · ${state.detail}` : ""}</p>
      <fieldset className="decision-model-list" aria-label="모델">
        {option("auto", "자동", state.recommended ? `지금 추천: ${label(state.recommended)}` : "지금은 빠르게 돌릴 수 있는 모델이 없어 에이전트가 직접 고릅니다")}
        {DECISION_MODELS.map((model) => {
          const fit = state.models.find((item) => item.id === model.id);
          return option(model.id, `${model.label} · ${(model.bytes / 1000 ** 3).toFixed(1)}GB`, `${model.note}. ${fit ? `${fit.fit === "slow" ? "느림. " : ""}${fit.reason}` : "이 컴퓨터의 WAM에는 없는 모델"}`, !fit || (fit.fit === "impossible" && state.active !== model.id));
        })}
        {option("custom", "직접 띄운 서버", "Kev처럼 /v1/systemone 형식을 쓰는 서버의 내부망 주소")}
      </fieldset>
      {choice === "custom" && <input type="text" aria-label="서버 주소" placeholder="http://127.0.0.1:8009" value={url} onChange={(event) => setUrl(event.target.value)} />}
      {missing && <p className="muted">먼저 그 컴퓨터에 llama.cpp를 설치하세요: {state.install.startsWith("http") ? <a href={state.install} target="_blank" rel="noreferrer">설치 방법</a> : <code>{state.install}</code>}</p>}
      <div className="slack-settings-actions">
        {(!state.settings.enabled || changed || state.status === "error") && <button type="button" className="primary" disabled={saving || Boolean(missing) || trial?.running} onClick={() => void apply(true)}>{state.settings.enabled && changed ? "바꾸기" : "켜기"}</button>}
        {state.settings.enabled && <button type="button" disabled={saving || trial?.running} onClick={() => void apply(false)}>끄기</button>}
        {state.status === "ready" && !changed && <button type="button" disabled={saving || trial?.running} onClick={() => void send("/trial", { method: "POST" })}>한국어 시험</button>}
        {message && <span className="attachment-status" role="alert">{message}</span>}
      </div>
      {trial && <div role="status"><p>{trial.running ? `시험 중 ${trial.done}/${trial.total}` : `${trial.done}개 중 ${trial.correct}개 맞힘`}{trial.medianMs !== null ? ` · 한 번에 ${(trial.medianMs / 1000).toFixed(2)}초` : ""}{!trial.running && !trial.error && trial.done < trial.total ? " · 느려서 1분에 멈춤" : ""}{trial.error ? ` · ${trial.error}` : ""}</p>
        {!trial.running && trial.misses.length > 0 && <details><summary>틀린 것 {trial.misses.length}개</summary><ul className="decision-model-misses">{trial.misses.map((miss) => <li key={miss}>{miss}</li>)}</ul></details>}</div>}
    </>}
  </article>;
}
