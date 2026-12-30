import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import { api, getActiveFederationNode } from "../../api";
import { lastView, rememberView } from "../../lib/last-view";
import { delegationActivity, isDelegationForChat } from "../../components/SubagentManager";
import { elapsedLabel, formatUsageResetAt } from "../../lib/format";
import { isNotRepository } from "../../lib/git-repository";
import type { Json } from "../../types";
import { AssignmentPanel } from "./AssignmentPanel";
import { DeviceTestPanel } from "./DeviceTestPanel";
import { SecurityScanPanel } from "./SecurityScanPanel";
import { GoalPanel } from "./GoalPanel";
import { LimitHandoverToggle } from "./LimitHandover";
import type { ContinueTarget } from "../../components/ContinueChatDialog";
import { PrWatchToggle } from "./PrWatchToggle";
import { ChatReviewModels } from "../settings/ReviewModels";
import { t, tLabel } from "../../lib/i18n";

// 넓은 화면에서 상세 정보 칸을 채팅 옆에 늘 펼쳐 두는 최소 폭.
export const DETAIL_PANEL_DOCKED_QUERY = "(min-width: 1280px)";
const CHANGED_FILES_POLL_MS = 20_000;
const VISIBLE_CHANGED_FILES = 8;

// 미디어 조건이 지금 맞는지 알려 주고 창 크기가 바뀌면 다시 그린다.
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = (): void => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

// 채팅 작업공간에서 아직 커밋하지 않은 파일을 읽는다. Git 저장소가 아니면 null이라 칸을 숨긴다.
function useChangedFiles(projectId: number | undefined, chatId: number | undefined, busy: boolean): Json[] | null {
  const key = `changed-files:${projectId}:${chatId}`;
  const [files, setFiles] = useState<Json[] | null>(() => lastView(key));
  useEffect(() => { setFiles(lastView(key)); }, [key]);
  useEffect(() => {
    if (!projectId || !chatId) return;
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
  }, [projectId, chatId, busy]);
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

// 큰 작업을 여러 에이전트에게 나눠 맡기는 기능을 채팅마다 켜고 끈다(#170).
function OrchestrationToggle({ chat, onChanged, onOpen }: { chat: Json; onChanged: () => Promise<void> | void; onOpen?: () => void }): React.ReactElement {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const enabled = Boolean(chat.orchestration_enabled);
  async function toggle(): Promise<void> {
    setSaving(true); setError("");
    try { await api(`/chats/${chat.id}/orchestration`, { method: "PUT", body: JSON.stringify({ enabled: !enabled }) }); await onChanged(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setSaving(false); }
  }
  return <section><h3>{t("오케스트레이션")}</h3>
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void toggle()} />{t("큰 작업을 여러 에이전트에게 나눠 맡기기")}</label>
    <p>{enabled ? t("여러 계정의 한도를 함께 씁니다. 꺼도 하던 작업은 끝까지 합니다.") : t("켜면 에이전트가 큰 작업을 나눠 동시에 진행합니다.")}</p>
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
    {enabled && onOpen && <button type="button" className="chat-detail-more" onClick={onOpen}>{t("진행 상황 보기")}</button>}
  </section>;
}

// 작업 폴더 밖의 파일을 묻지 않고 쓰게 할지 채팅마다 정한다(#293).
function OutsideAccessToggle({ chat, onChanged }: { chat: Json; onChanged: () => Promise<void> | void }): React.ReactElement {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const enabled = Boolean(chat.allow_outside);
  async function toggle(): Promise<void> {
    setSaving(true); setError("");
    try { await api(`/chats/${chat.id}/outside-access`, { method: "PUT", body: JSON.stringify({ enabled: !enabled }) }); await onChanged(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setSaving(false); }
  }
  return <section><h3>{t("작업 폴더 밖 접근")}</h3>
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void toggle()} />{t("이 채팅은 모든 폴더 항상 허용")}</label>
    <p>{enabled ? t("다른 폴더의 파일도 묻지 않고 읽고 고칩니다.") : t("새 폴더에 접근할 때마다 묻습니다. 모든 채팅에 허용하려면 설정에서 켜세요.")}</p>
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
  </section>;
}

// AI가 브라우저에서 결제까지 묻지 않고 하게 할지 채팅마다 정한다(#346).
function BrowserAutoToggle({ chat, onChanged }: { chat: Json; onChanged: () => Promise<void> | void }): React.ReactElement {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const enabled = Boolean(chat.browser_auto);
  async function toggle(): Promise<void> {
    setSaving(true); setError("");
    try { await api(`/chats/${chat.id}/browser-auto`, { method: "PUT", body: JSON.stringify({ enabled: !enabled }) }); await onChanged(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setSaving(false); }
  }
  return <section><h3>{t("AI 브라우저")}</h3>
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void toggle()} />{t("이 채팅은 결제까지 자동 허용")}</label>
    <p>{enabled ? t("사이트 접속, 카드 정보 입력, 결제를 묻지 않고 합니다. 실제로 돈이 나갈 수 있습니다.") : t("처음 쓰는 사이트와 결제 단계에서만 묻습니다. 설정에서 모든 채팅에 허용했으면 이 채팅도 묻지 않습니다.")}</p>
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
  </section>;
}

interface ChatDetailPanelProps {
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
  docked: boolean;
  onClose: () => void;
  onOpenChat: (chatId: number) => void;
  onOpenSubagents?: () => void;
  onOpenProjectFile: (path: string) => void;
  onOpenGit?: () => void;
  controls: React.ReactNode;
  // 관리자가 이 채팅의 오케스트레이션을 켜고 끄면 목록을 다시 읽는다. 없으면 칸을 숨긴다.
  onOrchestrationChanged?: () => Promise<void> | void;
  branchControl?: React.ReactNode;
  // 목표 평가를 맡길 수 있는 공급자 목록.
  providers: Json[];
  // 한도에 걸렸을 때 이어받을 수 있는 다른 계정과 AI.
  handoverTargets: ContinueTarget[];
}

// 채팅 옆(휴대폰은 아래에서 올라오는 창)에 상태·모델·뒤 작업·바뀐 파일·한도를 모아 보여준다.
export function ChatDetailPanel(props: ChatDetailPanelProps): React.ReactElement {
  const { project, chat, activity, docked, onClose } = props;
  const files = useChangedFiles(project.projectless ? undefined : project.id, chat.id, props.busy);
  const background = props.delegations.filter((item) => isDelegationForChat(item, Number(chat.id))
    && ["working", "needs-approval"].includes(delegationActivity(item).className));
  useEffect(() => {
    if (docked) return;
    const close = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [docked, onClose]);
  return <>
    {!docked && <button type="button" className="chat-detail-backdrop" aria-label={t("상세 정보 닫기")} onClick={onClose} />}
    <aside className={`chat-detail${docked ? "" : " floating"}`} aria-label={t("상세 정보")} {...(docked ? {} : { role: "dialog", "aria-modal": true })}>
      <button type="button" className="chat-detail-close" aria-label={docked ? t("상세 정보 접기") : t("닫기")} title={docked ? t("상세 정보 접기") : t("닫기")} onClick={onClose}><X size={18} aria-hidden="true" /></button>
      <section><h3>{t("상태")}</h3><dl>
        <div><dt>{t("지금")}</dt><dd className={`activity-text ${activity?.className ?? ""}`}>{activity?.label ?? chat.status}</dd></div>
        <div><dt>{t("공급자")}</dt><dd>{props.providerLabel}{props.accountName ? ` · ${props.accountName}` : ""}</dd></div>
        <div><dt>{t("모델")}</dt><dd>{chat.model || t("감지 중…")}{props.effortLabel ? ` · ${props.effortLabel}` : ""}</dd></div>
        {chat.permission_mode && <div><dt>{t("권한")}</dt><dd>{chat.permission_mode}</dd></div>}
      </dl>{props.controls}</section>
      {props.branchControl && <section className="chat-detail-branch"><h3>{t("브랜치")}</h3>{props.branchControl}</section>}
      {props.onOrchestrationChanged && chat.origin !== "delegation" && <LimitHandoverToggle key={`handover:${chat.id}`} chat={chat} targets={props.handoverTargets} />}
      {props.onOrchestrationChanged && <OutsideAccessToggle key={`outside:${chat.id}`} chat={chat} onChanged={props.onOrchestrationChanged} />}
      {props.onOrchestrationChanged && <BrowserAutoToggle key={`browser:${chat.id}`} chat={chat} onChanged={props.onOrchestrationChanged} />}
      {props.onOrchestrationChanged && <OrchestrationToggle key={chat.id} chat={chat} onChanged={props.onOrchestrationChanged} onOpen={props.onOpenSubagents} />}
      {props.onOrchestrationChanged && chat.origin !== "delegation" && <ChatReviewModels key={`review:${chat.id}`} chatId={Number(chat.id)} />}
      {props.onOrchestrationChanged && <AssignmentPanel key={`assignment:${chat.id}`} chatId={Number(chat.id)} projectId={Number(project.id)} running={chat.status === "running"} providers={props.providers} onOpenChat={props.onOpenChat} />}
      {props.onOrchestrationChanged && <SecurityScanPanel key={`security:${chat.id}`} chatId={Number(chat.id)} running={chat.status === "running"} providers={props.providers} onOpenChat={props.onOpenChat} />}
      {props.onOrchestrationChanged && !project.projectless && <DeviceTestPanel key={`device:${chat.id}`} chatId={Number(chat.id)} />}
      {props.onOrchestrationChanged && !project.projectless && <GoalPanel key={`goal:${chat.id}`} chatId={Number(chat.id)} provider={chat.provider} running={chat.status === "running"} providers={props.providers} onOpenChat={props.onOpenChat} />}
      {props.onOrchestrationChanged && !project.projectless && <PrWatchToggle key={`pr:${chat.id}`} chatId={Number(chat.id)} />}
      {(background.length > 0 || props.nativeWorking > 0 || props.backgroundCommands.length > 0) && <section><h3>{t("뒤에서 실행 중")}</h3><ul>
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
    </aside>
  </>;
}
