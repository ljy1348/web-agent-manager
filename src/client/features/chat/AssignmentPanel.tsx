import React, { useEffect, useState } from "react";
import { api, ApiError, getActiveFederationNode } from "../../api";
import { quickApi } from "../../lib/detail-views";
import { useRememberedState } from "../../lib/last-view";
import type { Json } from "../../types";
import { AssignmentDialog } from "./AssignmentDialog";
import { useDetailNotice } from "./detail-tabs";
import { serverLabel, t, tLabel } from "../../lib/i18n";

const REFRESH_MS = 10_000;
const PHASES = [["plan", t("계획")], ["build", t("구현")], ["verify", t("확인||단계")], ["package", t("제출 준비")]] as const;
const EXTEND_MINUTES = 30;

// 마감까지 남은 시간을 짧게 적는다.
export function timeLeft(deadline: string, now: number): string {
  const minutes = Math.floor((Date.parse(deadline) - now) / 60_000);
  if (minutes < 0) return t("마감이 지났습니다");
  if (minutes >= 24 * 60) return t("{days}일 {hours}시간 남음", { days: Math.floor(minutes / 60 / 24), hours: Math.floor(minutes / 60) % 24 });
  return minutes >= 60 ? t("{hours}시간 {minutes}분 남음", { hours: Math.floor(minutes / 60), minutes: minutes % 60 }) : t("{count}분 남음", { count: minutes });
}

// 과제가 지금 무엇을 하고 있는지 한 줄로 알려준다.
export function assignmentStatus(assignment: Json): string {
  if (assignment.status !== "running") return serverLabel(assignment.detail, assignment.detailText);
  if (assignment.step === "waiting") return t("계획을 확인해 주세요. 바꿀 것이 있으면 채팅에 답하세요.");
  if (assignment.phase === "plan") return assignment.step === "sending" ? t("하던 일이 끝나면 시작합니다.") : t("요구사항을 정리하고 계획을 세우는 중");
  if (assignment.phase === "build") return assignment.round > 1 ? t("확인에서 나온 문제를 고치는 중 ({number}번째)", { number: assignment.round - 1 }) : t("계획대로 만드는 중");
  if (assignment.phase === "verify") return t("코드를 새로 받아 다른 에이전트가 확인하는 중");
  return t("문서와 남은 일을 정리하는 중");
}

function checkLabel(check: Json): string {
  if (check.state === "pending" || check.state === "running") return t("확인 중");
  return check.verdict === "met" ? t("통과") : check.verdict === "unmet" ? t("문제 있음") : t("확인 못 함");
}

// 제한시간이 있는 과제를 계획부터 제출 준비까지 맡긴다(#211).
export function AssignmentPanel({ chatId, projectId, running, providers, onOpenChat }: { chatId: number; projectId: number; running: boolean; providers: Json[]; onOpenChat: (chatId: number) => void }): React.ReactElement | null {
  const [assignment, setAssignment] = useRememberedState<Json | null | undefined>(`assignment:${chatId}`, undefined);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const active = assignment?.status === "running";
  const section = useDetailNotice(t("과제 모드"), !active ? null : assignment!.step === "waiting" ? "need" : "working", active ? assignmentStatus(assignment!) : "");
  useEffect(() => {
    let current = true;
    const load = (): void => {
      if (document.visibilityState === "hidden") return;
      setNow(Date.now());
      // 이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다.
      void quickApi(`/chats/${chatId}/assignment`).then((data) => { if (current && "assignment" in data) setAssignment(data.assignment); }).catch((caught) => { if (current && caught instanceof ApiError && caught.status === 404) setAssignment(undefined); });
    };
    load();
    const timer = active ? window.setInterval(load, REFRESH_MS) : undefined;
    return () => { current = false; window.clearInterval(timer); };
  }, [chatId, active]);
  if (assignment === undefined) return null;

  async function send(path: string, options: RequestInit): Promise<void> {
    setSaving(true); setError("");
    try { setAssignment((await api(`/chats/${chatId}/assignment${path}`, options)).assignment); setNow(Date.now()); } catch (caught) { setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다.")); } finally { setSaving(false); }
  }
  async function download(): Promise<void> {
    setError("");
    try {
      const { filename, content } = await api(`/chats/${chatId}/assignment/transcript`);
      const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
      const link = document.createElement("a"); link.href = url; link.download = filename; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("내려받지 못했습니다.")); }
  }
  const expired = Boolean(assignment && Date.parse(assignment.deadlineAt) <= now);
  const current = PHASES.findIndex(([id]) => id === assignment?.phase);
  const done = assignment?.status === "done";
  return <section ref={section} className="goal-panel assignment-panel"><h3>{t("과제 모드")}{active && <small>{timeLeft(assignment.deadlineAt, now)}</small>}</h3>
    {!assignment && <p>{t("제한시간이 있는 과제를 계획하고 만든 뒤, 다른 에이전트가 코드를 새로 받아 확인합니다.")}</p>}
    {assignment && <>
      <ol className="assignment-phases" aria-label={t("진행 단계")}>{PHASES.map(([id, label], index) => <li key={id} className={done || index < current ? "done" : index === current ? "current" : ""} aria-current={!done && index === current ? "step" : undefined}>{label}</li>)}</ol>
      <p role="status">{assignmentStatus(assignment)}</p>
      {active && assignment.step === "waiting" && <button type="button" className="primary assignment-go" disabled={saving} onClick={() => void send("/resume", { method: "POST", body: "{}" })}>{t("이대로 진행")}</button>}
      {active && <button type="button" className="work-stop" disabled={saving} onClick={() => void send("", { method: "DELETE" })}>{t("과제 진행 멈추기")}</button>}
      {assignment.checks.length > 0 && <ul className="assignment-checks">{assignment.checks.map((check: Json) => {
        // 다른 컴퓨터의 채팅은 이 컴퓨터 화면에서만 주소로 열 수 있다.
        const link = check.place && check.chatId && !getActiveFederationNode() ? `/?node=${encodeURIComponent(check.place)}&chat=${check.chatId}` : null;
        const content = <><span>{tLabel(check.name)}</span><b className={check.verdict === "unmet" ? "hot" : ""}>{checkLabel(check)}</b></>;
        return <li key={check.place || "local"}>{link ? <a href={link}>{content}</a> : check.chatId && !check.place ? <button type="button" onClick={() => onOpenChat(check.chatId)}>{content}</button> : <div>{content}</div>}</li>;
      })}</ul>}
      {assignment.summary && <details open={done}><summary>{t("제출 전 확인할 것")}</summary><p className="goal-panel-text">{assignment.summary}</p></details>}
      {assignment.report && <details><summary>{t("마지막 확인 결과")}</summary><p className="goal-panel-text">{assignment.report.replace(/^### /gm, "")}</p></details>}
      {assignment.plan && <details open={assignment.step === "waiting" && active}><summary>{t("계획")}</summary><p className="goal-panel-text">{assignment.plan}</p></details>}
    </>}
    {assignment && !active && !done && <button type="button" className="chat-detail-more" disabled={!running || saving} onClick={() => void send("/resume", { method: "POST", body: JSON.stringify(expired ? { addMinutes: EXTEND_MINUTES } : {}) })}>{expired ? t("{count}분 늘려 이어서 하기", { count: EXTEND_MINUTES }) : t("이어서 하기")}</button>}
    {assignment && !active && <button type="button" className="chat-detail-more" onClick={() => void download()}>{t("AI 대화 기록 내려받기")}</button>}
    {!active && <button type="button" className="chat-detail-more" disabled={!running} onClick={() => { setError(""); setOpen(true); }}>{assignment ? t("새 과제 시작") : t("과제 시작하기")}</button>}
    {!active && !running && <p>{t("터미널을 시작하면 쓸 수 있습니다.")}</p>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
    {open && <AssignmentDialog chatId={chatId} projectId={projectId} providers={providers} onClose={() => setOpen(false)} onStarted={(next) => { setNow(Date.now()); setAssignment(next); }} />}
  </section>;
}
