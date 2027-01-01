import React, { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { api, getActiveFederationNode } from "../../api";
import { delegationActivity, isDelegationForChat } from "../../components/SubagentManager";
import { elapsedLabel, formatUsageResetAt } from "../../lib/format";
import { isNotRepository } from "../../lib/git-repository";
import { lastView, rememberView } from "../../lib/last-view";
import type { Json } from "../../types";
import { NoticeMark, useDetailNotice, useDetailVisible, type DetailNotice } from "./detail-tabs";
import { t, tLabel } from "../../lib/i18n";

const CHANGED_FILES_POLL_MS = 20_000;
const VISIBLE_CHANGED_FILES = 8;

// 채팅 작업공간에서 아직 커밋하지 않은 파일을 읽는다. Git 저장소가 아니면 null이라 칸을 숨긴다.
function useChangedFiles(projectId: number | undefined, chatId: number | undefined, busy: boolean): Json[] | null {
  const key = `changed-files:${projectId}:${chatId}`;
  const [files, setFiles] = useState<Json[] | null>(() => lastView(key));
  const visible = useDetailVisible();
  useEffect(() => { setFiles(lastView(key)); }, [key]);
  useEffect(() => {
    if (!projectId || !chatId || !visible) return;
    let active = true;
    const load = (): void => {
      if (document.visibilityState === "hidden") return;
      const node = getActiveFederationNode();
      void api(`/projects/${projectId}/git/changes?chatId=${chatId}&stats=1`)
        .then((data) => { if (!active) return; const next = Array.isArray(data.changes) ? data.changes : null; rememberView(key, next, node); setFiles(next); if (isNotRepository(data)) window.clearInterval(timer); })
        .catch((error) => { if (!active) return; setFiles(null); if (isNotRepository(error)) window.clearInterval(timer); });
    };
    // 답변이 끝나면 busy가 바뀌어 한 번 더 읽으므로, 작업 중일 때만 주기적으로 확인한다. Git 저장소가 아니면 그만둔다(#160).
    const timer = busy ? window.setInterval(load, CHANGED_FILES_POLL_MS) : undefined;
    load();
    return () => { active = false; window.clearInterval(timer); };
  }, [projectId, chatId, busy, visible]);
  return files;
}

// 파일 상태를 줄 수로, 줄 수가 없으면 새 파일·삭제 같은 말로 보여준다.
function changeSummary(change: Json): React.ReactNode {
  if (typeof change.additions === "number" && typeof change.deletions === "number") {
    return <><i className="added">+{change.additions}</i> <i className="deleted">−{change.deletions}</i></>;
  }
  const status = `${change.indexStatus ?? ""}${change.worktreeStatus ?? ""}`;
  return status.includes("?") ? t("새 파일||파일 상태") : status.includes("D") ? t("삭제||파일 상태") : t("수정||파일 상태");
}

export interface ChatStatusProps {
  project: Json;
  chat: Json;
  activity: { label: string; className: string } | null;
  accountName: string;
  providerLabel: string;
  effortLabel?: string;
  busy: boolean;
  usageWindows: Json[];
  usageWindowLabels?: Record<string, string>;
  delegations: Json[];
  nativeWorking: number;
  backgroundCommands: Json[];
  onOpenChat: (chatId: number) => void;
  onOpenSubagents?: () => void;
  onOpenProjectFile: (path: string) => void;
  onOpenGit?: () => void;
  controls: React.ReactNode;
  branchControl?: React.ReactNode;
}

// 상태 탭: 다른 탭의 알림, 지금 상태와 모델, 브랜치, 뒤에서 도는 일, 바뀐 파일, 한도를 보여준다.
export function ChatStatusTab({ notices, onOpenNotice, ...props }: ChatStatusProps & { titled: boolean; notices: DetailNotice[]; onOpenNotice: (notice: DetailNotice) => void }): React.ReactElement {
  const { project, chat, activity } = props;
  const files = useChangedFiles(project.projectless ? undefined : project.id, chat.id, props.busy);
  const background = props.delegations.filter((item) => isDelegationForChat(item, Number(chat.id))
    && ["working", "needs-approval"].includes(delegationActivity(item).className));
  // 다른 탭을 보는 동안에도 맡긴 채팅이 승인을 기다리는 것을 알 수 있게 한다.
  const waiting = useDetailNotice(t("뒤에서 실행 중"), background.some((item) => delegationActivity(item).className === "needs-approval") ? "need" : null);
  return <>
    {notices.length > 0 && <ul className="chat-detail-notices" aria-label={t("다른 탭에서 확인할 것")}>{notices.map((notice) => <li key={`${notice.title} ${notice.text}`}>
      <button type="button" title={`${notice.title} · ${notice.text}`} onClick={() => onOpenNotice(notice)}><span><NoticeMark kind={notice.kind} /> <strong>{notice.title}</strong> {notice.text}</span><ChevronRight size={16} aria-hidden="true" /></button>
    </li>)}</ul>}
    <section>{props.titled && <h3>{t("상태")}</h3>}<dl>
      <div><dt>{t("지금")}</dt><dd className={`activity-text ${activity?.className ?? ""}`}>{activity?.label ?? chat.status}</dd></div>
      <div><dt>{t("공급자")}</dt><dd>{props.providerLabel}{props.accountName ? ` · ${props.accountName}` : ""}</dd></div>
      <div><dt>{t("모델")}</dt><dd>{chat.model || t("감지 중…")}{props.effortLabel ? ` · ${props.effortLabel}` : ""}</dd></div>
      {chat.permission_mode && <div><dt>{t("권한")}</dt><dd>{chat.permission_mode}</dd></div>}
    </dl>{props.controls}</section>
    {props.branchControl && <section className="chat-detail-branch"><h3>{t("브랜치")}</h3>{props.branchControl}</section>}
    {(background.length > 0 || props.nativeWorking > 0 || props.backgroundCommands.length > 0) && <section ref={waiting}><h3>{t("뒤에서 실행 중")}</h3><ul>
      {background.map((item) => {
        const state = delegationActivity(item);
        return <li key={item.id}><button type="button" onClick={() => props.onOpenChat(Number(item.target_chat_id))}><span>{item.target_title || t("채팅 #{id}", { id: item.target_chat_id })}</span><b className={`activity-text ${state.className}`}>{state.label}</b></button></li>;
      })}
      {props.nativeWorking > 0 && <li><button type="button" disabled={!props.onOpenSubagents} onClick={props.onOpenSubagents}><span>{t("{provider} 서브 에이전트", { provider: props.providerLabel })}</span><b className="activity-text working">{t("{count}개", { count: props.nativeWorking })}</b></button></li>}
      {props.backgroundCommands.map((command) => <li key={command.id}><div title={command.label}><span>{command.label}</span><b>{elapsedLabel(command.startedAt)}</b></div></li>)}
    </ul></section>}
    {files && <section><h3>{t("바뀐 파일")}{files.length > 0 && <small>{files.length}</small>}</h3>
      {files.length === 0 ? <p>{t("커밋하지 않은 변경이 없습니다.")}</p> : <ul className="chat-detail-files">
        {files.slice(0, VISIBLE_CHANGED_FILES).map((change) => <li key={change.path}><button type="button" title={change.path} disabled={String(change.worktreeStatus).includes("D") || String(change.path).endsWith("/")} onClick={() => props.onOpenProjectFile(String(change.path))}>
          <span>{String(change.path).replace(/\/$/, "").split("/").pop()}</span><b>{changeSummary(change)}</b></button></li>)}
      </ul>}
      {files.length > 0 && props.onOpenGit && <button type="button" className="chat-detail-more" onClick={props.onOpenGit}>{files.length > VISIBLE_CHANGED_FILES ? t("외 {count}개 · 변경 내용 보기", { count: files.length - VISIBLE_CHANGED_FILES }) : t("변경 내용 보기")}</button>}
    </section>}
    {props.usageWindows.length > 0 && <section><h3>{t("{provider} 한도", { provider: props.providerLabel })}</h3>
      {props.usageWindows.filter((window) => typeof window.usedPercent === "number").map((window) => <div className="chat-detail-usage" key={window.id}>
        <div><span>{tLabel(props.usageWindowLabels?.[window.id] || window.label || t("사용량"))}</span><b className={window.usedPercent >= 80 ? "hot" : ""}>{window.usedPercent}%</b></div>
        <div className="chat-detail-bar"><i className={window.usedPercent >= 80 ? "hot" : ""} style={{ width: `${Math.min(100, Math.max(0, window.usedPercent))}%` }} /></div>
        {window.resetAt && <small>{t("{time} 초기화", { time: formatUsageResetAt(window.resetAt) })}</small>}
      </div>)}
    </section>}
  </>;
}
