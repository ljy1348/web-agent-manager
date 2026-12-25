import React, { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import { PROVIDER_OPTIONS } from "../../../shared/providers";
import { copyText } from "../../lib/clipboard";

interface Result { id: number; runner: string; model: string; totalMs: number; done: number; mistakes: number; steps: number[]; createdAt: string }
interface BenchmarkInfo { open: { runner: string; url: string } | null; tasks: string[]; prompt: string; results: Result[] }
const RUNNERS: Array<[string, string]> = [["quick", "바로 시키기"], ...PROVIDER_OPTIONS.map(({ id, label }): [string, string] => [id, label]), ["skydive", "Skydive"], ["person", "직접 하기"]];
const nameOf = (runner: string): string => RUNNERS.find(([id]) => id === runner)?.[1] ?? runner;
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}초`;
const HOW: Record<string, string> = { quick: "채팅에서 화면 조작을 시작하고, 과제를 하나씩 말하거나 적으세요.", skydive: "아래 글을 Skydive에 말하거나 붙여넣으세요.", person: "열린 창에서 직접 과제를 하세요." };

// 같은 과제를 누가 더 빠르고 정확하게 하는지 재서 견준다(#216).
export function ScreenBenchmarkCard({ base }: { base: string }): React.ReactElement | null {
  const [state, setState] = useState<BenchmarkInfo | null>(null);
  const [runner, setRunner] = useState("claude");
  const [model, setModel] = useState("");
  const [message, setMessage] = useState("");
  const path = `${base}/system/screen-benchmark`;
  const load = useCallback(async (): Promise<BenchmarkInfo | null> => { const data = await api(path); return Array.isArray(data?.results) ? data : null; }, [path]);
  useEffect(() => {
    let active = true; setState(null); setMessage("");
    load().then((data) => { if (active) setState(data); }).catch(() => undefined);
    return () => { active = false; };
  }, [load]);
  const open = Boolean(state?.open);
  useEffect(() => {
    if (!open) return undefined;
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void load().then((data) => { if (data) setState(data); }).catch(() => undefined); }, 3_000);
    return () => window.clearInterval(timer);
  }, [open, load]);

  async function send(run: () => Promise<BenchmarkInfo>): Promise<void> { setMessage(""); try { setState(await run()); } catch (error) { setMessage(error instanceof Error ? error.message : "처리하지 못했습니다."); } }
  if (!state) return null;
  const how = state.open && (HOW[state.open.runner] ?? `${nameOf(state.open.runner)} 채팅에서 화면 조작을 시작하고 아래 글을 보내세요.`);
  return <section className="screen-control-part"><b>속도 비교</b>
    <p className="muted">그 컴퓨터에 시험 창을 띄우고 과제 {state.tasks.length}개를 끝내는 시간을 잽니다. 누가 하든 과제는 같습니다.</p>
    <div className="screen-control-row">
      <select aria-label="누가 하는지" value={runner} onChange={(event) => setRunner(event.target.value)}>{RUNNERS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
      <input type="text" aria-label="모델 이름" placeholder="모델(선택)" maxLength={100} value={model} onChange={(event) => setModel(event.target.value)} />
      <button type="button" onClick={() => void send(() => api(path, { method: "POST", body: JSON.stringify({ runner, model }) }))}>시험 창 열기</button>
    </div>
    {state.open && <div className="screen-benchmark-open" role="status"><p>{how}</p>{state.open.runner !== "quick" && state.open.runner !== "person" && <><p className="muted">{state.prompt}</p><button type="button" onClick={() => { copyText(state.prompt); setMessage("복사했습니다."); }}>글 복사</button></>}</div>}
    {message && <p className="attachment-status" role="status">{message}</p>}
    {state.results.length > 0 && <ul className="screen-benchmark-results">{[...state.results].sort((left, right) => left.totalMs - right.totalMs).map((result) => <li key={result.id}>
      <div><b>{nameOf(result.runner)}</b>{result.model && <span className="muted"> {result.model}</span>}<small className="muted">잘못 누름 {result.mistakes} · 과제별 {result.steps.map(seconds).join(", ")}</small></div>
      <strong>{seconds(result.totalMs)}</strong><button type="button" aria-label={`${nameOf(result.runner)} ${seconds(result.totalMs)} 결과 지우기`} onClick={() => void send(() => api(`${path}/${result.id}`, { method: "DELETE" }))}>지우기</button>
    </li>)}</ul>}
  </section>;
}
