import { DIFFICULTIES, WORK_KINDS, type Difficulty, type RoutingChoice, type WorkKind } from "../../shared/work-routing";
import React, { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Bot, ChevronDown, ChevronRight, ExternalLink, Eye, Layers, LoaderCircle, MessageSquare, Pause, Play, Plus, RefreshCw, Send, Square, X } from "lucide-react";
import { api } from "../api";
import type { Json } from "../types";
import type { NativeSubagentDetail, NativeSubagentStatus, NativeSubagentSummary, SwarmSummary } from "../../shared/types";
import { useDialogHistory } from "../lib/dialog-history";
import { createClientUuid } from "../lib/client-uuid";
import { MessageBody } from "../lib/attachments";
import { compactProviderLabel } from "../lib/providers";
import { ApprovalCard } from "./ApprovalCard";
import { needsAnswer } from "../lib/approvals";
import { DiscussionView, discussionRounds } from "./DiscussionView";
import { OrchestrationCard, orchestrationActivity, orchestrationTaskActivity } from "./OrchestrationCard";
import { locale, serverLabel, serverList, t, tLabel } from "../lib/i18n";
import { stopChatMessage } from "../lib/stop-chat";

interface SubagentManagerProps {
  project: Json;
  selectedChat: Json;
  providers: Json[];
  chats: Json[];
  setSelectedChat: (chat: Json) => void;
  refreshChats: () => Promise<void>;
  interrupt: (chatId: number) => Promise<void>;
  stop: (chatId: number) => Promise<void>;
  startChat: (chatId: number) => Promise<void>;
  approvals: Json[];
  decide: (id: string, decision: string, answer?: string) => Promise<void>;
  onClose: () => void;
}

type CategoryFilter = "all" | "native" | "delegation" | "discussion";

type InlineDetailState =
  | { kind: "native"; ownerChatId: number; subagent: NativeSubagentSummary; detail: NativeSubagentDetail | null; loading: boolean; error: string }
  | { kind: "discussion"; id: string }
  | { kind: "delegation"; item: Json; messages: Json[]; loading: boolean; error: string };

// 채팅 목록 배지는 초 단위가 필요 없고, 열린 패널(3초)보다 드물게 같은 위임 API를 친다.
export const CHAT_SUBAGENT_BADGE_POLL_MS = 15_000;

// 대상 채팅의 실제 실행 상태를 사람이 읽을 수 있는 서브 에이전트 상태로 변환한다.
export function delegationActivity(item: Json): { label: string; className: string } {
  if (item.status === "failed" || item.target_status === "error") return { label: t("오류"), className: "error" };
  if (item.status === "completed") return { label: t("완료"), className: "completed" };
  if (item.target_busy) return { label: t("작업 중"), className: "working" };
  // 질문을 남긴 자식은 유휴 정리로 닫혀도 답이 오면 이어서 일하므로 '종료됨'보다 먼저 판정한다(#100).
  if (item.open_question) return { label: t("답변 대기"), className: "needs-approval" };
  if (["stopped", "error"].includes(item.target_status)) return { label: t("종료됨"), className: "stopped" };
  if (["starting", "resuming"].includes(item.target_status)) return { label: t("시작 중"), className: "working" };
  return { label: t("대기 중"), className: "idle" };
}

// 토론 전체의 진행 상태를 배지 문구와 스타일로 변환한다.
export function discussionActivity(item: Json): { label: string; className: string } {
  if (item.status === "running" && item.paused) {
    const writing = ((item.participants || []) as Json[]).some((participant) => !participant.dropped_reason && participant.turn_status !== "done");
    return { label: writing ? t("이번 라운드 뒤 멈춤") : t("멈춤||토론"), className: "needs-approval" };
  }
  if (item.status === "running") return { label: t("토론 중"), className: "working" };
  if (item.status === "failed") return { label: t("실패"), className: "error" };
  if (item.status === "cancelled") return { label: t("중단됨"), className: "stopped" };
  if (item.end_reason === "converged") return { label: t("합의"), className: "completed" };
  // 라운드를 다 써서 끝난 것은 합의가 아니므로 '완료'로 뭉뚱그리지 않는다(#99).
  if (item.end_reason === "max_rounds") return { label: item.open_issues > 0 ? t("쟁점 {count}개 남음", { count: item.open_issues }) : t("합의 미확인"), className: "needs-approval" };
  return { label: t("조기 종료"), className: "stopped" };
}

// 토론 참가자가 이번 라운드에서 어디까지 했는지 배지로 변환한다.
export function discussionParticipantActivity(discussion: Json, participant: Json): { label: string; className: string } {
  if (participant.dropped_reason) return { label: t("제외"), className: "error" };
  if (participant.turn_status === "done") return { label: t("답변함"), className: "completed" };
  if (discussion.status !== "running") return { label: t("중단됨"), className: "stopped" };
  return participant.chat_id ? { label: t("작성 중"), className: "working" } : { label: t("시작 전"), className: "idle" };
}

// 공급자 네이티브 서브에이전트·스웜 워커의 상태를 배지 문구와 스타일로 변환한다.
export function nativeSubagentActivity(status: NativeSubagentStatus): { label: string; className: string } {
  if (status === "working") return { label: t("작업 중"), className: "working" };
  if (status === "waiting") return { label: t("대기 중"), className: "idle" };
  if (status === "completed") return { label: t("완료"), className: "completed" };
  if (status === "stopped") return { label: t("종료됨"), className: "stopped" };
  if (status === "error") return { label: t("오류"), className: "error" };
  return { label: t("기록됨"), className: "idle" };
}

// 부모 채팅이 없는 CLI·MCP 직접 실행 위임인지 판정한다.
export function isParentlessDelegation(item: Json): boolean {
  return item.source_chat_id == null;
}

// 지금 열린 채팅이 부모인 위임만 남긴다.
export function isDelegationForChat(item: Json, chatId: number): boolean {
  return !isParentlessDelegation(item) && Number(item.source_chat_id) === Number(chatId);
}

// 패널 범위에 맞는 위임만 남긴다. 이 채팅 보기에서는 부모 없는 위임을 숨긴다.
export function filterDelegationsForScope(delegations: Json[], selectedChatId: number, showProjectWide: boolean): Json[] {
  if (showProjectWide) return delegations;
  return delegations.filter((item) => isDelegationForChat(item, selectedChatId));
}

// 전체 보기에서 부모 있는 위임과 직접 실행 위임을 나눈다.
export function groupDelegationsForProjectView(delegations: Json[]): { parented: Json[]; parentless: Json[] } {
  const parented: Json[] = [];
  const parentless: Json[] = [];
  for (const item of delegations) {
    if (isParentlessDelegation(item)) parentless.push(item);
    else parented.push(item);
  }
  return { parented, parentless };
}

// 채팅별 진행 중 서브에이전트 수를 센다. 부모가 없는 위임은 배지에 넣지 않는다.
export function workingSubagentCountsBySourceChat(delegations: Json[]): Record<number, number> {
  const counts: Record<number, number> = {};
  for (const item of delegations) {
    if (isParentlessDelegation(item) || delegationActivity(item).className !== "working") continue;
    const sourceId = Number(item.source_chat_id);
    counts[sourceId] = (counts[sourceId] ?? 0) + 1;
  }
  return counts;
}

// WAM 위임 진행 수와 공급자 네이티브 서브에이전트·스웜 진행 수를 채팅 ID 기준으로 합산한다.
export function mergeWorkingSubagentCounts(
  delegationCounts: Record<number, number>,
  nativeCounts?: Record<string | number, number> | null,
): Record<number, number> {
  const merged: Record<number, number> = { ...delegationCounts };
  if (!nativeCounts) return merged;
  for (const [chatIdKey, count] of Object.entries(nativeCounts)) {
    const chatId = Number(chatIdKey);
    const value = Number(count);
    if (!Number.isFinite(chatId) || !Number.isFinite(value) || value <= 0) continue;
    merged[chatId] = (merged[chatId] ?? 0) + value;
  }
  return merged;
}

// 서버 시각을 관리 목록에 맞는 짧은 로컬 시각으로 표시한다.
function formatDelegationTime(value: string | null | undefined): string {
  if (!value) return "";
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale);
}

// 비보안 HTTP 환경에서도 작업 중복 방지용 요청 키를 생성한다.
function delegationRequestKey(): string {
  return createClientUuid();
}

// 다른 채팅의 살아있는 PTY를 끊기 전에 대상 번호를 보여 확인받는다.
export function subagentStopConfirmMessage(chatId: number): string {
  return stopChatMessage(`#${chatId}`);
}

function messageRoleLabel(role: string): string {
  if (role === "user") return t("지시");
  if (role === "assistant") return t("응답||메시지");
  if (role === "tool") return t("도구||메시지");
  return t("시스템");
}

// 공급자 네이티브 서브에이전트·스웜과 WAM 교차 위임을 한 드로어에서 조회·열람·제어한다.
// 다른 컴퓨터에 맡긴 작업의 상태. 연결이 끊긴 것은 실패와 구분해 보여 준다(#168).
export function remoteDelegationActivity(item: Json): { label: string; className: string } {
  if (item.stop_requested_at && item.status !== "completed") return { label: item.status === "failed" ? t("중단||상태") : t("멈추는 중"), className: "stopped" };
  if (item.status === "failed") return { label: t("실패"), className: "error" };
  if (item.status === "completed") return { label: t("완료"), className: "completed" };
  if (item.offline_since) return { label: t("연결 끊김"), className: "stopped" };
  if (item.open_question) return { label: t("답변 대기"), className: "needs-approval" };
  return { label: item.status === "pending" ? t("시작 중") : t("작업 중"), className: "working" };
}

// 자동으로 고른 모델·계정과 이유를 한 줄로 만든다(#169).
export function routeSummary(routeJson: string): string {
  try {
    const route = JSON.parse(routeJson) as RoutingChoice;
    return t("자동 선택: {model} · {account} 계정 — {reasons}", { model: tLabel(route.modelLabel), account: tLabel(route.accountLabel), reasons: serverList(route.reasons, route.reasonTexts) });
  } catch { return ""; }
}

// 맨 위 '진행 중' 묶음에 올릴 활동인지 본다. 작업 중이거나 답을 기다리는 항목이다(#223).
export function isActiveSubagent(item: Json, activity: { className: string }, pendingApproval = false): boolean {
  if (pendingApproval || item.open_question && activity.className === "needs-approval") return true;
  if (activity.className === "working" || item.status === "running" && item.paused) return true;
  return ((item.target_native_subagents || []) as NativeSubagentSummary[]).some((sub) => sub.status === "working");
}

// 목록을 진행 중인 것과 나머지로 나눈다. 각 묶음 안의 순서는 바꾸지 않는다.
export function splitActive<T>(items: T[], active: (item: T) => boolean): { active: T[]; rest: T[] } {
  return { active: items.filter(active), rest: items.filter((item) => !active(item)) };
}

export function SubagentManager({
  project,
  selectedChat,
  providers,
  chats,
  setSelectedChat,
  refreshChats,
  interrupt,
  stop,
  startChat,
  approvals,
  decide,
  onClose,
}: SubagentManagerProps): React.ReactElement {
  const dismiss = useDialogHistory(true, onClose, "subagent-manager");
  const availableProviders = providers;
  const [provider, setProvider] = useState(() => availableProviders.some((item) => item.id === selectedChat.provider) ? selectedChat.provider : availableProviders[0]?.id || "codex");
  const [prompt, setPrompt] = useState("");
  const [delegations, setDelegations] = useState<Json[]>([]);
  const [discussions, setDiscussions] = useState<Json[]>([]);
  const [remoteDelegations, setRemoteDelegations] = useState<Json[]>([]);
  const [orchestrations, setOrchestrations] = useState<Json[]>([]);
  const [computers, setComputers] = useState<Array<{ id: string; name: string; online: boolean }>>([]);
  const [computer, setComputer] = useState("");
  // 작업 종류를 고르면 모델과 계정을 서버가 정한다(#169).
  const [workKind, setWorkKind] = useState<WorkKind | "">("");
  const [difficulty, setDifficulty] = useState<Difficulty>("medium");
  const [heavy, setHeavy] = useState(false);
  const [nativeSubagents, setNativeSubagents] = useState<NativeSubagentSummary[]>([]);
  const [swarm, setSwarm] = useState<SwarmSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [actingChatId, setActingChatId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [showProjectWide, setShowProjectWide] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [boardOpen, setBoardOpen] = useState(true);
  const [detail, setDetail] = useState<InlineDetailState | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (detail) setDetail(null);
      else dismiss();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [detail, dismiss]);

  // 현재 채팅의 네이티브 서브에이전트·스웜과 프로젝트 WAM 위임 기록을 한 번에 다시 읽는다.
  async function refresh(): Promise<void> {
    const data = await api(`/chats/${selectedChat.id}/subagents`);
    setDelegations(data.delegations || []);
    setDiscussions(data.discussions || []);
    setRemoteDelegations(data.remoteDelegations || []);
    setOrchestrations(data.orchestrations || []);
    setNativeSubagents(data.nativeSubagents || []);
    setSwarm(data.swarm || null);
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    setDetail(null);
    const poll = (): void => {
      void api(`/chats/${selectedChat.id}/subagents`).then((data) => {
        if (!active) return;
        setDelegations(data.delegations || []);
        setDiscussions(data.discussions || []);
        setRemoteDelegations(data.remoteDelegations || []);
        setOrchestrations(data.orchestrations || []);
        setNativeSubagents(data.nativeSubagents || []);
        setSwarm(data.swarm || null);
        setLoading(false);
      }).catch((caught) => {
        if (!active) return;
        setError(caught instanceof Error ? caught.message : t("서브 에이전트 상태를 불러오지 못했습니다."));
        setLoading(false);
      });
    };
    poll();
    const timer = window.setInterval(poll, 3_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [selectedChat.id]);

  // 맡길 수 있는 다른 컴퓨터는 새 위임 창을 열 때만 확인한다. 연결된 컴퓨터가 없으면 고르는 칸을 보이지 않는다(#168).
  useEffect(() => {
    if (!createOpen) return;
    let active = true;
    void api("/agent-delegations/computers").then((data) => { if (active) setComputers(data.computers || []); }).catch(() => undefined);
    return () => { active = false; };
  }, [createOpen]);

  // 현재 채팅을 부모로 삼아 지정 공급자의 새 자식 채팅을 만들고 작업을 전달한다.
  async function createSubagent(): Promise<void> {
    const task = prompt.trim();
    if (!task || creating) return;
    setCreating(true);
    setError("");
    try {
      await api("/agent-delegations", {
        method: "POST",
        body: JSON.stringify({
          sourceChatId: selectedChat.id,
          projectId: project.id,
          ...(workKind ? { work: { kind: workKind, difficulty, load: heavy ? "heavy" : "light" } } : { provider }),
          prompt: task,
          createNew: true,
          ...(computer ? { computer } : {}),
          idempotencyKey: delegationRequestKey(),
        }),
      });
      setPrompt("");
      setCreateOpen(false);
      await Promise.all([refreshChats(), refresh()]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("서브 에이전트를 만들지 못했습니다."));
    } finally {
      setCreating(false);
    }
  }

  // 대상 서브 에이전트 채팅을 최신 정보로 선택하고 관리 패널을 닫는다.
  async function openTargetChat(chatId: number): Promise<void> {
    setError("");
    try {
      const known = chats.find((item) => item.id === chatId);
      const target = known || (await api(`/chats/${chatId}`)).chat;
      setSelectedChat(target);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("대상 채팅을 열지 못했습니다."));
    }
  }

  // 대상 채팅의 중단·종료·재시작 명령을 실행한 뒤 목록 상태를 동기화한다.
  async function runChatAction(chatId: number, action: () => Promise<void>): Promise<void> {
    setActingChatId(chatId);
    setError("");
    try {
      await action();
      await Promise.all([refreshChats(), refresh()]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("서브 에이전트 상태를 변경하지 못했습니다."));
    } finally {
      setActingChatId(null);
    }
  }

  // 네이티브 서브에이전트·스웜 워커의 전체 대화를 드로어 안에서 바로 불러온다(교차 위임 자식 채팅 내부 포함).
  async function openNativeDetail(subagent: NativeSubagentSummary, ownerChatId: number = selectedChat.id): Promise<void> {
    setDetail({ kind: "native", ownerChatId, subagent, detail: null, loading: true, error: "" });
    try {
      const data = await api(`/chats/${ownerChatId}/subagents/native/${encodeURIComponent(subagent.id)}`) as NativeSubagentDetail;
      setDetail({ kind: "native", ownerChatId, subagent: data.subagent ?? subagent, detail: data, loading: false, error: "" });
    } catch (caught) {
      setDetail({
        kind: "native",
        ownerChatId,
        subagent,
        detail: null,
        loading: false,
        error: caught instanceof Error ? caught.message : t("서브 에이전트 기록을 불러오지 못했습니다."),
      });
    }
  }

  // WAM 교차 위임 채팅의 최근 메시지를 현재 채팅을 벗어나지 않고 미리 본다.
  async function openDelegationPreview(item: Json): Promise<void> {
    setDetail({ kind: "delegation", item, messages: [], loading: true, error: "" });
    try {
      const data = await api(`/chats/${item.target_chat_id}/messages`);
      setDetail({ kind: "delegation", item, messages: (data.messages || []).slice(-120), loading: false, error: "" });
    } catch (caught) {
      setDetail({
        kind: "delegation",
        item,
        messages: [],
        loading: false,
        error: caught instanceof Error ? caught.message : t("위임 대화 내용을 불러오지 못했습니다."),
      });
    }
  }

  // 토론과 나눠 맡긴 작업이 만든 위임은 각각의 카드로 묶어 보여주므로 위임 목록과 개수에서 뺀다(#99, #170).
  const visibleDelegations = useMemo(
    () => filterDelegationsForScope(delegations, selectedChat.id, showProjectWide).filter((item) => !item.discussion_id && !item.orchestration_id),
    [delegations, selectedChat.id, showProjectWide],
  );
  const visibleDiscussions = useMemo(
    () => filterDelegationsForScope(discussions, selectedChat.id, showProjectWide),
    [discussions, selectedChat.id, showProjectWide],
  );
  const visibleRemote = useMemo(
    () => filterDelegationsForScope(remoteDelegations, selectedChat.id, showProjectWide).filter((item) => !item.orchestration_id),
    [remoteDelegations, selectedChat.id, showProjectWide],
  );
  const visibleOrchestrations = useMemo(
    () => orchestrations.filter((item) => showProjectWide || Number(item.sourceChatId) === Number(selectedChat.id)),
    [orchestrations, selectedChat.id, showProjectWide],
  );
  const grouped = useMemo(
    () => (showProjectWide ? groupDelegationsForProjectView(visibleDelegations) : { parented: visibleDelegations, parentless: [] as Json[] }),
    [showProjectWide, visibleDelegations],
  );
  const visibleNative = showProjectWide ? [] : nativeSubagents;
  const showNativeSection = !showProjectWide && (categoryFilter === "all" || categoryFilter === "native");
  // 프로젝트 전체 보기에는 종류 탭이 없으므로 고른 탭과 관계없이 모두 보여준다.
  const showDelegationSection = showProjectWide || categoryFilter === "all" || categoryFilter === "delegation";
  const showDiscussionSection = showProjectWide || categoryFilter === "all" || categoryFilter === "discussion";

  const nativeWorkingCount = visibleNative.filter((item) => item.status === "working").length
    + visibleDelegations.reduce((sum, item) => sum + ((item.target_native_subagents || []) as NativeSubagentSummary[]).filter((sub) => sub.status === "working").length, 0);
  const delegationWorkingCount = visibleDelegations.filter((item) => delegationActivity(item).className === "working").length;
  const discussionWorkingCount = visibleDiscussions.reduce((sum, item) => sum + (item.participants as Json[]).filter((participant) => discussionParticipantActivity(item, participant).className === "working").length, 0);
  const remoteWorkingCount = visibleRemote.filter((item) => remoteDelegationActivity(item).className === "working").length;
  const orchestrationTasks = visibleOrchestrations.flatMap((item) => (item.tasks as Json[]).map((task) => ({ task, state: orchestrationTaskActivity(task, item.tasks) })));
  const workingCount = nativeWorkingCount + delegationWorkingCount + discussionWorkingCount + remoteWorkingCount + orchestrationTasks.filter(({ state }) => state.className === "working").length;
  const pendingApprovalCount = (chatId: number): number => approvals.filter((item) => needsAnswer(item) && Number(item.chat_id) === Number(chatId)).length;
  const attentionCount = visibleDelegations.filter((item) => delegationActivity(item).className === "error" || pendingApprovalCount(item.target_chat_id) > 0).length
    + visibleDiscussions.filter((item) => item.status === "failed" || (item.participants as Json[]).some((participant) => pendingApprovalCount(participant.chat_id) > 0)).length
    + visibleRemote.filter((item) => remoteDelegationActivity(item).className === "error").length
    + orchestrationTasks.filter(({ task }) => task.question || (!task.nodeId && task.status === "running" && pendingApprovalCount(task.chatId) > 0)).length
    + visibleNative.filter((item) => item.status === "error").length;

  const displayedTotal = (showNativeSection ? visibleNative.length : 0) + (showDelegationSection ? visibleDelegations.length + visibleRemote.length + visibleOrchestrations.length : 0) + (showDiscussionSection ? visibleDiscussions.length : 0);
  // 끝난 항목이 많아도 바로 보이도록 진행 중인 것은 종류와 관계없이 맨 위에 모은다(#223).
  const native = splitActive(visibleNative, (item) => item.status === "working");
  const discussed = splitActive(visibleDiscussions, (item) => isActiveSubagent(item, discussionActivity(item), (item.participants as Json[]).some((participant) => pendingApprovalCount(participant.chat_id) > 0)));
  const remote = splitActive(visibleRemote, (item) => isActiveSubagent(item, remoteDelegationActivity(item)));
  const orchestrated = splitActive(visibleOrchestrations, (item) => orchestrationActivity(item).className === "working" || (item.tasks as Json[]).some((task) => task.question));
  const delegationActive = (item: Json): boolean => isActiveSubagent(item, delegationActivity(item), pendingApprovalCount(item.target_chat_id) > 0);
  const parented = splitActive(grouped.parented, delegationActive);
  const parentless = splitActive(grouped.parentless, delegationActive);
  const activeCount = (showNativeSection ? native.active.length : 0) + (showDiscussionSection ? discussed.active.length : 0)
    + (showDelegationSection ? orchestrated.active.length + remote.active.length + parented.active.length + parentless.active.length : 0);
  const emptyLabel = showProjectWide
    ? t("프로젝트에 WAM 위임이나 토론이 없습니다.")
    : categoryFilter === "native"
      ? t("이 채팅에서 감지된 자동 서브에이전트·스웜이 없습니다.")
      : categoryFilter === "delegation"
        ? t("이 채팅의 WAM 교차 위임이 없습니다.")
        : categoryFilter === "discussion"
          ? t("이 채팅에서 시작한 토론이 없습니다.")
        : t("이 채팅의 서브 에이전트가 없습니다.");

  function renderOrchestration(item: Json): React.ReactElement {
    return <OrchestrationCard key={item.id} item={item} approvals={approvals} decide={decide} onOpenChat={(chatId) => void openTargetChat(chatId)} onChanged={refresh} />;
  }

  function renderNativeItem(item: NativeSubagentSummary): React.ReactElement {
    const activity = nativeSubagentActivity(item.status);
    const kindLabel = item.kind === "swarm" ? t("스웜") : t("자동||짧게");
    return <article className={`subagent-item native ${activity.className}`} key={item.id}>
      <div className="subagent-item-head">
        <div className="subagent-item-identity">
          <span className={`provider ${item.provider}`} title={item.provider}>{compactProviderLabel(item.provider, item.provider)}</span>
          <span className={`subagent-kind-chip ${item.kind}`}>{kindLabel}</span>
          <strong>{item.title}</strong>
        </div>
        <span className={`activity-chip ${activity.className}`}>{activity.label}</span>
      </div>
      {item.description && <p className="subagent-item-task">{serverLabel(item.description)}</p>}
      <div className="subagent-item-meta">
        {item.role && <span className="subagent-tag">{item.role}</span>}
        {item.model && <span className="subagent-tag mono">{item.model}</span>}
        {item.depth > 1 && <span className="subagent-tag">{t("깊이 {depth}", { depth: item.depth })}</span>}
        {item.updatedAt && <time dateTime={item.updatedAt}>{formatDelegationTime(item.updatedAt)}</time>}
      </div>
      {item.hasTranscript && <div className="subagent-item-actions">
        <button type="button" onClick={() => void openNativeDetail(item)}><Eye size={14} aria-hidden="true" />{t("대화 보기")}</button>
      </div>}
    </article>;
  }

  function renderDelegationItem(item: Json): React.ReactElement {
    const itemApprovals = approvals.filter((approval) => needsAnswer(approval) && Number(approval.chat_id) === Number(item.target_chat_id));
    const activity = itemApprovals.some((approval) => approval.status === "pending") ? { label: t("권한 요청"), className: "needs-approval" } : delegationActivity(item);
    const stopped = ["stopped", "error"].includes(item.target_status);
    const acting = actingChatId === item.target_chat_id;
    const nestedNative = (item.target_native_subagents || []) as NativeSubagentSummary[];
    const nestedSwarm = (item.target_swarm || null) as SwarmSummary | null;
    return <article className={`subagent-item ${activity.className}`} key={item.id}>
      <div className="subagent-item-head">
        <div className="subagent-item-identity">
          <span className={`provider ${item.target_provider}`} title={item.target_provider}>{compactProviderLabel(item.target_provider, item.target_provider)}</span>
          <span className="subagent-kind-chip delegation">{t("WAM 위임")}</span>
          <strong>{item.target_title || t("채팅 #{id}", { id: item.target_chat_id })}</strong>
          <span className="chat-id">#{item.target_chat_id}</span>
        </div>
        <span className={`activity-chip ${activity.className}`}>{activity.label}</span>
      </div>
      <p className="subagent-item-task">{item.prompt}</p>
      {item.open_question && <p className="subagent-item-question"><strong>{t("부모에게 질문")}</strong>{item.open_question}</p>}
      <div className="subagent-item-meta">
        {showProjectWide && item.source_chat_id != null && <span className="subagent-tag">{t("부모 #{id}", { id: item.source_chat_id })}</span>}
        {item.target_model && <span className="subagent-tag mono">{item.target_model}</span>}
        <span>{t("최근 업데이트")}</span><time dateTime={item.updated_at}>{formatDelegationTime(item.updated_at)}</time>
      </div>
      {item.route_json && <p className="subagent-item-route">{routeSummary(item.route_json)}</p>}
      {item.error && <div className="subagent-item-error">{serverLabel(item.error)}</div>}
      {(nestedNative.length > 0 || nestedSwarm) && <div className="subagent-nested">
        <div className="subagent-nested-head">
          <span>{nestedSwarm ? t("내부 자동 서브에이전트 · 스웜({title})", { title: nestedSwarm.title }) : t("내부 자동 서브에이전트")}</span>
          <b>{nestedNative.length}</b>
        </div>
        <div className="subagent-nested-list">
          {nestedNative.map((sub) => {
            const subActivity = nativeSubagentActivity(sub.status);
            return <div className="subagent-nested-row" key={sub.id}>
              <div className="subagent-nested-info">
                <span className={`subagent-kind-chip ${sub.kind}`}>{sub.kind === "swarm" ? t("스웜") : t("자동||짧게")}</span>
                <strong title={sub.title}>{sub.title}</strong>
                {sub.role && sub.role !== sub.title && <span className="subagent-tag">{sub.role}</span>}
                {sub.model && <span className="subagent-tag mono">{sub.model}</span>}
              </div>
              <div className="subagent-nested-actions">
                <span className={`activity-chip ${subActivity.className}`}>{subActivity.label}</span>
                {sub.hasTranscript && <button type="button" onClick={() => void openNativeDetail(sub, Number(item.target_chat_id))}><Eye size={13} aria-hidden="true" />{t("대화")}</button>}
              </div>
            </div>;
          })}
        </div>
      </div>}
      {!!itemApprovals.length && <div className="subagent-item-approvals">
        <strong>{t("이 서브 에이전트가 권한 결정을 기다리고 있습니다.")}</strong>
        {itemApprovals.map((approval) => <ApprovalCard key={approval.id} item={approval} decide={decide} />)}
      </div>}
      <div className="subagent-item-actions">
        <button type="button" onClick={() => void openDelegationPreview(item)}><Eye size={14} aria-hidden="true" />{t("미리보기")}</button>
        <button type="button" aria-label={t("채팅 #{id} 열기", { id: item.target_chat_id })} onClick={() => void openTargetChat(item.target_chat_id)}><ExternalLink size={14} aria-hidden="true" />{t("채팅 열기")}</button>
        {!!item.target_busy && <button type="button" aria-label={t("채팅 #{id} 응답 중단", { id: item.target_chat_id })} disabled={acting} onClick={() => void runChatAction(item.target_chat_id, () => interrupt(item.target_chat_id))}><Pause size={14} aria-hidden="true" />{t("응답 중단")}</button>}
        {stopped
          ? <button type="button" aria-label={t("채팅 #{id} 터미널 시작", { id: item.target_chat_id })} disabled={acting} onClick={() => void runChatAction(item.target_chat_id, () => startChat(item.target_chat_id))}><Play size={14} aria-hidden="true" />{t("터미널 시작")}</button>
          : <button type="button" className="danger" aria-label={t("채팅 #{id} 터미널 종료", { id: item.target_chat_id })} disabled={acting} onClick={() => { if (!window.confirm(subagentStopConfirmMessage(item.target_chat_id))) return; void runChatAction(item.target_chat_id, () => stop(item.target_chat_id)); }}><Square size={13} aria-hidden="true" />{t("터미널 종료")}</button>}
      </div>
    </article>;
  }

  // 다른 컴퓨터에 맡긴 작업. 채팅은 그 컴퓨터에 있어 여기에서는 상태를 보여 주고 그쪽 채팅으로 연결한다(#168).
  function renderRemoteItem(item: Json): React.ReactElement {
    const activity = remoteDelegationActivity(item);
    // 다른 컴퓨터 화면을 보는 중이면 그 컴퓨터가 연결한 또 다른 컴퓨터는 여기에서 열 수 없다.
    const canOpen = item.remote_chat_id && !new URLSearchParams(window.location.search).get("node");
    return <article className={`subagent-item ${activity.className}`} key={item.id}>
      <div className="subagent-item-head">
        <div className="subagent-item-identity">
          {item.provider && <span className={`provider ${item.provider}`} title={item.provider}>{compactProviderLabel(item.provider, item.provider)}</span>}
          <span className="subagent-kind-chip delegation">{item.node_name}</span>
          <strong>{item.title || t("맡긴 작업")}</strong>
          {item.remote_chat_id && <span className="chat-id">#{item.remote_chat_id}</span>}
        </div>
        <span className={`activity-chip ${activity.className}`}>{activity.label}</span>
      </div>
      <p className="subagent-item-task">{item.prompt}</p>
      {item.open_question && <p className="subagent-item-question"><strong>{t("부모에게 질문")}</strong>{item.open_question}</p>}
      <div className="subagent-item-meta">
        {showProjectWide && item.source_chat_id != null && <span className="subagent-tag">{t("부모 #{id}", { id: item.source_chat_id })}</span>}
        <span>{t("최근 업데이트")}</span><time dateTime={item.updated_at}>{formatDelegationTime(item.updated_at)}</time>
      </div>
      {item.route_json && <p className="subagent-item-route">{routeSummary(item.route_json)}</p>}
      {item.error && <div className="subagent-item-error">{serverLabel(item.error)}</div>}
      {canOpen && <div className="subagent-item-actions"><a href={`/?node=${encodeURIComponent(item.node_id)}&chat=${item.remote_chat_id}`}><ExternalLink size={14} aria-hidden="true" />{t("채팅 열기")}</a></div>}
    </article>;
  }

  // 토론 하나를 카드 하나로 묶어 주제·라운드·종료 이유와 참가자별 상태를 보여준다.
  function renderDiscussionItem(item: Json): React.ReactElement {
    const participants = item.participants as Json[];
    const itemApprovals = approvals.filter((approval) => needsAnswer(approval) && participants.some((participant) => participant.chat_id && Number(participant.chat_id) === Number(approval.chat_id)));
    const activity = itemApprovals.some((approval) => approval.status === "pending") ? { label: t("권한 요청"), className: "needs-approval" } : discussionActivity(item);
    return <article className={`subagent-item discussion ${activity.className}`} key={item.id}>
      <div className="subagent-item-head">
        <div className="subagent-item-identity">
          <span className="subagent-kind-chip discussion">{t("토론")}</span>
          <strong>{t("{count}명 · {rounds}", { count: participants.length, rounds: discussionRounds(item) })}</strong>
        </div>
        <span className={`activity-chip ${activity.className}`}>{activity.label}</span>
      </div>
      <p className="subagent-item-task">{item.topic}</p>
      <div className="subagent-item-meta">
        {showProjectWide && item.source_chat_id != null && <span className="subagent-tag">{t("부모 #{id}", { id: item.source_chat_id })}</span>}
        {item.end_reason_label && <span>{tLabel(item.end_reason_label)}</span>}
        <time dateTime={item.completed_at || item.created_at}>{formatDelegationTime(item.completed_at || item.created_at)}</time>
      </div>
      <div className="subagent-nested-list">
        {participants.map((participant) => {
          const state = discussionParticipantActivity(item, participant);
          return <div className="subagent-nested-row" key={participant.seat}>
            <div className="subagent-nested-info">
              <strong>{participant.name}</strong>
              <span className={`provider ${participant.provider}`}>{participant.provider}</span>
              {participant.chat_id && <span className="chat-id">#{participant.chat_id}</span>}
              {participant.model && <span className="subagent-tag mono">{participant.model}</span>}
            </div>
            <div className="subagent-nested-actions">
              <span className={`activity-chip ${state.className}`} title={participant.dropped_reason || undefined}>{state.label}</span>
              {participant.chat_id && <>
                <button type="button" aria-label={t("채팅 #{id} 대화 보기", { id: participant.chat_id })} onClick={() => void openDelegationPreview({ discussion_id: item.id, target_chat_id: participant.chat_id, target_title: participant.title, target_provider: participant.provider })}><Eye size={13} aria-hidden="true" />{t("대화")}</button>
                <button type="button" aria-label={t("채팅 #{id} 열기", { id: participant.chat_id })} onClick={() => void openTargetChat(participant.chat_id)}><ExternalLink size={13} aria-hidden="true" />{t("열기")}</button>
              </>}
            </div>
            {participant.dropped_reason && <div className="subagent-item-error">{participant.dropped_reason}</div>}
          </div>;
        })}
      </div>
      {!!itemApprovals.length && <div className="subagent-item-approvals">
        <strong>{t("토론 참가자가 권한 결정을 기다리고 있습니다.")}</strong>
        {itemApprovals.map((approval) => <ApprovalCard key={approval.id} item={approval} decide={decide} />)}
      </div>}
      <div className="subagent-item-actions">
        <button type="button" className="primary" onClick={() => setDetail({ kind: "discussion", id: item.id })}><MessageSquare size={14} aria-hidden="true" />{t("토론 보기")}</button>
      </div>
    </article>;
  }

  function renderSwarmCard(activeSwarm: SwarmSummary): React.ReactElement {
    return <section className="subagent-swarm-card" aria-label={t("Swarm 개요 및 보드")}>
      <div className="subagent-swarm-head">
        <div className="subagent-swarm-title">
          <Layers size={15} aria-hidden="true" />
          <div>
            <strong>{activeSwarm.title}</strong>
            <span>{t("워커 {count}명", { count: activeSwarm.memberCount })}{activeSwarm.workingCount ? ` · ${t("작업 중 {count}명", { count: activeSwarm.workingCount })}` : ""}</span>
          </div>
        </div>
        {activeSwarm.boardMessages.length > 0 && <button type="button" className="subagent-swarm-toggle" aria-expanded={boardOpen} onClick={() => setBoardOpen((open) => !open)}>
          {boardOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          {t("보드 ({count})", { count: activeSwarm.boardMessages.length })}
        </button>}
      </div>
      {(activeSwarm.goalTitle || activeSwarm.goalLine) && <div className="subagent-swarm-goal">
        {activeSwarm.goalTitle && <strong>{activeSwarm.goalTitle}</strong>}
        {activeSwarm.goalLine && <p>{activeSwarm.goalLine}</p>}
      </div>}
      {activeSwarm.threads.length > 0 && <div className="subagent-swarm-threads">
        {activeSwarm.threads.map((thread) => <div className="subagent-swarm-thread" key={thread.id}>
          <div className="subagent-swarm-thread-head">
            <strong>{thread.title}</strong>
            {thread.tasks.length > 0 && <span>{thread.tasks.join(", ")}</span>}
          </div>
          {thread.goal && <p>{thread.goal}</p>}
        </div>)}
      </div>}
      {boardOpen && activeSwarm.boardMessages.length > 0 && <div className="subagent-swarm-board">
        <div className="subagent-swarm-board-head"><MessageSquare size={13} aria-hidden="true" /><span>{t("공유 메시지 보드")}</span></div>
        <div className="subagent-swarm-board-list">
          {activeSwarm.boardMessages.map((msg) => <div className="subagent-swarm-post" key={`${msg.seq}:${msg.agent}`}>
            <div className="subagent-swarm-post-head">
              <strong>@{msg.agent}</strong>
              {msg.time && <time dateTime={msg.time}>{formatDelegationTime(msg.time)}</time>}
            </div>
            <div className="subagent-swarm-post-body"><MessageBody content={msg.text} /></div>
          </div>)}
        </div>
      </div>}
    </section>;
  }

  function renderDetailView(current: Exclude<InlineDetailState, { kind: "discussion" }>): React.ReactElement {
    const isNative = current.kind === "native";
    const title = isNative ? current.subagent.title : (current.item.target_title || t("채팅 #{id}", { id: current.item.target_chat_id }));
    const subtitle = isNative
      ? `${current.subagent.provider} · ${current.subagent.kind === "swarm" ? t("스웜 워커") : t("자동 서브에이전트")}${current.subagent.role ? ` · ${current.subagent.role}` : ""}${current.subagent.model ? ` · ${current.subagent.model}` : ""}`
      : `${current.item.target_provider} · ${current.item.discussion_id ? t("토론 참가자 채팅 #{id}", { id: current.item.target_chat_id }) : t("WAM 위임 채팅 #{id}", { id: current.item.target_chat_id })}`;
    const messages = isNative ? (current.detail?.messages ?? []) : current.messages;

    return <div className="subagent-detail">
      <div className="subagent-detail-bar">
        <button type="button" onClick={() => setDetail(null)}><ArrowLeft size={15} aria-hidden="true" />{t("목록||뒤로")}</button>
        <div className="subagent-detail-title">
          <strong>{title}</strong>
          <span>{subtitle}</span>
        </div>
        <div className="subagent-detail-actions">
          <button type="button" title={t("새로고침")} aria-label={t("새로고침")} onClick={() => {
            if (isNative) void openNativeDetail(current.subagent, current.ownerChatId);
            else void openDelegationPreview(current.item);
          }}><RefreshCw size={14} aria-hidden="true" /></button>
          {!isNative && <button type="button" className="primary" onClick={() => void openTargetChat(current.item.target_chat_id)}><ExternalLink size={14} aria-hidden="true" />{t("채팅 열기")}</button>}
        </div>
      </div>
      {current.error && <div className="subagent-error" role="alert">{current.error}</div>}
      <div className="subagent-detail-body">
        {current.loading && <div className="subagent-empty"><LoaderCircle className="spin" size={18} aria-hidden="true" />{t("대화 기록 불러오는 중")}</div>}
        {!current.loading && !current.error && messages.length === 0 && <div className="subagent-empty">{t("표시할 메시지가 없습니다.")}</div>}
        {!current.loading && messages.map((msg: Json, index: number) => {
          const role = String(msg.role || "assistant");
          const content = String(msg.content || "");
          const createdAt = msg.createdAt || msg.created_at;
          if (role === "tool") {
            return <details className="subagent-detail-msg tool" key={msg.id || index}>
              <summary><span>{t("도구 결과")}</span>{createdAt && <time dateTime={createdAt}>{formatDelegationTime(createdAt)}</time>}</summary>
              <pre>{content.length > 4000 ? `${content.slice(0, 4000)}\n${t("…(생략됨)")}` : content}</pre>
            </details>;
          }
          return <article className={`subagent-detail-msg ${role}`} key={msg.id || index}>
            <div className="subagent-detail-msg-head">
              <strong>{messageRoleLabel(role)}</strong>
              {createdAt && <time dateTime={createdAt}>{formatDelegationTime(createdAt)}</time>}
            </div>
            <div className="subagent-detail-msg-content"><MessageBody content={content} /></div>
          </article>;
        })}
      </div>
    </div>;
  }

  return <>
    <button type="button" className="subagent-backdrop" aria-label={t("서브 에이전트 관리 닫기")} onClick={() => dismiss()} />
    <aside className={`subagent-manager${detail?.kind === "discussion" ? " wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby="subagent-manager-title">
      <div className="subagent-manager-head">
        <div className="subagent-manager-title">
          <span className="subagent-manager-icon"><Bot size={18} aria-hidden="true" /></span>
          <div><h2 id="subagent-manager-title">{t("서브 에이전트")}</h2><span>{project.name}</span></div>
        </div>
        <button type="button" className="icon-button" aria-label={t("서브 에이전트 관리 닫기")} title={t("닫기")} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button>
      </div>
      {detail?.kind === "discussion" ? <DiscussionView key={detail.id} chatId={selectedChat.id} discussionId={detail.id} activity={discussionActivity} approvals={approvals} decide={decide} onBack={() => setDetail(null)} /> : detail ? renderDetailView(detail) : <>
        <div className="subagent-overview">
          <div className="subagent-overview-copy">
            <strong>{showProjectWide ? t("위임 {delegations} · 토론 {discussions}", { delegations: visibleDelegations.length + visibleRemote.length + visibleOrchestrations.length, discussions: visibleDiscussions.length }) : t("자동 {native} · 위임 {delegations} · 토론 {discussions}", { native: visibleNative.length, delegations: visibleDelegations.length + visibleRemote.length + visibleOrchestrations.length, discussions: visibleDiscussions.length })}</strong>
            <span>{showProjectWide ? t("프로젝트 전체") : t("이 채팅 #{id}", { id: selectedChat.id })} · {workingCount ? t("{count}개 작업 중", { count: workingCount }) : t("실행 중인 작업 없음")}{attentionCount ? ` · ${t("확인 필요 {count}", { count: attentionCount })}` : ""}</span>
          </div>
          <div className="subagent-overview-actions">
            <div className="subagent-scope" role="group" aria-label={t("서브 에이전트 목록 범위")}>
              <button type="button" aria-pressed={!showProjectWide} onClick={() => setShowProjectWide(false)}>{t("이 채팅")}</button>
              <button type="button" aria-pressed={showProjectWide} onClick={() => setShowProjectWide(true)}>{t("프로젝트 전체")}</button>
            </div>
            <button type="button" className={createOpen ? "" : "primary"} aria-expanded={createOpen} onClick={() => setCreateOpen((open) => !open)}>
              {createOpen ? <X size={15} aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
              {createOpen ? t("취소") : t("새 위임")}
            </button>
          </div>
        </div>
        {!showProjectWide && <div className="subagent-filter-bar" role="tablist" aria-label={t("서브 에이전트 종류")}>
          <button type="button" role="tab" aria-selected={categoryFilter === "all"} onClick={() => setCategoryFilter("all")}>{t("전체 ({count})", { count: visibleNative.length + visibleDelegations.length + visibleRemote.length + visibleDiscussions.length + visibleOrchestrations.length })}</button>
          <button type="button" role="tab" aria-selected={categoryFilter === "native"} onClick={() => setCategoryFilter("native")}>{t("자동·스웜 ({count})", { count: visibleNative.length })}</button>
          <button type="button" role="tab" aria-selected={categoryFilter === "delegation"} onClick={() => setCategoryFilter("delegation")}>{t("WAM 위임 ({count})", { count: visibleDelegations.length + visibleRemote.length + visibleOrchestrations.length })}</button>
          <button type="button" role="tab" aria-selected={categoryFilter === "discussion"} onClick={() => setCategoryFilter("discussion")}>{t("토론 ({count})", { count: visibleDiscussions.length })}</button>
        </div>}
        {createOpen && <form className="subagent-create" onSubmit={(event) => { event.preventDefault(); void createSubagent(); }}>
          <div className="subagent-create-head">
            <div><strong>{t("교차 공급자 작업 위임 (WAM)")}</strong><span>{t("부모 채팅 #{id} · {title}", { id: selectedChat.id, title: selectedChat.title })}</span></div>
          </div>
          <label className="subagent-create-label">{t("모델 고르기")}
            <select value={workKind} onChange={(event) => { setWorkKind(event.target.value as WorkKind | ""); if (!event.target.value && computer === "auto") setComputer(""); }}>
              <option value="">{t("직접 선택")}</option>
              <optgroup label={t("작업에 맞춰 자동 선택")}>{WORK_KINDS.map((item) => <option key={item.id} value={item.id}>{tLabel(item.label)}</option>)}</optgroup>
            </select>
          </label>
          {workKind && <div className="subagent-work">
            <div className="subagent-provider" role="group" aria-label={t("난이도")}>
              {DIFFICULTIES.map((item) => <button key={item.id} type="button" aria-pressed={difficulty === item.id} onClick={() => setDifficulty(item.id)}>{tLabel(item.label)}</button>)}
            </div>
            <label><input type="checkbox" checked={heavy} onChange={(event) => setHeavy(event.target.checked)} />{t("빌드·전체 테스트처럼 무거운 작업")}</label>
          </div>}
          {!workKind && <div className="subagent-provider" role="group" aria-label={t("서브 에이전트 공급자")}>
            {availableProviders.map((item) => <button key={item.id} type="button" aria-pressed={provider === item.id} onClick={() => setProvider(item.id)}>{item.label}</button>)}
          </div>}
          {computers.length > 0 && <label className="subagent-create-label">{t("실행할 컴퓨터")}
            <select value={computer} onChange={(event) => setComputer(event.target.value)}>
              <option value="">{t("이 컴퓨터")}</option>
              {workKind && <option value="auto">{t("자동 (알맞은 컴퓨터)")}</option>}
              {computers.map((item) => <option key={item.id} value={item.id} disabled={!item.online}>{item.name}{item.online ? "" : ` ${t("· 연결 안 됨")}`}</option>)}
            </select>
          </label>}
          <textarea autoFocus aria-label={t("서브 에이전트 작업")} rows={3} value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder={t("다른 에이전트에게 독립적으로 맡길 작업을 입력하세요")} />
          <div className="subagent-create-actions">
            <button type="submit" className="primary subagent-submit" disabled={creating || !prompt.trim()}>
              {creating ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : <Send size={16} aria-hidden="true" />}
              {creating ? t("생성 중") : t("작업 시작")}
            </button>
          </div>
        </form>}
        {error && <div className="subagent-error" role="alert">{error}</div>}
        <div className="subagent-list-head">
          <div><h3>{t("활동 목록")}</h3><span>{displayedTotal}</span></div>
          {!loading && <small>{workingCount ? t("실시간 갱신 중") : t("3초마다 상태 갱신")}</small>}
        </div>
        <div className="subagent-list" aria-live="polite">
          {loading && <div className="subagent-empty"><LoaderCircle className="spin" size={18} aria-hidden="true" />{t("불러오는 중")}</div>}
          {!loading && showNativeSection && swarm && renderSwarmCard(swarm)}
          {!loading && displayedTotal === 0 && !(showNativeSection && swarm) && <div className="subagent-empty">{emptyLabel}</div>}
          {!loading && activeCount > 0 && <>
            <div className="subagent-group-head"><h4>{t("진행 중")}</h4><span>{activeCount}</span></div>
            {showDelegationSection && orchestrated.active.map(renderOrchestration)}
            {showDelegationSection && [...parented.active, ...parentless.active].map(renderDelegationItem)}
            {showDelegationSection && remote.active.map(renderRemoteItem)}
            {showDiscussionSection && discussed.active.map(renderDiscussionItem)}
            {showNativeSection && native.active.map(renderNativeItem)}
          </>}
          {!loading && showDelegationSection && orchestrated.rest.length > 0 && <>
            <div className="subagent-group-head"><h4>{t("나눠 맡긴 작업")}</h4><span>{orchestrated.rest.length}</span></div>
            {orchestrated.rest.map(renderOrchestration)}
          </>}
          {!loading && showNativeSection && native.rest.length > 0 && <>
            {(activeCount > 0 || categoryFilter === "all") && <div className="subagent-group-head">
              <h4>{t("자동 서브에이전트 · 스웜")}</h4><span>{native.rest.length}</span>
            </div>}
            {native.rest.map(renderNativeItem)}
          </>}
          {!loading && showDiscussionSection && discussed.rest.length > 0 && <>
            {(activeCount > 0 || showProjectWide || categoryFilter === "all") && <div className="subagent-group-head">
              <h4>{t("토론")}</h4><span>{discussed.rest.length}</span>
            </div>}
            {discussed.rest.map(renderDiscussionItem)}
          </>}
          {!loading && showDelegationSection && remote.rest.length > 0 && <>
            <div className="subagent-group-head"><h4>{t("다른 컴퓨터에 맡긴 작업")}</h4><span>{remote.rest.length}</span></div>
            {remote.rest.map(renderRemoteItem)}
          </>}
          {!loading && showDelegationSection && parented.rest.length > 0 && <>
            {(activeCount > 0 || visibleRemote.length > 0 || (showProjectWide ? visibleDiscussions.length > 0 : categoryFilter === "all" && visibleNative.length + visibleDiscussions.length > 0)) && <div className="subagent-group-head">
              <h4>{t("WAM 교차 위임")}</h4><span>{parented.rest.length}</span>
            </div>}
            {parented.rest.map(renderDelegationItem)}
          </>}
          {!loading && showDelegationSection && showProjectWide && parentless.rest.length > 0 && <>
            <div className="subagent-group-head">
              <h4>{t("직접 실행(CLI·MCP)")}</h4><span>{parentless.rest.length}</span>
            </div>
            {parentless.rest.map(renderDelegationItem)}
          </>}
        </div>
      </>}
    </aside>
  </>;
}
