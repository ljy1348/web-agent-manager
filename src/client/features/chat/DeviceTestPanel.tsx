import React, { useEffect, useState } from "react";
import { api } from "../../api";
import { quickApi } from "../../lib/detail-views";
import { isDeviceTestActive, type DeviceTestRun, type DeviceTestState } from "../../../shared/device-tests";
import { useDetailNotice } from "./detail-tabs";
import { serverLabel, t, tLabel } from "../../lib/i18n";

const REFRESH_MS = 5_000;
const STATUS: Record<DeviceTestRun["status"], string> = { sending: t("코드 보내는 중"), running: t("시험 중"), passed: t("통과"), failed: t("실패"), stopped: t("멈춤") };
const STEP: Record<string, string> = { pending: t("대기"), running: t("진행 중"), passed: t("통과"), failed: t("실패"), skipped: t("하지 않음") };
const duration = (seconds: number): string => seconds < 60 ? t("{count}초", { count: seconds }) : t("{minutes}분 {seconds}초", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });

// 시험 한 번의 단계와 실패한 시험, 마지막 출력을 보여준다.
function RunView({ run, saving, onStop }: { run: DeviceTestRun; saving: boolean; onStop: () => void }): React.ReactElement {
  const active = isDeviceTestActive(run.status);
  return <li className="device-test-run">
    <p role="status"><b className={run.status === "failed" ? "hot" : ""}>{tLabel(run.name)}: {run.offline ? t("연결 끊김, 다시 기다리는 중") : active && run.stopping ? t("멈추는 중") : STATUS[run.status]}</b> <small>{run.commit ? t("커밋 {id}", { id: run.commit.slice(0, 8) }) : run.commit === "" && t("커밋 없이 폴더의 파일")}</small></p>
    {run.error && <p className="chat-detail-error">{serverLabel(run.error)}</p>}
    <ul className="assignment-checks">{run.steps.map((step, index) => <li key={index}><div><span>{step.command}</span><b className={step.status === "failed" ? "hot" : ""}>{STEP[step.status]}{step.seconds !== null && ` · ${duration(step.seconds)}`}</b></div></li>)}</ul>
    {run.failures.length > 0 && <details open><summary>{t("실패한 시험 {count}개", { count: run.failures.length })}</summary><p className="goal-panel-text">{run.failures.join("\n")}</p></details>}
    {run.tail && <details><summary>{t("마지막 출력")}</summary><pre className="goal-panel-text">{run.tail}</pre></details>}
    {active && !run.stopping && <button type="button" className="work-stop" disabled={saving} onClick={onStop}>{t("{name} 시험 멈추기", { name: tLabel(run.name) })}</button>}
  </li>;
}

// 커밋한 코드를 연결된 맥·윈도우에 보내 시험하고 결과를 본다(#306).
export function DeviceTestPanel({ chatId }: { chatId: number }): React.ReactElement | null {
  const [tests, setTests] = useState<DeviceTestState | null>(null);
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [draft, setDraft] = useState<{ prepare: string; tests: string; agentAllowed: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const testing = tests?.runs.filter((run) => isDeviceTestActive(run.status)) ?? [];
  const active = testing.length > 0;
  const section = useDetailNotice(t("연결된 컴퓨터에서 시험"), active ? "working" : null, testing.map((run) => tLabel(run.name)).join(", "));
  useEffect(() => {
    let current = true;
    const load = (): void => {
      if (document.visibilityState === "hidden") return;
      // 이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다.
      void quickApi(`/chats/${chatId}/device-tests`).then((data) => { if (current && data.tests) setTests(data.tests); }).catch(() => undefined);
    };
    load();
    // 에이전트가 시작한 시험도 보이도록 쉬는 동안에도 가끔 확인한다.
    const timer = window.setInterval(load, active ? REFRESH_MS : REFRESH_MS * 6);
    return () => { current = false; window.clearInterval(timer); };
  }, [chatId, active]);
  if (!tests) return null;

  async function send(path: string, options: RequestInit): Promise<boolean> {
    setSaving(true); setError("");
    try { setTests((await api(`/chats/${chatId}/device-tests${path}`, options)).tests); return true; } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
      // 다른 창에서 바꾼 명령이나 멈추는 중인 상태를 바로 보여준다.
      void quickApi(`/chats/${chatId}/device-tests`).then((data) => { if (data.tests) setTests(data.tests); }).catch(() => undefined);
      return false;
    } finally { setSaving(false); }
  }
  const picked = (chosen ?? tests.computers.filter((item) => item.id && item.online).map((item) => item.id)).filter((id) => tests.computers.some((item) => item.id === id && item.online));
  const edit = (): void => setDraft({ prepare: tests.commands.prepare, tests: tests.commands.tests.join("\n"), agentAllowed: tests.agentAllowed });
  const commands = (value: { prepare: string; tests: string }) => ({ prepare: value.prepare, tests: value.tests.split("\n") });
  // 화면에 보이는 명령을 함께 보내, 본 것과 다른 명령은 실행되지 않게 한다.
  const start = (): Promise<boolean> => send("", { method: "POST", body: JSON.stringify({ computers: picked, commands: tests.commands }) });
  const ready = tests.commands.tests.length > 0;
  const others = tests.computers.some((item) => item.id);
  return <section ref={section} className="goal-panel assignment-panel device-test-panel"><h3>{t("연결된 컴퓨터에서 시험")}</h3>
    <p>{t("커밋한 코드를 보내 맥이나 윈도우에서 시험합니다. 커밋이 없는 프로젝트는 지금 파일을 보냅니다. 그 컴퓨터에서 쓰던 폴더는 건드리지 않습니다.")}</p>
    {!draft && <>
      {ready && <p className="goal-panel-text device-test-commands">{[tests.commands.prepare, ...tests.commands.tests].filter(Boolean).join("\n")}</p>}
      {!ready && <p>{t("실행할 시험 명령을 먼저 정해 주세요.")}</p>}
      {!others && <p>{t("연결된 다른 컴퓨터가 없습니다.")}</p>}
      {ready && tests.computers.map((item) => <label key={item.id} className="chat-detail-switch"><input type="checkbox" disabled={!item.online || saving} checked={picked.includes(item.id)} onChange={(event) => setChosen(event.target.checked ? [...picked, item.id] : picked.filter((id) => id !== item.id))} /><span>{tLabel(item.name)}{!item.online && <small> {t("연결 안 됨")}</small>}</span></label>)}
      {ready && <button type="button" className="primary assignment-go" disabled={saving || !picked.length} onClick={() => void start()}>{t("시험 시작")}</button>}
      <button type="button" className="chat-detail-more" disabled={saving} onClick={edit}>{ready ? t("시험 명령 바꾸기") : t("시험 명령 정하기")}</button>
    </>}
    {draft && <form onSubmit={(event) => { event.preventDefault(); void send("/settings", { method: "PUT", body: JSON.stringify({ commands: commands(draft), agentAllowed: draft.agentAllowed }) }).then((ok) => { if (ok) setDraft(null); }); }}>
      <label>{t("준비 명령")}<textarea rows={2} spellCheck={false} autoCapitalize="off" value={draft.prepare} placeholder="npm ci" onChange={(event) => setDraft({ ...draft, prepare: event.target.value.replace(/\n/g, " ") })} /></label>
      <label>{t("시험 명령 (한 줄에 하나)")}<textarea rows={4} spellCheck={false} autoCapitalize="off" value={draft.tests} placeholder="npm test" onChange={(event) => setDraft({ ...draft, tests: event.target.value })} /></label>
      <label className="chat-detail-switch"><input type="checkbox" checked={draft.agentAllowed} onChange={(event) => setDraft({ ...draft, agentAllowed: event.target.checked })} /><span>{t("AI가 이 명령으로 시험을 시작하게 허용")}</span></label>
      <div className="goal-panel-actions"><button type="button" disabled={saving} onClick={() => { setDraft(null); setError(""); }}>{t("취소")}</button><button type="submit" className="primary" disabled={saving}>{t("저장")}</button></div>
    </form>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
    {tests.runs.length > 0 && <ul className="device-test-runs" aria-label={t("시험 결과")}>{tests.runs.map((run) => <RunView key={run.id} run={run} saving={saving} onStop={() => void send(`/${run.id}`, { method: "DELETE" })} />)}</ul>}
  </section>;
}
