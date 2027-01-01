import React, { useState } from "react";
import { ExternalLink, RotateCcw, Square } from "lucide-react";
import { api } from "../api";
import type { Json } from "../types";
import { ApprovalCard } from "./ApprovalCard";
import { needsAnswer } from "../lib/approvals";
import { serverLabel, serverList, t, tLabel } from "../lib/i18n";

// 나눈 작업 하나의 상태를 배지 문구와 색으로 바꾼다.
export function orchestrationTaskActivity(task: Json, tasks: Json[], needsApproval = false): { label: string; className: string } {
  if (task.status === "completed") return { label: t("완료"), className: "completed" };
  if (task.status === "failed") return { label: t("실패"), className: "error" };
  if (task.status === "cancelled") return { label: t("취소됨"), className: "stopped" };
  if (task.status === "running") {
    if (task.question) return { label: t("답변 대기"), className: "needs-approval" };
    if (needsApproval) return { label: t("권한 요청"), className: "needs-approval" };
    return task.note ? { label: t("기다리는 중"), className: "stopped" } : { label: t("작업 중"), className: "working" };
  }
  const before = (task.dependsOn as string[]).map((key) => tasks.find((item) => item.key === key)).filter((item) => item && item.status !== "completed") as Json[];
  if (before.some((item) => ["failed", "cancelled"].includes(item.status))) return { label: t("시작 못 함"), className: "stopped" };
  return { label: before.length ? t("순서 대기") : t("시작 대기"), className: "stopped" };
}

// 묶음 전체의 상태. 끝났어도 못 한 작업이 있으면 완료로 뭉뚱그리지 않는다.
export function orchestrationActivity(item: Json): { label: string; className: string } {
  const tasks = item.tasks as Json[];
  if (item.status === "cancelled") return { label: t("취소됨"), className: "stopped" };
  if (tasks.some((task) => task.question)) return { label: t("답변 대기"), className: "needs-approval" };
  if (item.status === "running") return item.enabled || tasks.some((task) => task.status === "running") ? { label: t("진행 중"), className: "working" } : { label: t("꺼져서 멈춤"), className: "stopped" };
  return tasks.every((task) => task.status === "completed") ? { label: t("완료"), className: "completed" } : { label: t("일부 못 함"), className: "needs-approval" };
}

interface OrchestrationCardProps {
  item: Json;
  approvals: Json[];
  decide: (id: string, decision: string, answer?: string) => Promise<void>;
  onOpenChat: (chatId: number) => void;
  onChanged: () => Promise<void>;
}

// 나눠 맡긴 작업 묶음 하나. 작업마다 어디서 무엇으로 하는지 보여 주고, 멈추기·다시 하기·답하기를 할 수 있다(#170).
export function OrchestrationCard({ item, approvals, decide, onOpenChat, onChanged }: OrchestrationCardProps): React.ReactElement {
  const [acting, setActing] = useState(false);
  const [error, setError] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const tasks = item.tasks as Json[];
  const activity = orchestrationActivity(item);
  const done = tasks.filter((task) => task.status === "completed").length;
  // 다른 컴퓨터 화면을 보는 중이면 그 컴퓨터가 연결한 또 다른 컴퓨터는 여기에서 열 수 없다.
  const nested = Boolean(new URLSearchParams(window.location.search).get("node"));

  async function run(path: string, body: Json): Promise<void> {
    setActing(true); setError("");
    try { await api(`/orchestrations/${item.id}/${path}`, { method: "POST", body: JSON.stringify(body) }); await onChanged(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("처리하지 못했습니다."));
    } finally { setActing(false); }
  }
  // 하던 작업이 멈추므로 확인을 받는다.
  function cancel(task?: Json): void {
    if (window.confirm(task ? t("\"{title}\" 작업을 멈출까요?\n\n지금까지 커밋한 내용은 브랜치에 남습니다.", { title: task.title }) : t("\"{title}\"의 남은 작업을 모두 멈출까요?\n\n지금까지 커밋한 내용은 브랜치에 남습니다.", { title: item.title }))) void run("act", { action: "cancel", ...(task ? { task: task.key } : {}) });
  }

  return <article className={`subagent-item orchestration ${activity.className}`}>
    <div className="subagent-item-head">
      <div className="subagent-item-identity"><strong>{item.title}</strong></div>
      <span className={`activity-chip ${activity.className}`}>{activity.label}</span>
    </div>
    <div className="orchestration-progress" role="progressbar" aria-label={t("끝난 작업")} aria-valuemin={0} aria-valuemax={tasks.length} aria-valuenow={done}><i style={{ width: `${done / tasks.length * 100}%` }} /></div>
    <div className="subagent-item-meta"><span>{t("{count}개 중 {done}개 완료", { count: tasks.length, done })}</span>{item.branch && <span className="subagent-tag mono">{item.branch}</span>}</div>
    <ol className="orchestration-tasks">
      {tasks.map((task) => {
        const taskApprovals = task.nodeId ? [] : approvals.filter((approval) => needsAnswer(approval) && Number(approval.chat_id) === Number(task.chatId));
        const state = orchestrationTaskActivity(task, tasks, taskApprovals.some((approval) => approval.status === "pending"));
        const before = (task.dependsOn as string[]).map((key) => tasks.find((other) => other.key === key)?.title ?? key);
        return <li key={task.key}>
          <div className="orchestration-task-head"><strong>{task.title}</strong><span className={`activity-chip ${state.className}`}>{state.label}</span></div>
          {task.provider && <p title={serverList(task.reasons, task.reasonTexts)}>{t("{computer} · {model} · {account} 계정", { computer: tLabel(task.computer), model: [task.providerLabel, tLabel(task.model)].filter(Boolean).join(" "), account: tLabel(task.account) })}{task.attempt > 1 ? ` · ${t("{number}번째 시도", { number: task.attempt })}` : ""}</p>}
          {task.status === "waiting" && before.length > 0 && <p>{t("먼저 할 작업: {tasks}", { tasks: before.join(", ") })}</p>}
          {task.note && <p>{serverLabel(task.note, task.messageText)}</p>}
          {task.error && <div className="subagent-item-error">{serverLabel(task.error, task.messageText)}</div>}
          {task.question && <form className="orchestration-answer" onSubmit={(event) => { event.preventDefault(); void run("answer", { questionId: task.question.id, answer: answers[task.question.id] }); }}>
            <p className="subagent-item-question"><strong>{t("질문")}</strong>{task.question.question}</p>
            <textarea rows={2} aria-label={t("{title} 질문에 답하기", { title: task.title })} placeholder={t("여기서 바로 답할 수 있습니다")} value={answers[task.question.id] ?? ""} onChange={(event) => setAnswers((current) => ({ ...current, [task.question.id]: event.target.value }))} />
            <button type="submit" className="primary" disabled={acting || !answers[task.question.id]?.trim()}>{t("답하기")}</button>
          </form>}
          {taskApprovals.map((approval) => <ApprovalCard key={approval.id} item={approval} decide={decide} />)}
          <div className="orchestration-task-actions">
            {task.chatId && !task.nodeId && <button type="button" onClick={() => onOpenChat(Number(task.chatId))}><ExternalLink size={13} aria-hidden="true" />{t("채팅 열기")}</button>}
            {task.chatId && task.nodeId && !nested && <a href={`/?node=${encodeURIComponent(task.nodeId)}&chat=${task.chatId}`}><ExternalLink size={13} aria-hidden="true" />{t("채팅 열기")}</a>}
            {["waiting", "running"].includes(task.status) && item.status === "running" && <button type="button" disabled={acting} onClick={() => cancel(task)}><Square size={12} aria-hidden="true" />{t("멈추기")}</button>}
            {["failed", "cancelled"].includes(task.status) && item.status !== "cancelled" && <button type="button" disabled={acting || !item.enabled} title={item.enabled ? undefined : t("채팅 상세에서 오케스트레이션을 켜야 합니다")} onClick={() => void run("act", { action: "retry", task: task.key })}><RotateCcw size={13} aria-hidden="true" />{t("다시 하기")}</button>}
          </div>
        </li>;
      })}
    </ol>
    {error && <div className="subagent-item-error" role="alert">{error}</div>}
    {item.status === "running" && <div className="subagent-item-actions"><button type="button" disabled={acting} onClick={() => cancel()}><Square size={13} aria-hidden="true" />{t("전체 멈추기")}</button></div>}
  </article>;
}
