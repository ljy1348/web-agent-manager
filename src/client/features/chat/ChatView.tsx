import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { elementScroll, measureElement, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { ArrowUp, Bot, Ellipsis, FolderOpen, Globe, Menu, PanelLeftClose, PanelLeftOpen, PanelRight, Paperclip, Plus, Search, Square, SquareTerminal } from "lucide-react";
import { api, resolveApiUrl, uploadFile } from "../../api";
import { CHAT_SUBAGENT_BADGE_POLL_MS, mergeWorkingSubagentCounts, SubagentManager, workingSubagentCountsBySourceChat } from "../../components/SubagentManager";
import { ActionMenu } from "../../components/ActionMenu";
import { MoreChats } from "../../components/MoreChats";
import { ChatSearchDialog } from "../../components/ChatSearchDialog";
import { confirmRestore, restoreWarning } from "../../lib/backup-restore";
import { ContinueChatDialog } from "../../components/ContinueChatDialog";
import { GitBranchControl } from "../../components/GitBranchControl";
import { isNotRepository } from "../../lib/git-repository";
import { missingInstructions } from "./workspace-instructions";
import { PaneResizers } from "../../components/PaneResizers";
import { ChatDetailPanel, DETAIL_PANEL_DOCKED_QUERY, useMediaQuery } from "./ChatDetailPanel";
import { useDetailTab } from "./detail-tabs";
import { ToolSteps } from "./ToolSteps";
import { BrowserPanel, BrowserRequests, useChatBrowser } from "../browser/BrowserPanel";
import { PhoneRequests, useChatPhone } from "../phone/ChatPhone";
import { useBrowserView } from "../browser/browser-place";
import { ShellPanel, ShellRequests, useChatShells } from "../shell/ShellPanel";
import { FilesView, type FileTarget } from "../files/FilesView";
import { LimitHandoverNotice } from "./LimitHandover";
import { TerminalPanel } from "../terminal/TerminalPanel";
import { OpenElsewhereNotice } from "./OpenElsewhereNotice";
import { automaticMessage, splitMessageContent, withoutCliQueued, withoutToolDetails, withToolStepRows, type ToolStepRow } from "../../message-display";
import { byLastRequest, byRecentChat } from "../../lib/chat-order";
import { chatActivity, needsAnswer } from "../../lib/approvals";
import { ApprovalCard } from "../../components/ApprovalCard";
import { formatUsageResetAt, usageResetNote, selectSummaryUsageWindow, usageWindows } from "../../lib/format";
import { MessageBody } from "../../lib/attachments";
import { joinDraft, prependDraft, splitDraft } from "../../lib/draft-attachments";
import { AttachmentCards, type PendingUpload } from "../../components/AttachmentCards";
import { createClientUuid } from "../../lib/client-uuid";
import type { Json } from "../../types";
import { LONG_PROMPT_CHARACTER_THRESHOLD, promptCharacterCount } from "../../../shared/chat-prompt";
import { CHAT_ATTACHMENT_MAX_FILES, CHAT_ATTACHMENT_MAX_FILE_BYTES, CHAT_ATTACHMENT_MAX_TOTAL_BYTES } from "../../../shared/chat-attachments";
import { tokenUsageLabel } from "../../lib/token-usage";
import { PromptQueuePanel } from "./PromptQueuePanel";
import { QuickPromptMenu } from "./QuickPromptMenu";
import { useComposerOpen } from "../../use-composer-open";
import { MAIN_COMPUTER, type OtherComputerChat } from "../../use-other-computer-chats";
import { fixUnreachableOffset, observeScrollOffset } from "../../lib/scroll-offset";
import { useTextHold } from "../../lib/text-hold";
import { effectiveChatViewMode } from "../../lib/chat-view-mode";
import { preloadDetail } from "../../lib/detail-views";
import { useDialogHistory } from "../../lib/dialog-history";
import type { ContinueComputer } from "../../lib/continue-chat";
import { accountTargets, compactProviderLabel, enabledProviders, type AccountTarget } from "../../lib/providers";
import { locale, serverLabel, t, tLabel } from "../../lib/i18n";
import { stopChatTerminal } from "../../lib/stop-chat";

// 맨 위에서 이 픽셀 이내로 스크롤하면 이전 대화를 더 불러온다.
const TOP_LOAD_THRESHOLD_PX = 200;
// 맨 위에 닿기 전에 미리 불러오도록 화면 한 개 반만큼 남았을 때부터 이전 메시지를 부른다(#132).
function loadThreshold(element: HTMLElement): number {
  return Math.max(TOP_LOAD_THRESHOLD_PX, element.clientHeight * 1.5);
}
// 공급자별 TUI가 쓰는 추론 강도 라벨을 API의 안정 ID로 정규화한다.
const EFFORT_LABELS_BY_PROVIDER: Record<string, Record<string, string>> = {
  codex: { low: "low", medium: "medium", high: "high", "extra high": "extra-high", "extra-high": "extra-high", xhigh: "extra-high" },
  claude: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};

// 모델 라벨 비교용으로 추론 강도 접미사를 제거한다.
function normalizeModelLabel(value: string | null | undefined): string {
  return String(value ?? "").toLowerCase().replace(/\b(extra[- ]high|xhigh|max|high|medium|low)\b/g, "").replace(/[^a-z0-9.]+/g, "");
}

// 저장된 채팅 모델명에서 추론 강도 ID를 추출한다.
function effortFromModelLabel(provider: string | null | undefined, value: string | null | undefined): string | null {
  const text = String(value ?? "").toLowerCase();
  const match = text.match(/\b(extra[- ]high|xhigh|max|high|medium|low)\b/);
  const labels = EFFORT_LABELS_BY_PROVIDER[String(provider ?? "")] ?? {};
  return match ? labels[match[1].replace(/\s+/, " ")] ?? labels[match[1]] ?? null : null;
}

// 입력창 캐럿 기준으로 "@파일" "#채팅" 멘션 트리거를 감지한다. 트리거 문자 앞은 공백이나 문장
// 시작이어야 하고, 트리거 이후 캐럿까지 공백이 없어야(=아직 같은 토큰을 입력 중) 멘션으로 본다.
function detectMention(value: string, caret: number): { type: "file" | "chat"; start: number; query: string } | null {
  const match = value.slice(0, caret).match(/(?:^|\s)([@#])([^\s@#]*)$/);
  if (!match) return null;
  return { type: match[1] === "@" ? "file" : "chat", start: caret - match[2].length - 1, query: match[2] };
}

// 모델 옵션 중 이 채팅이 실제로 쓰는 항목을 고른다. 항목의 current는 새 채팅에 쓰는 전역 기본값일 뿐이라, 채팅 모델을 모를 때만 따른다.
// 채팅 모델이 목록에 없으면 null이다. 엉뚱한 모델이 "(현재)"로 골라져 그대로 적용되지 않게 한다(#122, #237).
function preferredModelOption(options: Json, selectedChat: Json): Json | null {
  const models: Json[] = options.models ?? [];
  const raw = String(selectedChat?.model ?? "").trim();
  // Codex·Grok은 이름 뒤에 추론 강도를 붙여 저장하고, agy는 강도까지 든 ID를 저장한다.
  const chatModel = normalizeModelLabel(selectedChat?.provider === "codex" || selectedChat?.provider === "grok" ? raw.split(" ")[0] : raw);
  if (!chatModel) return models.find((item) => item.current) || models[0] || null;
  const resolved = models.filter((item) => normalizeModelLabel(item.resolvedLabel) === chatModel);
  return models.find((item) => item.id === raw)
    || models.find((item) => normalizeModelLabel(item.label) === chatModel || normalizeModelLabel(item.id) === chatModel)
    || resolved.find((item) => item.current)
    || resolved.find((item) => item.selectionKind !== "default")
    || resolved[0]
    || null;
}

// 추론 강도 옵션 중 선택된 채팅의 저장 모델명을 우선해 고른다.
function preferredEffortOption(options: Json, selectedChat: Json): Json | null {
  const efforts = options.efforts ?? [];
  const chatEffort = effortFromModelLabel(selectedChat?.provider, selectedChat?.model);
  return efforts.find((item: Json) => chatEffort && item.id === chatEffort)
    || efforts.find((item: Json) => item.current)
    || efforts[0]
    || null;
}

function messageStatusBadge(message: Json, isActiveTurn: boolean): { className: string; label: string } | null {
  if (message.optimistic) {
    if (message.deliveryState === "command_sent") return { className: "accepted", label: t("명령 전송됨 · 결과는 터미널 모드에서 확인") };
    if (message.deliveryState === "delivery_unknown") return { className: "delivery_unknown", label: t("전달 확인 필요") };
    if (message.deliveryState === "queued_busy" || message.queuedWhileBusy || message.deliveryState === "queued") {
      return { className: "queued_busy", label: t("대기 중 · 이전 작업 후 실행") };
    }
    if (message.deliveryState === "starting") return { className: "starting", label: t("작업 시작 중…") };
    return { className: "dispatching", label: t("전송 중…") };
  }
  if (isActiveTurn && message.role === "user") {
    return { className: "active-turn", label: t("작업 중") };
  }
  if (message.deliveryState) {
    if (message.deliveryState === "delivery_unknown") return { className: "delivery_unknown", label: t("전달 확인 필요") };
    if (message.deliveryState === "queued") return { className: "queued", label: t("대기열") };
    if (message.deliveryState === "dispatching") return { className: "dispatching", label: t("전달 중") };
    return { className: "accepted", label: t("접수됨") };
  }
  return null;
}

// 일반 응답은 바로 표시하고 도구·diff 상세는 접힌 상태로 렌더링한다. 본문에 첨부 표시가 있으면
// 사람이 올렸든(파일 첨부) 세션이 검증용으로 남겼든 구분 없이 실제 이미지 썸네일로 바꿔 보여준다.
export function MessageCard({ message, isActiveTurn = false, project, chat, onOpenProjectFile, onOpenChat, onForkTurn, onRewindBeforeTurn }: { message: Json; isActiveTurn?: boolean; project?: Json; chat?: Json; onOpenProjectFile?: (path: string, line?: number) => void; onOpenChat?: (chatId: number) => void; onForkTurn?: (turnId: string) => void; onRewindBeforeTurn?: (turnId: string) => void }): React.ReactElement | null {
  const automatic = automaticMessage(message);
  const display = splitMessageContent(automatic ? { ...message, content: automatic.body } : message);
  const usageLabel = tokenUsageLabel(message.tokenUsage);
  if (!display.primary) return null;
  const statusBadge = messageStatusBadge(message, isActiveTurn);
  const stateClass = message.optimistic && message.deliveryState !== "command_sent"
    ? (message.deliveryState === "queued_busy" || message.queuedWhileBusy || message.deliveryState === "queued" ? " is-queued" : " is-sending")
    : isActiveTurn
      ? " is-active-turn"
      : "";
  const turnId = typeof message.turnId === "string" && message.turnId ? message.turnId : null;
  const showTurnActions = Boolean(turnId && !message.optimistic && message.role === "user" && (onForkTurn || onRewindBeforeTurn));
  return <article className={`message ${automatic ? "automatic" : message.role}${automatic || statusBadge ? "" : " no-head"}${stateClass}`}>
    <small className="message-head"><span className={automatic ? undefined : "sr-only"}>{automatic ? `${automatic.source ?? t("WAM 자동 메시지")} · ${automatic.label}` : message.role === "user" ? t("나") : t("답변")}</span>{statusBadge && <span className={`delivery-state ${statusBadge.className}`}>{statusBadge.label}</span>}</small>
    {display.primary && (automatic && automatic.summary !== null
      ? <details className="message-automatic"><summary>{automatic.summary}</summary><MessageBody content={automatic.body} projectId={project?.id} projectPath={project?.path} workspacePath={chat?.worktree_path} chatId={chat?.id} provider={chat?.provider} providerSessionId={chat?.provider_session_id} historyFile={chat?.history_file} imageVersion={message.id} onOpenProjectFile={onOpenProjectFile} onOpenChat={onOpenChat} /></details>
      : <MessageBody content={display.primary} projectId={project?.id} projectPath={project?.path} workspacePath={chat?.worktree_path} chatId={chat?.id} provider={chat?.provider} providerSessionId={chat?.provider_session_id} historyFile={chat?.history_file} imageVersion={message.id} onOpenProjectFile={onOpenProjectFile} onOpenChat={onOpenChat} />)}
    {usageLabel && <div className="message-token-usage" title={t("이 턴 전체의 토큰 사용량(모델 호출 합계)")}>{usageLabel}</div>}
    {/* 메시지마다 버튼이 보이면 읽기 어려워 머리줄의 ⋯ 하나로 접어 둔다(#123). */}
    {showTurnActions && <details className="message-turn-menu"><summary aria-label={t("이 메시지에서 분기·되감기")} title={t("분기·되감기")}>⋯</summary><div className="message-turn-actions">
      {onForkTurn && <button type="button" onClick={() => onForkTurn(turnId!)} title={t("이 턴까지의 대화로 새 채팅을 분기합니다")}>{t("이 턴까지 분기")}</button>}
      {onRewindBeforeTurn && <button type="button" onClick={() => onRewindBeforeTurn(turnId!)} title={t("이 질문과 이후 턴을 공급자 네이티브 롤백으로 되감습니다")}>{t("되감기")}</button>}
    </div></details>}
  </article>;
}

type MessageVirtualizer = Virtualizer<HTMLDivElement, Element>;
type RenderMessage = (message: Json) => React.ReactNode;

// 가상 목록이 옮겨질 때 위치와 내용이 같은 줄은 마크다운까지 다시 그리지 않는다(#374).
const MessageRow = React.memo(function MessageRow({ message, index, marginTop, focused, measure, render }: {
  message: Json; index: number; marginTop: number; focused: boolean; measure: MessageVirtualizer["measureElement"]; render: RenderMessage;
}) {
  return <div data-index={index} data-row-key={message.id} className={focused ? "message-focused" : undefined} ref={measure} style={{ marginTop }}>
    {render(message)}
  </div>;
});

// 스크롤과 줄 높이 측정으로 갱신할 범위를 메시지 목록에 한정한다. 채팅 목록과 입력창은 그대로 둔다.
function MessageList({ listRef, scrollParent, listScrollTop, textHold, visibleMessages, focusedMessageId, chatId, scrollState, notice, empty, children, ...events }: {
  listRef: React.RefObject<MessageVirtualizer | null>;
  scrollParent: React.RefObject<HTMLDivElement | null>;
  listScrollTop: React.RefObject<number | null>;
  textHold: ReturnType<typeof useTextHold>;
  visibleMessages: Json[];
  focusedMessageId: string | null;
  chatId: number | null;
  scrollState: Json;
  notice: (list: MessageVirtualizer) => React.ReactNode;
  empty: React.ReactNode;
  children: RenderMessage;
} & Omit<React.HTMLAttributes<HTMLDivElement>, "children">) {
  const frozen = textHold.isFrozen();
  const keys = useMemo(() => visibleMessages.map((item) => String(item.id)), [visibleMessages]);
  const rowVirtualizer = useVirtualizer({
    count: visibleMessages.length,
    getScrollElement: () => scrollParent.current,
    estimateSize: () => 90,
    overscan: 6,
    getItemKey: (index) => visibleMessages[index]?.id ?? index,
    // 앞이나 뒤에 메시지가 붙어도 지금 읽던 메시지를 같은 자리에 둔다(#132).
    anchorTo: "end",
    // 글을 고르는 동안에는 맨 아래에 있어도 자라는 답변을 따라가지 않는다(#374).
    scrollEndThreshold: frozen ? -1 : 1,
    // 줄을 이어 놓으므로 반올림하면 줄마다 어긋남이 쌓인다.
    measureElement: (element, entry, instance) => entry?.borderBoxSize?.[0]?.blockSize ?? measureElement(element, entry, instance),
    rangeExtractor: (range) => textHold.withHeldRows(range, keys),
    observeElementOffset: observeScrollOffset,
    // 목록이 스스로 옮긴 자리를 적어, 사람이 굴린 것과 구별한다.
    scrollToFn: (offset, options, instance) => {
      const element = scrollParent.current;
      const before = element?.scrollTop;
      elementScroll(offset, options, instance);
      if (!element || before === undefined || before === element.scrollTop) return;
      listScrollTop.current = element.scrollTop;
      textHold.moved(before, element.scrollTop);
    },
    initialMeasurementsCache: scrollState.prevChatId === chatId ? scrollState.measurements : undefined,
  });
  // 다시 그리지 않고도 선택을 옮길 수 있어 높이가 바뀌기 직전의 기준 줄을 매번 확인한다.
  // 두 번 누르기를 기다리는 때처럼 기준 줄이 없으면 화면 위로 지나간 줄이 늘어난 만큼만 맞춘다.
  rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = frozen ? (row) => { const index = textHold.resizeAnchorIndex(); return index === undefined ? row.end <= (scrollParent.current?.scrollTop ?? 0) : row.index < index; } : undefined;
  React.useImperativeHandle(listRef, () => rowVirtualizer, [rowVirtualizer]);
  useEffect(() => () => { scrollState.measurements = rowVirtualizer.measurementsCache; }, [rowVirtualizer, scrollState]);
  // 목록 높이가 화면에 반영된 뒤에 재야 하므로 그릴 때마다 확인한다.
  useLayoutEffect(() => fixUnreachableOffset(rowVirtualizer));
  return <>
    {notice(rowVirtualizer)}
    <div className="messages" ref={scrollParent} {...events}>
      {empty}
      {/* 여백에서 맨 위의 글까지 선택되지 않도록 줄을 이어 놓고 생략한 줄의 높이만 여백으로 채운다(#374). */}
      {/* 실측 전에 줄이 커져도 아래 여백까지 함께 내려가야 앞줄이 늘어난 만큼 바로 스크롤할 수 있다. */}
      <div className="message-rows" style={{ minHeight: rowVirtualizer.getTotalSize() }}>
        {rowVirtualizer.getVirtualItems().map((row, order, rows) => <MessageRow key={row.key} message={visibleMessages[row.index]}
          index={row.index} marginTop={row.start - (rows[order - 1]?.end ?? 0)} focused={row.key === focusedMessageId}
          measure={rowVirtualizer.measureElement} render={children} />)}
      </div>
    </div>
  </>;
}

// 돌아왔을 때 새 답변 버튼을 보여주는 시간. 줄 표시는 그대로 남는다.
const NEW_REPLY_NOTICE_MS = 10_000;

// 채팅 화면이 새로 만들어져도 이어 갈 옆 목록의 상태.
export interface ChatListState { scrollTop: number; collapsed: Record<string, boolean> }

// 채팅 내역, 입력창, 실제 터미널, 종료·승인 동작을 제공한다.
export function ChatView({ chatLoad = "ready", onReloadChat, chatPick = "loading", onRetryPick, catchUp, onRetryCatchUp, user, temporary = false, chatViewMode, changeChatViewMode, providers, accounts, project, projects, setProject, addProject, deleteProject, chats, unloadedChatCount = 0, loadMoreChats, activeChats, otherComputerChats, projectElsewhere = [], attentionCount = 0, onOpenAttention, onOpenComputerChat, selectedChat, setSelectedChat, refreshChats, createChat, openNewChat, send, stop, interrupt, cycleMode, startChat, forkChat, continueChat, rewindChat, messages, queuedPrompts = [], cliQueue, editQueuedPrompt, cancelQueuedPrompt, sendQueuedPromptNow, sendCliQueueNow, promptSuggestion: cliSuggestion = null, hasMoreMessages, loadMoreMessages, usage, busy, socket, approvals, decide, scrollState, listState, sessionBackups, backupChat, deleteChats, restoreBackup, deleteBackup, onOpenProjectFile, onLinkFileLine, onOpenChat, onOpenSearchResult, searchPlaces, messageFocus = null, hasNewerMessages = false, loadNewerMessages, returnToLatestMessages, composerPrefill, clearComposerPrefill, composerDrafts, setComposerDraft, activeNodeId, activeComputerName, computers = [], computerProjectGroups, connectedComputers = [], onSelectComputerProject, onOpenGit }: Json): React.ReactElement {
  // 채팅을 보내고 멈추는 것은 관리자만 한다.
  const viewOnly = user?.role !== "admin";
  const draftKey = selectedChat?.id ? `${activeNodeId ?? ""}:${selectedChat.id}` : "";
  const draft = draftKey ? String(composerDrafts?.[draftKey] ?? "") : "";
  const setDraft = (value: string | ((current: string) => string)): void => {
    if (draftKey) setComposerDraft(draftKey, value);
  };
  // 올린 파일은 초안에 줄로 남기되 입력창에는 글만 보이고, 파일은 카드로 보여준다(#233).
  const { body: text, attachments } = useMemo(() => splitDraft(draft), [draft]);
  // 글만 바꾼다. 붙어 있는 파일은 그대로 둔다.
  const setText = (value: string | ((current: string) => string)): void => setDraft((current) => {
    const parts = splitDraft(current);
    return joinDraft({ ...parts, body: typeof value === "function" ? value(parts.body) : value });
  });
  const [pendingUploads, setPendingUploads] = useState<Array<PendingUpload & { chatId: number }>>([]);
  const chatUploads = pendingUploads.filter((item) => item.chatId === selectedChat?.id);
  // 파일만 붙인 상태에서 보내면 제안이 아니라 그 파일을 보낸다.
  const promptSuggestion = attachments.length || chatUploads.length ? null : cliSuggestion;
  const [viewModeSaving, setViewModeSaving] = useState(false);
  const [terminalSnapshotSaving, setTerminalSnapshotSaving] = useState(false);
  const [terminalSnapshotFilename, setTerminalSnapshotFilename] = useState("");
  const [subagentOpen, setSubagentOpen] = useState(false);
  const [subagentDelegations, setSubagentDelegations] = useState<Json[]>([]);
  const [nativeWorkingByChatId, setNativeWorkingByChatId] = useState<Record<number, number>>({});
  const [subagentsProjectId, setSubagentsProjectId] = useState<number | null>(null);
  const [backgroundCommandsByChatId, setBackgroundCommandsByChatId] = useState<Record<number, Json[]>>({});
  const [menuOpen, setMenuOpen] = useState(false);
  const [attachmentStatus, setAttachmentStatus] = useState("");
  const [sendError, setSendError] = useState("");
  const [branching, setBranching] = useState(false);
  const [rewinding, setRewinding] = useState(false);
  const [sessionActionStatus, setSessionActionStatus] = useState("");
  // 보던 채팅을 지워 다음 채팅으로 넘어갈 때 삭제 결과 안내까지 지워지지 않게 한다(#112).
  const keepActionStatusRef = useRef(false);
  const [selectingChats, setSelectingChats] = useState(false);
  const [selectedChatIds, setSelectedChatIds] = useState<number[]>([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  // 백업 목록은 평소엔 숨겨두고, 사용자가 "백업 목록" 버튼을 눌렀을 때만 펼쳐서 보여준다(항상
  // 보이면 목록이 길어질수록 정작 자주 쓰는 채팅 목록·전송창을 가린다).
  const [showBackups, setShowBackups] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 이전 구간을 붙인 횟수. 화면에 보이는 것이 없는 구간이었어도 이어서 불러올지 다시 판단하게 한다.
  const [loadedPages, setLoadedPages] = useState(0);
  const [interrupting, setInterrupting] = useState(false);
  // Shift+Tab 전송 중 버튼 연타로 중복 요청이 나가지 않도록 잠깐 비활성화한다.
  const [cyclingMode, setCyclingMode] = useState(false);
  const [modelOptions, setModelOptions] = useState<Json | null>(null);
  const [modelLoading, setModelLoading] = useState(false);
  const [modelApplying, setModelApplying] = useState(false);
  const [modelRefreshing, setModelRefreshing] = useState(false);
  const [selectedModelIndex, setSelectedModelIndex] = useState("");
  const [selectedEffortId, setSelectedEffortId] = useState("");
  // 상태·모델·바뀐 파일·한도는 상세 정보 칸에 모은다. 넓은 화면은 채팅 옆에 늘 두고, 좁은 화면은 눌러서 연다(#130).
  const detailDocked = useMediaQuery(DETAIL_PANEL_DOCKED_QUERY);
  const phone = useMediaQuery("(max-width: 700px)");
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailTab, setDetailTab] = useDetailTab();
  // 좁은 화면의 상세 정보 창은 뒤로가기로 닫는다. 없으면 화면을 떠나 앱이 처음부터 다시 열린다(#264).
  const dismissDetail = useDialogHistory(detailOpen, () => setDetailOpen(false), "chat-detail");
  useEffect(() => { if (detailDocked && detailOpen) dismissDetail(); }, [detailDocked]);
  // 채팅을 열고 대화를 먼저 받게 잠깐 둔 뒤, 상세 정보 창의 내용을 미리 받아 둔다. 옆에 펼쳐 둔 넓은 화면은 칸이 직접 받는다(#264).
  useEffect(() => {
    if (!selectedChat?.id || viewOnly || detailDocked) return;
    const timer = window.setTimeout(() => preloadDetail(Number(selectedChat.id)), 1_000);
    return () => window.clearTimeout(timer);
  }, [selectedChat?.id, viewOnly, detailDocked]);
  // 넓은 화면에서 접어 둔 상태는 다음에 열 때도 유지한다.
  const [detailCollapsed, setDetailCollapsed] = useState(() => localStorage.getItem("web_agent_manager_detail_collapsed") === "1");
  const detailVisible = detailDocked ? !detailCollapsed : detailOpen;
  // 임시로 로그인한 관리자는 서버가 브라우저와 명령 터미널을 열어 주지 않는다.
  const canOperate = user?.role === "admin" && !temporary;
  // 브라우저는 넓은 화면에서 상세 정보 자리에 나란히 두고, 좁은 화면에서는 전체 화면으로 연다(#288).
  const browserView = useBrowserView(selectedChat, socket, connectedComputers, canOperate, refreshChats);
  const browser = useChatBrowser(browserView.place, browserView.socket, canOperate);
  const [browserOpen, setBrowserOpen] = useState(false);
  const browserDocked = useMediaQuery("(min-width: 1100px)");
  const dismissBrowser = useDialogHistory(browserOpen && !browserDocked, () => setBrowserOpen(false), "chat-browser");
  const closeBrowser = (): void => { if (browserDocked) setBrowserOpen(false); else dismissBrowser(); };
  const browserVisible = browserOpen && Boolean(selectedChat) && canOperate;
  // 채팅 옆 터미널도 같은 자리를 쓴다(#313).
  const shells = useChatShells(selectedChat?.id, project?.id, socket, canOperate);
  const phoneUse = useChatPhone(selectedChat?.id, Boolean(selectedChat?.busy), socket, canOperate);
  const [shellOpen, setShellOpen] = useState(false);
  const dismissShell = useDialogHistory(shellOpen && !browserDocked, () => setShellOpen(false), "chat-shell");
  const closeShell = (): void => { if (browserDocked) setShellOpen(false); else dismissShell(); };
  const shellVisible = shellOpen && Boolean(selectedChat) && canOperate;
  // 채팅에서 누른 파일은 같은 자리에 나란히 연다. 채팅마다 보던 파일을 따로 기억한다(#301).
  const [filesByChat, setFilesByChat] = useState<Record<number, FileTarget | null>>({});
  const filesTarget = selectedChat && project ? filesByChat[selectedChat.id] ?? null : null;
  const setFilesTarget = (value: FileTarget | null): void => { if (selectedChat) setFilesByChat((current) => ({ ...current, [selectedChat.id]: value })); };
  const dismissFiles = useDialogHistory(Boolean(filesTarget) && !browserDocked, () => setFilesTarget(null), "chat-files");
  const openFiles = (path: string, line?: number): void => {
    if (!selectedChat || !project) { onOpenProjectFile(path, line); return; }
    setBrowserOpen(false);
    setShellOpen(false);
    setFilesTarget({ projectId: project.id, path, line: line ?? null, requestId: Date.now() });
  };
  const openShell = (): void => { setBrowserOpen(false); setFilesTarget(null); setShellOpen(true); };
  const sidePanelDocked = browserDocked && (browserVisible || shellVisible || Boolean(filesTarget));
  // 지금 채팅 옆에 나란히 놓인 칸. 폭은 칸마다 따로 기억한다(#392).
  const sidePane = sidePanelDocked ? browserVisible ? "browser" : shellVisible ? "shell" : "files" : detailDocked && detailVisible && selectedChat ? "detail" : null;
  const [openStepRows, setOpenStepRows] = useState<Record<string, boolean>>({});
  // 태블릿(701px~1180px)에서 긴 코드·diff 열람 시 좌측 채팅 목록을 접어 본문 폭을 넓힐 수 있게 한다.
  const [tabletSidebarCollapsed, setTabletSidebarCollapsed] = useState(false);
  // Claude·Codex 둘 다 CLI 자체 /rename 명령을 지원해, 채팅 제목을 눌러 바로 그 명령을 보낼 수 있게 한다.
  const [editingTitle, setEditingTitle] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [commandItems, setCommandItems] = useState<Json[]>([]);
  const [commandIndex, setCommandIndex] = useState(0);
  const [dismissedCommandText, setDismissedCommandText] = useState("");
  // 입력창에 "@파일"·"#채팅" 링크 멘션을 넣는 자동완성 상태. 파일은 현재 프로젝트 안에서 서버 검색으로,
  // 채팅은 전체 프로젝트 목록을 한 번 불러와 제목·번호로 클라이언트에서 걸러 보여준다.
  const [mention, setMention] = useState<{ type: "file" | "chat"; start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [fileMentionResults, setFileMentionResults] = useState<Json[]>([]);
  const [chatMentionSource, setChatMentionSource] = useState<Json[] | null>(null);
  const chatMentionLoadedRef = useRef(false);
  useEffect(() => { setEditingTitle(false); }, [selectedChat?.id]);
  const modelOptionsCache = useRef<Record<number, Json>>({});
  // 중지 시 방금 보낸 질문을 입력창에 복구해주기 위해 채팅별로 마지막 전송 텍스트를 기억해둔다.
  const [lastSentByChatId, setLastSentByChatId] = useState<Record<number, string>>({});
  // 도구·diff 상세 표시 여부는 다음 방문에도 유지되도록 localStorage에 저장한다.
  const [showToolDetails, setShowToolDetails] = useState(() => (localStorage.getItem("web_agent_manager_show_tool_details") ?? localStorage.getItem("myagent_show_tool_details")) === "1");
  useEffect(() => { localStorage.setItem("web_agent_manager_show_tool_details", showToolDetails ? "1" : "0"); }, [showToolDetails]);
  // 작업중 상태가 풀리면(응답 완료 또는 중단 확인) 중지 버튼의 진행 표시도 함께 정리한다.
  useEffect(() => { if (!busy) setInterrupting(false); }, [busy]);
  // 글 초안은 App의 chat별 메모리에 보존한다. 첨부 미리보기·오류·열린 메뉴처럼 다른 채팅에
  // 이어지면 안 되는 일시 UI만 선택 전환 때 초기화한다.
  useEffect(() => { setAttachmentStatus(""); setSendError(""); if (keepActionStatusRef.current) keepActionStatusRef.current = false; else setSessionActionStatus(""); setShowBackups(false); setMention(null); setTerminalSnapshotFilename(""); }, [selectedChat?.id]);
  // 프로젝트 전환 시 이전 프로젝트의 ID가 새 목록에서 선택된 것처럼 남지 않게 선택 모드를 닫는다.
  useEffect(() => { setSelectingChats(false); setSelectedChatIds([]); }, [project?.id]);
  // 다른 탭/웹소켓에서 채팅이 사라져도 일괄 작업 대상에는 현재 목록에 있는 ID만 남긴다.
  useEffect(() => {
    const existing = new Set((chats as Json[]).map((item: Json) => Number(item.id)));
    setSelectedChatIds((current) => current.filter((id) => existing.has(id)));
  }, [chats]);
  // 파일 미리보기의 줄 링크로 걸어둔 참조("[경로:줄](...)")를 이 채팅 입력창에 한 번만 채워 넣는다.
  // 위 초기화 effect보다 아래에 있어야, 채팅 전환과 동시에 온 요청이 초기화에 덮이지 않고 반영된다.
  const appliedPrefillRequestRef = useRef<number | null>(null);
  useEffect(() => {
    if (!composerPrefill || appliedPrefillRequestRef.current === composerPrefill.requestId) return;
    appliedPrefillRequestRef.current = composerPrefill.requestId;
    setText((current) => `${current}${current.trim() ? "\n" : ""}${composerPrefill.text} `);
    clearComposerPrefill();
    requestAnimationFrame(() => textarea.current?.focus());
  }, [composerPrefill, clearComposerPrefill]);
  useEffect(() => {
    let active = true;
    // 자동완성은 명령어·스킬만 쓰므로 느린 MCP 상태 점검(claude mcp list)을 부르지 않게 종류를 한정한다(#123).
    const params = new URLSearchParams({ kinds: "commands,skills" });
    if (project?.id) params.set("projectId", String(project.id));
    void api(`/tools/catalog?${params}`).then((data) => {
      if (active) setCommandItems((data.items || []).filter((item: Json) => ["commands", "skills"].includes(item.kind) && item.command).map((item: Json) => ({ ...item, description: serverLabel(item.description) })));
    }).catch(() => { if (active) setCommandItems([]); });
    return () => { active = false; };
  }, [project?.id]);
  // "@파일" 멘션은 입력할 때마다(살짝 debounce해서) 현재 프로젝트 안을 서버에서 이름으로 검색한다.
  useEffect(() => {
    if (mention?.type !== "file" || !project?.id) { setFileMentionResults([]); return; }
    let active = true;
    const timer = window.setTimeout(() => {
      const chatQuery = selectedChat?.id ? `&chatId=${selectedChat.id}` : "";
      void api(`/projects/${project.id}/files/search?q=${encodeURIComponent(mention.query)}${chatQuery}`).then((data) => {
        if (active) setFileMentionResults(data.matches || []);
      }).catch(() => { if (active) setFileMentionResults([]); });
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [mention?.type, mention?.query, project?.id, selectedChat?.id]);
  // "#채팅" 멘션은 전체 프로젝트 채팅 목록을 멘션이 열릴 때 한 번만 불러오고, 이후 글자 입력은
  // 클라이언트에서 제목·번호·공급자로 걸러 매 키 입력마다 다시 조회하지 않는다.
  useEffect(() => {
    if (mention?.type !== "chat") { chatMentionLoadedRef.current = false; return; }
    if (chatMentionLoadedRef.current) return;
    chatMentionLoadedRef.current = true;
    let active = true;
    void api("/chats").then((data) => { if (active) setChatMentionSource(data.chats || []); }).catch(() => { if (active) setChatMentionSource([]); });
    return () => { active = false; };
  }, [mention?.type]);
  useEffect(() => { setMentionIndex(0); }, [mention?.type, mention?.query]);
  // 화살표로 하이라이트가 목록 스크롤 밖으로 벗어나도 화면엔 그대로라 "화살표가 안 먹는 것"처럼
  // 보였다(실사용 보고) — 인덱스가 바뀔 때마다 그 행을 스크롤 컨테이너 안에서 보이게 당겨온다.
  const activeMentionRowRef = useRef<HTMLElement | null>(null);
  useEffect(() => { activeMentionRowRef.current?.scrollIntoView({ block: "nearest" }); }, [mentionIndex, mention?.type, mention?.query]);
  const chatMentionResults = useMemo(() => {
    if (mention?.type !== "chat" || !chatMentionSource) return [];
    const needle = mention.query.trim().toLowerCase();
    return chatMentionSource
      .filter((item: Json) => !needle || String(item.id).includes(needle) || String(item.title || "").toLowerCase().includes(needle) || String(item.provider || "").toLowerCase().includes(needle))
      .slice(0, 30);
  }, [chatMentionSource, mention?.type, mention?.query]);
  const mentionResults: Json[] = mention?.type === "file" ? fileMentionResults : mention?.type === "chat" ? chatMentionResults : [];
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composer = useComposerOpen();
  // 쓰던 글이나 첨부가 있으면 전송 버튼이 필요하므로 줄이지 않는다(#159).
  // 넓은 화면에서는 누를 때마다 높이가 바뀌면 불편하므로 좁은 화면에서만 줄인다(#187).
  const composerIdle = phone && !composer.open && !text && !attachments.length && !chatUploads.length;
  const messagesTouchY = useRef(0);
  // 휴대폰에서 손으로 대화를 스크롤하면 키보드를 닫고 입력창을 한 줄로 줄인다. 쓰던 글이 있으면 그대로 둔다(#189).
  function collapseComposerOnScroll(event: React.TouchEvent): void {
    if (!phone || !composer.open || text || attachments.length || chatUploads.length || Math.abs(event.touches[0].clientY - messagesTouchY.current) < 10) return;
    textarea.current?.blur();
    composer.collapse();
  }
  // 한글 등 IME 조합 중에 받은 Ctrl/Alt+Enter 전송을 조합 확정 직후로 미뤄두는 예약 표시(#191).
  const submitAfterComposition = useRef(false);
  // placeholder 문구 때문에 빈 입력창이 항상 여러 줄 자리를 차지하지 않도록, 안내문은 짧게 두고 대신
  // 실제로 입력한 내용 길이에 맞춰 높이를 늘리고 줄인다(최대 높이는 CSS max-height가 그대로 제한).
  useLayoutEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = "auto";
    // box-sizing: border-box라 scrollHeight(테두리 제외)를 그대로 height에 넣으면 테두리 두께만큼
    // 안쪽 표시 영역이 모자라진다 — 테두리 두께를 더해야 실제 내용이 잘리지 않는다.
    const borderWidth = element.offsetHeight - element.clientHeight;
    element.style.height = `${element.scrollHeight + borderWidth}px`;
  }, [text]);
  // app-server 후보는 PTY를 만들지 않는다. 계정 기본값이 터미널이어도 이 채팅만 history 기반
  // 채팅 화면으로 고정해 빈 터미널과 원시 입력 경로를 노출하지 않는다.
  const structuredChat = selectedChat?.interactive_transport === "app_server";
  const terminalMode = !structuredChat && effectiveChatViewMode(user?.role, chatViewMode) === "terminal";
  const scrollParent = useRef<HTMLDivElement>(null);
  // scrollState는 App이 들고 있는 객체라 이 컴포넌트가 언마운트(다른 탭 이동)됐다 다시 마운트돼도 유지된다.
  // 로컬 useRef로 두면 탭을 벗어났다 돌아올 때마다 "채팅이 바뀐 것"으로 오인해 매번 처음부터 다시 정렬하고,
  // 그 과정에서 자동 이전 메시지 로드가 재발동해 스크롤이 과거 쪽으로 튀는 문제가 있었다.
  const prevChatId = { get current(): number | null { return scrollState.prevChatId; }, set current(value: number | null) { scrollState.prevChatId = value; } };
  // approvals는 App이 프로젝트 구분 없이 전역으로 불러온 목록이라, 그대로 쓰면 다른 프로젝트 채팅의
  // 승인 요청까지 여기 섞여 보였다(사용자가 실제로 겪음 — 다른 프로젝트 승인 카드를 이 프로젝트
  // 것으로 착각해 잘못 응답하면서 의도치 않은 세션에 입력이 들어감). chats는 이미 현재 프로젝트로
  // 필터된 목록이므로 그 chat_id 집합으로 한 번 더 좁힌다.
  const projectChatIds = useMemo(() => new Set(chats.map((item: Json) => item.id)), [chats]);
  // 프로젝트의 실제 worktree 목록. 채팅 목록만으로 그룹을 만들면 아직 채팅이 없는 worktree는
  // 화면에서 아예 사라져, 워크트리가 지워진 것인지 채팅만 없는 것인지 구분할 수 없었다.
  const [projectWorktrees, setProjectWorktrees] = useState<Json[]>([]);
  // 채팅 목록 배지는 기존 위임 API만 재사용하고, 목록 자체를 다시 부르지 않는다.
  useEffect(() => {
    if (!project?.id || user?.role !== "admin") {
      setSubagentDelegations([]);
      setNativeWorkingByChatId({});
      setBackgroundCommandsByChatId({});
      return;
    }
    let active = true;
    const poll = (): void => {
      void api(`/projects/${project.id}/agent-delegations`).then((data) => {
        if (!active) return;
        setSubagentDelegations(data.delegations || []);
        setNativeWorkingByChatId(mergeWorkingSubagentCounts(data.nativeWorkingByChatId || {}, data.remoteWorkingByChatId));
        setSubagentsProjectId(project.id);
        setBackgroundCommandsByChatId(data.backgroundCommandsByChatId || {});
      }).catch(() => {
        if (!active) return;
        setSubagentDelegations([]);
        setNativeWorkingByChatId({});
        setBackgroundCommandsByChatId({});
      });
    };
    poll();
    const timer = window.setInterval(poll, CHAT_SUBAGENT_BADGE_POLL_MS);
    return () => { active = false; window.clearInterval(timer); };
    // 답변이 끝난 순간 바로 다시 읽어, 뒤에서 도는 작업이 있는데 잠시 대기중으로 보이지 않게 한다.
  }, [project?.id, user?.role, selectedChat?.id, selectedChat?.busy]);
  // 지금 프로젝트의 채팅은 자주 새로 읽는 값을, 다른 프로젝트의 채팅은 목록에 담겨 온 값을 쓴다.
  const withSubagents = (chat: Json): Json => subagentsProjectId === project?.id && projectChatIds.has(chat.id) ? { ...chat, working_subagents: workingSubagentCounts[chat.id] ?? 0 } : chat;
  const workingSubagentCounts = useMemo(
    () => mergeWorkingSubagentCounts(workingSubagentCountsBySourceChat(subagentDelegations), nativeWorkingByChatId),
    [subagentDelegations, nativeWorkingByChatId],
  );
  // Git 저장소가 아닌 프로젝트면 다시 확인하는 함수를 담아 둔다. 저장소면 비어 있다.
  const recheckRepository = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!project?.id) { setProjectWorktrees([]); return; }
    let active = true;
    const show = (worktrees: Json[], result: unknown): void => {
      if (!active) return;
      setProjectWorktrees(worktrees);
      recheckRepository.current = isNotRepository(result) ? load : null;
    };
    const load = (): void => { void api(`/projects/${project.id}/git/workspaces`).then((data) => show(data.workspaces || [], data)).catch((error) => show([], error)); };
    load();
    // 밖에서 만든 worktree도 곧 보이도록 주기적으로 다시 읽는다. Git 저장소가 아니면 되풀이해 묻지 않는다(#160).
    const timer = window.setInterval(() => { if (!recheckRepository.current) load(); }, 30_000);
    return () => { active = false; recheckRepository.current = null; window.clearInterval(timer); };
  }, [project?.id]);
  // AI가 git init을 했을 수 있으므로 저장소가 아니던 프로젝트는 답변이 끝날 때 한 번 다시 확인한다.
  useEffect(() => { if (!selectedChat?.busy) recheckRepository.current?.(); }, [selectedChat?.busy]);
  // 채팅을 작업공간별로 묶는다. 프로젝트 공유 checkout 채팅과 worktree별 채팅을 따로 보기 위함이다.
  const chatGroups = useMemo(() => {
    const groups = new Map<string, { key: string; label: string; branch: string | null; worktreePath: string | null; chats: Json[] }>();
    for (const item of chats as Json[]) {
      // 프로젝트 없는 대화는 채팅마다 폴더가 달라 폴더별로 묶지 않는다(#104).
      const worktreePath = project?.projectless ? null : item.worktree_path || null;
      const key = worktreePath ?? "__project__";
      const label = worktreePath ? t("{branch} 워크트리", { branch: item.git_branch || "worktree" }) : project?.projectless ? t("프로젝트 없는 채팅") : t("프로젝트 채팅");
      const group = groups.get(key) ?? { key, label, branch: (item.git_branch || null) as string | null, worktreePath, chats: [] as Json[] };
      group.chats.push(item);
      groups.set(key, group);
    }
    // 같은 프로젝트를 둔 다른 컴퓨터의 채팅은 프로젝트 묶음에 최근 순서로 섞는다(#297).
    const elsewhere = projectElsewhere as Array<{ nodeId: string | null; computer: string; chat: Json }>;
    if (elsewhere.length) {
      const group = groups.get("__project__") ?? { key: "__project__", label: t("프로젝트 채팅"), branch: null, worktreePath: null, chats: [] as Json[] };
      group.chats = [...group.chats, ...elsewhere.map(({ nodeId, computer, chat }): Json => ({ ...chat, elsewhere: { nodeId, computer } }))]
        .sort(byRecentChat);
      groups.set(group.key, group);
    }
    // 채팅이 하나도 없는 worktree도 빈 묶음으로 넣어둔다. 공유 checkout(main)은 "프로젝트 채팅"과
    // 같은 폴더라 중복이므로 제외한다.
    for (const item of projectWorktrees) {
      const worktreePath = String(item.path || "");
      if (!worktreePath || item.main || groups.has(worktreePath)) continue;
      const branch = (item.branch || null) as string | null;
      groups.set(worktreePath, {
        key: worktreePath,
        label: t("{branch} 워크트리", { branch: branch || worktreePath.split("/").filter(Boolean).pop() || "worktree" }),
        branch,
        worktreePath,
        chats: [],
      });
    }
    // 프로젝트 채팅을 항상 위에 두고 worktree는 브랜치 이름순으로 정렬한다.
    return [...groups.values()].sort((a, b) => {
      if (!a.worktreePath) return -1;
      if (!b.worktreePath) return 1;
      return a.label.localeCompare(b.label);
    });
  }, [chats, projectWorktrees, project?.projectless, projectElsewhere]);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() => listState.collapsed);
  useEffect(() => { listState.collapsed = collapsedGroups; }, [collapsedGroups]);
  // 컴퓨터를 옮겨 화면이 새로 만들어져도 목록을 보던 자리에 둔다(#324).
  const chatListRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (chatListRef.current) chatListRef.current.scrollTop = listState.scrollTop; }, []);
  const [groupBusy, setGroupBusy] = useState("");

  // 묶음에서 채팅을 시작한다. worktree 묶음이면 같은 폴더를 쓰는 채팅으로 만든다.
  async function createChatInGroup(group: { branch: string | null; worktreePath: string | null }, provider: string, accountId?: number | null): Promise<void> {
    if (!project) return;
    if (!group.worktreePath) { await createChat(provider, accountId); return; }
    setGroupBusy(`${provider}:${group.worktreePath}`);
    try {
      // 이미 있는 폴더를 그대로 지정한다. 브랜치만 넘기면 앱 관리 경로에만 worktree를 만들려 해서,
      // 밖에서 만든 worktree 묶음에서는 "이미 체크아웃된 브랜치"로 실패한다.
      await openNewChat("/chats/worktree", {
        projectId: project.id,
        provider,
        accountId: accountId ?? null,
        branch: group.branch,
        worktreePath: group.worktreePath,
        create: false,
        ...(group.branch ? { title: t("{branch} 작업", { branch: group.branch }) } : {}),
      });
      await refreshChats();
    } catch (error: any) {
      window.alert(error?.message || t("채팅을 시작하지 못했습니다."));
    } finally {
      setGroupBusy("");
    }
  }

  // 채팅이 쓸 인증 계정을 바꾼다. 계정마다 세션 기록이 따로라 기존 대화는 재개할 수 없고,
  // 서버도 실행 중인 채팅은 거부하므로 정지 상태에서만 노출한다.
  async function changeAccount(accountId: number): Promise<void> {
    if (!selectedChat) return;
    if (!window.confirm(t("계정을 바꾸면 이 채팅의 지난 대화는 이어서 재개할 수 없고, 다음 시작부터 새 대화로 진행됩니다.\n(대화 기록 자체는 지워지지 않아 계정을 되돌리면 다시 이어갈 수 있습니다.)\n\n계속할까요?"))) return;
    try {
      const { conversation } = await api(`/chats/${selectedChat.id}/account`, { method: "PUT", body: JSON.stringify({ accountId }) });
      if (conversation?.lost) window.alert(t("그 계정에서 하던 대화의 기록 파일이 없어져 새 대화로 시작합니다."));
      await refreshChats();
    } catch (error: any) {
      window.alert(error?.message || t("계정을 바꾸지 못했습니다."));
    }
  }

  // 위임으로 만든 자식 채팅은 채팅 목록에서 빠지므로, 목록이 아니라 승인이 속한 프로젝트(chat_project_id)나
  // 지금 연 채팅으로 거른다. 목록 기준이면 자식 채팅의 승인이 자식·부모 화면 모두에서 사라졌다(#150).
  const pendingApprovals = approvals.filter((item: Json) => needsAnswer(item) && (
    projectChatIds.has(item.chat_id)
    || (project?.id != null && Number(item.chat_project_id) === Number(project.id))
    || item.chat_id === selectedChat?.id
  ));
  const selectedApprovals = pendingApprovals.filter((item: Json) => item.chat_id === selectedChat?.id);
  // delegate로 만든 자식 채팅의 승인은 부모가 결과를 기다리는 동안 바로 처리할 수 있어야 한다.
  // 모바일에서는 프로젝트 전체 approval-list가 숨겨지므로 API가 제공한 최신 위임 source 연결을
  // 이용해 부모 대화 안에 전달한다. 대상 채팅 자체의 inline 카드와 섞이지 않게 별도로 표시한다.
  const delegatedApprovals = pendingApprovals.filter((item: Json) => (
    item.chat_id !== selectedChat?.id
    && Number(item.delegation_source_chat_id) === Number(selectedChat?.id)
  ));
  // 채팅 상태에 뒤에서 도는 서브 에이전트를 합쳐 표시한다.
  const activityOf = (chat: Json) => chatActivity(withSubagents(chat), approvals);
  const selectedActivity = selectedChat ? activityOf(selectedChat) : null;
  const backgroundSummary = selectedChat && selectedActivity?.className === "background"
    ? t("서브 에이전트 {count}개", { count: withSubagents(selectedChat).working_subagents })
    : "";
  const providerList = Array.isArray(providers) ? providers : [];
  const providerMeta = (provider: string | null | undefined): Json => providerList.find((item: Json) => item.id === provider) || { id: provider, label: provider, usageWindowId: "session", usageWindowLabels: {}, supportsPermissionMode: false };
  const accountList: Json[] = Array.isArray(accounts) ? accounts : [];
  // 이어하기 창을 연 채팅의 번호. 다른 채팅으로 바뀌면 그 채팅에 창이 뜨지 않고, 돌아와도 다시 뜨지 않는다(#406).
  const [continuing, setContinuing] = useState<number | null>(null);
  useEffect(() => { setContinuing(null); }, [selectedChat?.id]);
  // 이 채팅을 이어갈 수 있는 다른 컴퓨터(#406).
  const otherComputers: ContinueComputer[] = computers.length ? [{ id: null, name: MAIN_COMPUTER }, ...computers].filter((item) => item.id !== activeNodeId) : [];
  const [searchOpen, setSearchOpen] = useState(false);
  const createTargets = accountTargets(providerList, accountList);
  // 지금 쓰는 계정은 맨 뒤로 보내 다른 계정이 먼저 골라지게 한다.
  const usesCurrentAccount = (target: AccountTarget): boolean => target.provider === selectedChat?.provider && (target.accountId === null || target.accountId === (selectedChat?.account_id ?? accountList.find((account: Json) => account.provider === target.provider && account.is_default)?.id));
  const continueTargets = [...createTargets].sort((left, right) => Number(usesCurrentAccount(left)) - Number(usesCurrentAccount(right)));
  const accountLabel = (chat: Json | null): string => {
    const account = accountList.find((item: Json) => item.id === chat?.account_id);
    return account && !account.is_default ? account.label : "";
  };
  const selectedProvider = providerMeta(selectedChat?.provider);
  // 선호 창이 일시적으로 사라지면(특히 Codex 5시간 창은 제품 정책에 따라 다시 없어질 수 있음)
  // 주간 창, 그마저 없으면 첫 창으로 내려가 상태바를 비우지 않는다.
  const usageRecord = (selectedChat?.account_id
    ? usage.find((item: Json) => item.provider === selectedChat?.provider && item.account_id === selectedChat?.account_id)
    : undefined)
    ?? usage.find((item: Json) => item.provider === selectedChat?.provider);
  const selectedUsageWindows = usageRecord ? usageWindows(usageRecord) : [];
  const [countdownNow, setCountdownNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setCountdownNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const summaryUsageSelection = selectSummaryUsageWindow(selectedUsageWindows, selectedProvider.usageWindowId);
  const summaryUsageWindow = summaryUsageSelection?.window ?? null;
  const summaryUsageResetIn = summaryUsageWindow ? usageResetNote(summaryUsageWindow, countdownNow) : null;
  const summaryUsageTitle = summaryUsageWindow
    ? `${tLabel(selectedProvider.usageWindowLabels?.[summaryUsageWindow.id] || summaryUsageWindow.label || t("사용량"))} ${summaryUsageWindow.usedPercent}%${summaryUsageWindow.resetAt ? ` · ${t("초기화 {time}", { time: formatUsageResetAt(summaryUsageWindow.resetAt, countdownNow) })}` : ""}`
    : undefined;
  useEffect(() => {
    let active = true;
    if (!selectedChat?.provider) {
      setModelOptions(null);
      setSelectedModelIndex("");
      setSelectedEffortId("");
      return;
    }
    // 캐시 또는 새 조회 결과를 현재 채팅 모델명 기준 선택값으로 반영한다.
    const applyOptions = (options: Json): void => {
      if (!active || options?.provider !== selectedChat.provider) return;
      setModelOptions(options);
      const currentModel = preferredModelOption(options, selectedChat);
      const currentEffort = preferredEffortOption(options, selectedChat);
      setSelectedModelIndex(currentModel ? String(currentModel.index) : "");
      setSelectedEffortId(currentEffort?.id || "");
    };
    const cached = modelOptionsCache.current[selectedChat.id];
    if (cached) applyOptions(cached);
    else {
      setModelOptions(null);
      setSelectedModelIndex("");
      setSelectedEffortId("");
    }
    setModelLoading(true);
    void api(`/models/${selectedChat.provider}`).then((data) => {
      const options = data.options;
      if (!active || options?.provider !== selectedChat.provider) return;
      if (options?.models?.length || options?.efforts?.length) {
        modelOptionsCache.current[selectedChat.id] = options;
        applyOptions(options);
      } else if (cached) applyOptions(cached);
    }).catch(() => undefined).finally(() => { if (active) setModelLoading(false); });
    return () => { active = false; };
  }, [selectedChat?.id, selectedChat?.provider, selectedChat?.model]);
  // 사용자가 직접 눌렀을 때 공급자의 direct 모델 카탈로그를 다시 읽고, 실패한 경우에만 TUI로 폴백한다.
  async function refreshModelOptions(): Promise<void> {
    if (!selectedChat?.provider) return;
    setModelRefreshing(true);
    try {
      const data = await api(`/models/${selectedChat.provider}/refresh`, { method: "POST" });
      const options = data.options;
      if (options?.provider !== selectedChat.provider) return;
      modelOptionsCache.current[selectedChat.id] = options;
      setModelOptions(options);
      const currentModel = preferredModelOption(options, selectedChat);
      const currentEffort = preferredEffortOption(options, selectedChat);
      setSelectedModelIndex(currentModel ? String(currentModel.index) : "");
      setSelectedEffortId(currentEffort?.id || "");
    } catch (error: any) {
      window.alert(error?.message || t("모델 목록 새로고침에 실패했습니다."));
    } finally {
      setModelRefreshing(false);
    }
  }
  // 선택한 모델의 안정 ID와 추론 강도를 채팅에 적용한다(TUI는 /model 메뉴, Codex app-server는 저장 후 다음 턴에 전달).
  // 실제 이름(resolvedLabel)도 함께 보내, 메뉴가 짧은 이름 대신 `Opus 5.6`처럼 전체 이름을 보여줘도 찾게 한다(#236).
  async function applyModelSelection(): Promise<void> {
    if (!selectedChat || !selectedModelIndex) return;
    const selectedModel = modelOptions?.models?.find((item: Json) => String(item.index) === selectedModelIndex);
    if (!selectedModel?.id) return;
    setModelApplying(true);
    try {
      await api(`/chats/${selectedChat.id}/model`, { method: "POST", body: JSON.stringify({ modelIndex: Number(selectedModelIndex), modelId: selectedModel.id, modelLabel: selectedModel.resolvedLabel || null, effortId: selectedEffortId || null }) });
      await refreshChats();
    } catch (error: any) {
      window.alert(error?.message || t("모델 변경에 실패했습니다."));
    } finally {
      setModelApplying(false);
    }
  }
  // 입력한 이름을 실제 CLI의 /rename 명령으로 보낸다(Claude·Codex 둘 다 지원). 성공하면 서버가
  // chats.title도 함께 갱신해 웹소켓으로 알려주므로, 여기서는 별도로 로컬 상태를 앞서 바꾸지 않는다.
  async function submitRename(): Promise<void> {
    if (!selectedChat || !renameValue.trim()) return;
    setRenaming(true);
    try {
      await api(`/chats/${selectedChat.id}/rename`, { method: "POST", body: JSON.stringify({ name: renameValue.trim() }) });
      setEditingTitle(false);
    } catch (error: any) {
      window.alert(error?.message || t("이름 변경에 실패했습니다."));
    } finally {
      setRenaming(false);
    }
  }
  // 백업 시각을 사이드바에 들어갈 짧은 표시로 변환한다.
  function formatBackupTime(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale);
  }
  // 선택된 채팅의 현재 JSONL 기록을 백업한다.
  async function handleBackup(): Promise<void> {
    if (!selectedChat) return;
    setSessionActionStatus(t("백업 중…"));
    try {
      await backupChat(selectedChat.id);
      setSessionActionStatus(t("백업했습니다."));
    } catch (error: any) {
      setSessionActionStatus(error?.message || t("백업에 실패했습니다."));
    }
  }
  // 선택된 채팅을 백업 없이 앱과 공급자 기록에서 삭제한다.
  // 삭제를 맡긴 뒤 결과를 짧게 알린다. 백업과 정리는 서버가 뒤에서 이어서 한다(#112).
  async function requestDelete(ids: number[], backup: boolean): Promise<boolean> {
    setSessionActionStatus(t("삭제 요청 중…"));
    try {
      const deleted = await deleteChats(ids, backup, () => setSessionActionStatus(t("연결이 느려 삭제 요청의 답을 기다리고 있습니다. 화면을 닫지 말고 잠시 기다려 주세요.")));
      keepActionStatusRef.current = !!selectedChat && deleted.includes(Number(selectedChat.id));
      const missed = ids.length - deleted.length;
      setSessionActionStatus([backup ? t("{count}개 채팅을 목록에서 지웠습니다. 백업과 정리는 서버가 이어서 합니다.", { count: deleted.length }) : t("{count}개 채팅을 목록에서 지웠습니다. 정리는 서버가 이어서 합니다.", { count: deleted.length }), missed && t("{count}개는 이미 지워졌거나 삭제하지 못했습니다.", { count: missed })].filter(Boolean).join(" "));
      return true;
    } catch (error: any) {
      setSessionActionStatus(error?.message || t("삭제에 실패했습니다."));
      return false;
    }
  }
  async function handleDeleteOnly(): Promise<void> {
    if (!selectedChat || !window.confirm(deleteConfirmMessage(t("이 세션을 백업 없이 삭제할까요? 실행 중이면 먼저 종료됩니다.")))) return;
    await requestDelete([Number(selectedChat.id)], false);
  }
  // 선택된 채팅을 백업한 뒤 앱과 공급자 기록에서 삭제한다.
  // 삭제하려는 채팅이 그 worktree를 쓰는 마지막 채팅이면 폴더까지 정리된다.
  // 되돌릴 수 없는 일이라 지우기 전에 그 사실을 확인 문구에 함께 보여준다.
  function deleteConfirmMessage(base: string): string {
    const worktreePath = selectedChat?.worktree_path;
    // 프로젝트 없는 대화의 폴더에는 앱이나 사용자의 결과물이 있어 WAM이 지우지 않는다(#104).
    if (worktreePath && project?.projectless) return `${base}\n\n${t("작업 폴더와 파일은 그대로 남습니다.")}\n${worktreePath}`;
    if (!worktreePath) return base;
    const sharing = (chats as Json[]).filter((item: Json) => item.worktree_path === worktreePath).length;
    if (sharing > 1) return `${base}\n\n${t("이 작업공간은 다른 채팅 {count}개도 함께 쓰고 있어 폴더는 그대로 남습니다.", { count: sharing - 1 })}`;
    return `${base}\n\n${t("이 채팅이 작업공간을 쓰는 마지막 채팅이라, 삭제하면 작업공간 폴더도 함께 정리됩니다.")}\n${selectedChat?.git_branch || ""}\n${worktreePath}\n\n${t("커밋하지 않은 변경이 있으면 삭제가 취소되고 목록에 다시 나타납니다.")}`;
  }

  async function handleDelete(): Promise<void> {
    if (!selectedChat || !window.confirm(deleteConfirmMessage(t("이 세션을 백업한 뒤 삭제할까요? 실행 중이면 먼저 종료됩니다. 백업할 기록이 없으면 그냥 삭제합니다.")))) return;
    await requestDelete([Number(selectedChat.id)], true);
  }
  function toggleChatSelection(chatId: number): void {
    if (bulkDeleting) return;
    setSelectedChatIds((current) => current.includes(chatId) ? current.filter((id) => id !== chatId) : [...current, chatId]);
  }
  function closeChatSelection(): void {
    if (bulkDeleting) return;
    setSelectingChats(false);
    setSelectedChatIds([]);
  }
  function toggleAllChats(): void {
    if (bulkDeleting) return;
    const ids = (chats as Json[]).map((item: Json) => Number(item.id));
    setSelectedChatIds(selectedChatIds.length === ids.length ? [] : ids);
  }
  // 선택한 채팅들이 특정 worktree의 마지막 사용자들이면 단건 삭제를 순서대로 수행하는 마지막 단계에서
  // 그 폴더도 정리된다. 확인창에 예상 폴더 수를 알려 단건 삭제와 같은 안전 정보를 유지한다.
  function bulkDeleteConfirmMessage(backup: boolean, selected: Json[]): string {
    const selectedIds = new Set(selected.map((item: Json) => Number(item.id)));
    const selectedWorktrees = new Set(selected.map((item: Json) => item.worktree_path).filter(Boolean));
    const removableWorktrees = [...selectedWorktrees].filter((worktreePath) => {
      const sharing = (chats as Json[]).filter((item: Json) => item.worktree_path === worktreePath);
      return sharing.length > 0 && sharing.every((item: Json) => selectedIds.has(Number(item.id)));
    });
    const base = backup
      ? t("선택한 채팅 {count}개를 각각 백업한 뒤 삭제할까요? 실행 중인 채팅은 먼저 종료됩니다. 백업할 기록이 없는 채팅은 그냥 삭제합니다.", { count: selected.length })
      : t("선택한 채팅 {count}개를 백업 없이 삭제할까요? 실행 중인 채팅은 먼저 종료됩니다.", { count: selected.length });
    if (!removableWorktrees.length || project?.projectless) return base;
    return `${base}\n\n${t("선택 결과 마지막 채팅이 없어지는 작업공간 {count}개도 함께 정리됩니다. 커밋하지 않은 변경이 있는 작업공간의 채팅은 삭제가 취소되고 목록에 다시 나타납니다.", { count: removableWorktrees.length })}`;
  }
  async function handleBulkDelete(backup: boolean): Promise<void> {
    const selected = (chats as Json[]).filter((item: Json) => selectedChatIds.includes(Number(item.id)));
    if (!selected.length || !window.confirm(bulkDeleteConfirmMessage(backup, selected))) return;
    setBulkDeleting(true);
    try {
      if (await requestDelete(selected.map((item: Json) => Number(item.id)), backup)) {
        setSelectedChatIds([]);
        setSelectingChats(false);
      }
    } finally {
      setBulkDeleting(false);
    }
  }
  // 백업된 JSONL을 원래 공급자 기록 저장소에 되돌리고 채팅을 복원한다.
  async function handleRestore(backupId: string): Promise<void> {
    if (!confirmRestore()) return;
    setSessionActionStatus(t("복원 중…"));
    try {
      setSessionActionStatus(restoreWarning(await restoreBackup(backupId)) || t("복원했습니다."));
      setMenuOpen(false);
    } catch (error: any) {
      setSessionActionStatus(error?.message || t("복원에 실패했습니다."));
    }
  }
  // 백업 사본만 지운다(원본 채팅·공급자 기록은 그대로) — 되돌릴 수 없어 먼저 확인받는다.
  async function handleDeleteBackup(backupId: string): Promise<void> {
    if (!window.confirm(t("이 백업을 삭제할까요? 되돌릴 수 없습니다."))) return;
    setSessionActionStatus(t("백업 삭제 중…"));
    try {
      await deleteBackup(backupId);
      setSessionActionStatus(t("백업을 삭제했습니다."));
    } catch (error: any) {
      setSessionActionStatus(error?.message || t("백업 삭제에 실패했습니다."));
    }
  }
  // 도구·상세 전용 메시지는 showToolDetails가 꺼져 있으면 아예 렌더링되지 않는데(MessageCard가 null 반환),
  // 이런 항목까지 가상 스크롤 카운트에 포함되면 실제로는 화면에 없는 항목이 추정 높이(90px)만큼 전체 높이를
  // 부풀려 "맨 아래로" 이동이 중간에서 멈추는 원인이 된다. 렌더링될 항목만 미리 걸러 카운트를 맞춘다.
  // CLI 대기열에 보이는 글은 아래 대기 요청 창에만 보여, 같은 글이 두 번 나오지 않게 한다(#133).
  const shownMessages = useMemo(() => withoutCliQueued(messages, cliQueue.items), [messages, cliQueue]);
  const visibleMessages = useMemo(() => (showToolDetails ? withToolStepRows : withoutToolDetails)(shownMessages), [shownMessages, showToolDetails]);
  // 대화가 길어져도 렉 없이 화면에 보이는 메시지만 렌더링한다. 실제 높이가 제각각이라 렌더 후 다시 측정한다.
  // id로 키를 잡아야 앞쪽에 이전 메시지가 붙어 인덱스가 밀려도 이미 측정한 높이가 엉키지 않는다.
  const activeTurnUserMessageId = useMemo(() => {
    if (!busy) return null;
    // 유휴 상태에서 방금 보낸 전송 중 메시지가 있으면 이전 완료 턴의 사용자 메시지에 "작업 중"을 붙이지 않는다.
    const hasIdleOptimistic = visibleMessages.some((item: Json) => item.optimistic && item.deliveryState !== "command_sent" && !item.queuedWhileBusy && item.deliveryState !== "queued_busy");
    if (hasIdleOptimistic) return null;
    for (let index = visibleMessages.length - 1; index >= 0; index -= 1) {
      const item = visibleMessages[index];
      if (!item.optimistic && item.role === "user") return item.id;
    }
    return null;
  }, [busy, visibleMessages]);
  const textHold = useTextHold(scrollParent, `${selectedChat?.id ?? ""} ${terminalMode}`);
  scrollState.releaseText = textHold.release;
  const listScrollTop = useRef<number | null>(null);
  const listRef = useRef<MessageVirtualizer | null>(null);
  // 이전 메시지 자동 로드는 실제로 사용자가 손으로 위로 스크롤했을 때만 허용한다. 그렇지 않으면 아래
  // "맨 아래 정렬"·"위치 유지"가 실행하는 프로그래밍적 스크롤 중에도 자동 로드가 발동해, 과거 메시지가
  // 앞에 붙어 배열이 바뀌고 다시 로드 조건에 걸리는 무한 로드로 이어졌다.
  // scrollState에 저장해 탭을 벗어났다 돌아와도(컴포넌트 재마운트) 유지되게 한다.
  const programmaticScrollRef = useRef(0);
  // 모바일에서 스크롤하면 브라우저 주소창이 접히며 100dvh 기반 컨테이너 자체가 커지는데(아래 ResizeObserver
  // 참고), 그 순간 "맨 아래였는지"를 판단할 기준이 필요해 매 스크롤마다 갱신해둔다.
  const wasNearBottomRef = useRef(!scrollState.userScrolled);
  // 실제 스크롤 입력이 시작되면 진행 중인 하단 정렬을 취소해 사용자가 고른 위치를 우선한다.
  function cancelAutomaticScroll(): void {
    if (programmaticScrollRef.current <= 0) return;
    settleTokenRef.current += 1;
    programmaticScrollRef.current = 0;
  }
  // 줄을 재며 높이가 바뀌면 브라우저의 키보드 스크롤 애니메이션이 중간에서 멈출 수 있다.
  function handleMessagesKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.defaultPrevented || event.target !== event.currentTarget || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    if (!["Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    cancelAutomaticScroll();
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      event.currentTarget.scrollTop = event.key === "Home" ? 0 : event.currentTarget.scrollHeight;
    }
  }
  // 사람이 움직인 경우에만 따라가기를 바꾸고 이전 글을 불러온다.
  function handleMessagesScroll(): void {
    const element = scrollParent.current;
    if (!element) return;
    scrollState.scrollTop = element.scrollTop;
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    // 뒤에 더 있는 과거 구간의 끝은 대화의 끝이 아니므로 따라 내려가지 않는다(#162).
    const nearBottom = remaining < 24 && !hasNewerMessages;
    wasNearBottomRef.current = nearBottom;
    // 글을 고르는 동안 목록이 자리를 맞춘 것은 사람이 위로 올린 것이 아니다(#374).
    const adjusted = listScrollTop.current;
    listScrollTop.current = null;
    textHold.check();
    if (adjusted !== null && Math.abs(element.scrollTop - adjusted) < 1 && textHold.isFrozen()) { if (nearBottom) scrollState.userScrolled = false; return; }
    if (programmaticScrollRef.current <= 0) {
      // 하단까지 내려온 사용자는 다시 최신 응답 추적 상태로 전환한다. 예전에는 실제 스크롤 이벤트가
      // 한 번이라도 발생하면 영구히 true가 되어, 답변을 기다리며 맨 아래에 있어도 새 응답을 따라가지 않았다.
      scrollState.userScrolled = !nearBottom;
      const top = listRef.current?.getVirtualItemForOffset(element.scrollTop);
      scrollState.anchor = top && { key: top.key, offset: element.scrollTop - top.start };
      // 이 채팅이 계속 갱신 중이면 "맨 아래 정렬" 루프가 반복 트리거되는데, 그 루프가 실행되는 도중
      // 사용자가 실제로 스크롤을 시작하면 매 프레임 scrollToOffset이 사용자 스크롤을 계속 밀어내
      // "위로 스크롤해도 한참 안 먹히는" 것처럼 보였다. 사용자 스크롤이 감지되면 진행 중인 정렬을 즉시 취소한다.
      settleTokenRef.current += 1;
      // 맨 위 근처까지 스크롤하면 이전 구간을 커서 기반으로 더 불러온다. 가상 아이템 인덱스(예: "맨 위
      // 노출 인덱스가 2 이하")로 판단하면 메시지 높이가 제각각이라 짧은 메시지가 많을 땐 살짝만
      // 스크롤해도 인덱스가 금방 낮아져 실제로는 맨 위 근처가 아닌데도 너무 일찍 로드가 걸렸다. 실제
      // 스크롤 위치(맨 위에서 남은 픽셀)로 판단해야 체감과 맞는다.
      if (element.scrollTop <= loadThreshold(element)) triggerLoadMore();
      if (hasNewerMessages && remaining <= loadThreshold(element)) triggerLoadNewer();
    }
  }
  // 재마운트(다른 탭 갔다 옴) 직후에는 DOM이 새로 생겨 scrollTop이 0부터 시작한다. 아래 정렬 effect가
  // "채팅도 안 바뀌고 앞에 추가된 것도 없다"고 판단해 아무 스크롤도 하지 않을 조건(사용자가 과거를 보고
  // 있던 경우)에 원래 위치가 유지되도록, paint 전에 저장해둔 위치로 먼저 복원한다.
  // 터미널 모드에서는 대화 목록이 없으므로 채팅 모드로 바뀔 때도 다시 맞춘다. 한 번만 하면 터미널 모드로 돌아온 뒤
  // 채팅 모드로 바꿨을 때 맨 위에서 시작했다(#136).
  useLayoutEffect(() => {
    const element = scrollParent.current;
    if (!element) return;
    if (!scrollState.userScrolled) return settleToBottom();
    element.scrollTop = scrollState.scrollTop;
    // 다시 그린 메시지의 높이가 조금씩 달라지므로, 보던 메시지를 기준으로 위치를 맞춘다.
    const { anchor } = scrollState;
    if (anchor) settleTo(() => {
      const row = listRef.current?.measurementsCache.find((item) => item.key === anchor.key);
      return row ? row.start + anchor.offset : null;
    });
  }, [terminalMode]);
  // messages는 채팅 전환 직후(이전 채팅 데이터) → API 응답 도착(새 채팅 데이터) 순으로 매우 짧은 간격을 두고
  // 두 번 이상 바뀔 수 있어 이 effect도 연달아 여러 번 실행된다. 각 실행이 독립된 rAF 보정 루프를 새로 시작하면
  // 오래된 루프와 최신 루프가 서로 다른 total을 기준으로 스크롤을 다투게 되어 결과가 실행마다 달라진다.
  // 매 실행마다 토큰을 새로 발급해 이전 루프는 다음 프레임에 스스로 멈추게 한다.
  const settleTokenRef = useRef(0);
  // settleTo는 여러 프레임에 걸쳐 반복 스크롤한다. 매 프레임마다 개별로
  // 표시하면, "1 증가 → 액션 → 다음 프레임에 1 감소"와 "다음 settle 프레임의 1 증가"가 경합하면서
  // 카운터가 잠깐 0으로 떨어지는 찰나가 생긴다. 그 순간 실제 브라우저 scroll 이벤트가 끼어들면
  // "사용자가 스크롤함"으로 오인해 자동 이전 메시지 로드가 재발동했다. 루프 전체를 하나의 프로그래밍적
  // 스크롤 구간으로 묶어 이 경합 자체를 없앤다.
  function settleTo(target: () => number | null): void {
    const token = (settleTokenRef.current += 1);
    programmaticScrollRef.current += 1;
    let attempts = 0;
    let lastOffset = -1;
    let stableStreak = 0;
    const finish = (): void => {
      // 마지막 스크롤에 대한 브라우저 scroll 이벤트가 확실히 지나간 뒤에 표시를 해제한다.
      requestAnimationFrame(() => requestAnimationFrame(() => { programmaticScrollRef.current = Math.max(0, programmaticScrollRef.current - 1); }));
    };
    const settle = (): void => {
      if (settleTokenRef.current !== token) { finish(); return; }
      const offset = target();
      if (offset === null) { finish(); return; }
      listRef.current?.scrollToOffset(offset);
      attempts += 1;
      // 실측 반영이 리렌더를 거쳐 한 프레임 늦게 나타날 수 있어, 한 번 변화 없음만으로는 끝난 것으로
      // 보지 않고 연속 여러 프레임 안정된 뒤에만 멈춘다.
      stableStreak = offset === lastOffset ? stableStreak + 1 : 0;
      lastOffset = offset;
      if (attempts < 60 && stableStreak < 5) { requestAnimationFrame(settle); return; }
      finish();
    };
    requestAnimationFrame(settle);
  }
  // 맨 아래로 맞춘다. 전체 높이를 넘기면 브라우저가 실제 최대치(scrollHeight - clientHeight)로 줄여, 그 시점에
  // 알려진 끝까지 정확히 이동한다.
  function settleToBottom(): void {
    // 미룰 때는 자동 스크롤을 시작하지 않아야 Home 등으로 움직인 자리가 남는다.
    if (textHold.isFrozen()) { missedBottomRef.current = true; return; }
    settleTo(() => {
      // 글을 고르는 중이면 미뤄 두고, 놓은 뒤에 이어서 한다(#374).
      missedBottomRef.current = textHold.isFrozen(); if (missedBottomRef.current) return null;
      return listRef.current?.getTotalSize() ?? null;
    });
  }
  // 고르는 동안 미룬 것이 있을 때만 내려간다. 도구 줄을 펼치느라 누른 것 때문에 읽던 자리가 밀리지 않는다.
  const missedBottomRef = useRef(false);
  useEffect(() => {
    if (textHold.frozen || !missedBottomRef.current) return;
    missedBottomRef.current = false; if (!scrollState.userScrolled && scrollParent.current) settleToBottom();
  }, [textHold.frozen]);
  // 모바일(삼성 인터넷 등)에서 스크롤 중 브라우저 주소창이 접히거나 나타나면, 채팅 화면이 쓰는
  // 100dvh(동적 뷰포트 높이) 컨테이너 자체의 실제 픽셀 높이가 바뀐다. 이미 "맨 아래"로 스크롤해둔
  // 상태였다면 스크롤 위치(scrollTop)는 그대로인데 컨테이너만 커져서, 그 차이만큼 아래쪽에 빈 여백이
  // 생긴 것처럼 보였다. 컨테이너 크기가 바뀔 때 직전에 맨 아래 근처였다면 다시 맨 아래로 맞춰준다.
  useEffect(() => {
    const element = scrollParent.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      textHold.check();
      if (wasNearBottomRef.current) settleToBottom();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [terminalMode]);
  // 채팅을 바꿨거나 맨 아래를 보고 있었으면 맨 아래를 따라간다. 과거를 읽는 중이면 아무것도 하지 않는다.
  // 앞에 붙은 이전 메시지만큼 위치를 맞추는 일은 목록 라이브러리(anchorTo)가 한다(#132).
  useEffect(() => {
    textHold.check();
    if (!visibleMessages.length) { prevChatId.current = selectedChat?.id ?? null; return; }
    if (messageFocus && messageFocus.chatId === selectedChat?.id && scrollState.focusNonce !== messageFocus.nonce) {
      scrollState.focusNonce = messageFocus.nonce;
      if (scrollToMessage(messageFocus.messageId)) { prevChatId.current = selectedChat.id; return; }
      setSessionActionStatus(t("찾은 글이 지금 대화 기록에 없습니다. 최신 대화를 보여줍니다."));
    }
    const chatChanged = prevChatId.current !== (selectedChat?.id ?? null);
    if (chatChanged) scrollState.userScrolled = false;
    if (chatChanged || wasNearBottomRef.current || !scrollState.userScrolled) {
      settleToBottom();
    }
    prevChatId.current = selectedChat?.id ?? null;
  }, [visibleMessages, selectedChat?.id, messageFocus]);
  // 검색에서 고른 글을 화면 위쪽에 맞추고 잠깐 표시한다. 도구만 있는 글처럼 숨은 글이면 그 뒤에 보이는 글로 간다(#162).
  function scrollToMessage(messageId: string): boolean {
    const from = messages.findIndex((item: Json) => item.id === messageId);
    if (from < 0) return false;
    const visibleIds = new Set(visibleMessages.map((item: Json) => item.id));
    const key = messages.slice(from).find((item: Json) => visibleIds.has(item.id))?.id;
    if (!key) return false;
    scrollState.userScrolled = true;
    wasNearBottomRef.current = false;
    setFocusedMessageId(key);
    settleTo(() => {
      const row = listRef.current?.measurementsCache.find((item) => item.key === key);
      return row ? Math.max(0, row.start - 24) : null;
    });
    return true;
  }
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  // 앱에 돌아왔을 때 새로 온 첫 답변. 도구만 있어 숨은 글이면 그 뒤에 보이는 답변으로 잡는다(#260).
  const firstNewId: string | null = useMemo(() => {
    if (!catchUp?.firstNewId || catchUp.chatId !== selectedChat?.id) return null;
    const from = messages.findIndex((item: Json) => item.id === catchUp.firstNewId); if (from < 0) return null;
    const later = new Set(messages.slice(from).map((item: Json) => item.id));
    return visibleMessages.find((item: Json) => later.has(item.id) && item.role !== "user")?.id ?? null;
  }, [catchUp, messages, visibleMessages, selectedChat?.id]);
  const [newNoticeFor, setNewNoticeFor] = useState<string | null>(null);
  useEffect(() => {
    setNewNoticeFor(firstNewId);
    if (!firstNewId) return;
    const timer = setTimeout(() => setNewNoticeFor(null), NEW_REPLY_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [firstNewId]);
  useEffect(() => {
    if (!focusedMessageId) return;
    const timer = setTimeout(() => setFocusedMessageId(null), 4_000);
    return () => clearTimeout(timer);
  }, [focusedMessageId, messageFocus]);
  // 과거 구간의 끝에 가까워지면 이어지는 구간을 한 번에 하나씩 받는다.
  const loadingNewerRef = useRef(false);
  function triggerLoadNewer(): void {
    if (!hasNewerMessages || loadingNewerRef.current) return;
    loadingNewerRef.current = true;
    void Promise.resolve(loadNewerMessages()).then(() => { loadingNewerRef.current = false; }, () => { setTimeout(() => { loadingNewerRef.current = false; }, 3_000); });
  }
  // 돌아온 뒤 화면이 최신인지 위쪽에 겹쳐 알린다. 새 답변의 첫 줄이 이미 보이면 버튼은 띄우지 않는다(#260).
  function catchUpNotice(rowVirtualizer: MessageVirtualizer): React.ReactElement | null {
    if (!catchUp || catchUp.chatId !== selectedChat?.id) return null;
    if (catchUp.state === "loading") return <div className="load-more-indicator catch-up-loading" role="status">{t("최신 내용 확인 중…")}</div>;
    if (catchUp.state === "failed") return <button type="button" className="load-more-indicator catch-up-button" onClick={onRetryCatchUp}>{t("연결이 안 되어 이전 내용입니다 · 다시 확인")}</button>;
    const row = newNoticeFor ? rowVirtualizer.measurementsCache.find((item) => item.key === newNoticeFor) : null;
    const top = rowVirtualizer.scrollOffset ?? 0;
    if (!row || (row.start >= top - 4 && row.start < top + (rowVirtualizer.scrollRect?.height ?? 0) - 40)) return null;
    const count = visibleMessages.slice(row.index).filter((item: Json) => item.role !== "user" && item.kind !== "tool_steps").length;
    return <button type="button" className="load-more-indicator catch-up-button new" onClick={() => {
      const id = String(row.key); setNewNoticeFor(null); scrollState.userScrolled = true; wasNearBottomRef.current = false;
      settleTo(() => { const found = rowVirtualizer.measurementsCache.find((item) => item.key === id); return found ? Math.max(0, found.start - 12) : null; });
    }}>{row.start < top ? "↑" : "↓"} {count > 0 ? t("새 답변 {count}개", { count }) : t("새 답변")}</button>;
  }
  // 보이는 글이 하나도 없으면 그 이유를 알린다. 아무 말 없이 빈 화면을 남기지 않는다(#343).
  function emptyNotice(): React.ReactElement | null {
    if (!selectedChat) {
      if (chatPick === "failed") return <div className="chat-empty" role="alert"><p>{t("채팅을 불러오지 못했습니다.")}</p><button type="button" onClick={onRetryPick}>{t("다시 불러오기")}</button></div>;
      if (chatPick === "loading") return <p className="chat-empty chat-empty-loading" role="status">{t("채팅을 여는 중…")}</p>;
      return <div className="chat-empty"><p>{project ? t("이 프로젝트에 아직 채팅이 없습니다.") : t("아직 프로젝트가 없습니다. 프로젝트를 추가하면 채팅을 시작할 수 있습니다.")}</p>
        <button type="button" className="chat-empty-pick" onClick={() => setMenuOpen(true)}>{t("다른 채팅 고르기")}</button>{!project && !viewOnly && <button type="button" onClick={addProject}>{t("프로젝트 추가")}</button>}</div>;
    }
    if (visibleMessages.length) return null;
    if (chatLoad === "failed") return <div className="chat-empty" role="alert"><p>{t("대화를 불러오지 못했습니다.")}</p><button type="button" onClick={onReloadChat}>{t("다시 불러오기")}</button></div>;
    if (chatLoad === "loading" || loadingMore || hasMoreMessages) return <p className="chat-empty chat-empty-loading" role="status">{t("대화를 불러오는 중…")}</p>;
    return <p className="chat-empty">{messages.length ? t("도구 실행 기록만 있습니다. 상세 표시를 켜면 보입니다.") : t("아직 대화가 없습니다.")}</p>;
  }
  // 최신 대화로 돌아가 다시 새 답변을 따라간다.
  function goToLatest(): void {
    void Promise.resolve(returnToLatestMessages()).then(() => { textHold.release(); scrollState.userScrolled = false; wasNearBottomRef.current = true; settleToBottom(); })
      .catch((error: any) => setSessionActionStatus(error?.message || t("최신 대화를 불러오지 못했습니다.")));
  }
  // 불러오는 중에 또 부르지 않게 막는다. 실패했거나 더 나온 것이 없으면 잠시 쉬었다가 다시 시도하게 한다.
  const loadBlockedRef = useRef(false);
  // 이전 메시지 한 구간을 불러와 앞에 붙인다.
  function triggerLoadMore(): void {
    if (!hasMoreMessages || loadingMore || loadBlockedRef.current) return;
    setLoadingMore(true);
    loadBlockedRef.current = true;
    void loadMoreMessages().catch(() => 0).then((added: number) => {
      setLoadingMore(false);
      if (!added) setTimeout(() => { loadBlockedRef.current = false; }, 3_000);
      else requestAnimationFrame(() => { loadBlockedRef.current = false; setLoadedPages((current) => current + 1); });
    });
  }
  // 화면이 아직 안 찼거나, 불러온 구간이 대부분 숨은 도구 기록이라 여전히 맨 위 근처면 이어서 불러온다.
  // 두 경우 모두 스크롤 이벤트가 더 생기지 않아 사용자가 직접 불러올 방법이 없다.
  useEffect(() => {
    const element = scrollParent.current;
    if (!element) return;
    // 이어 받은 구간이 모두 숨은 도구 기록이면 화면이 그대로라 스크롤 이벤트가 없으므로 여기서 더 받는다.
    if (hasNewerMessages && element.scrollHeight - element.scrollTop - element.clientHeight <= loadThreshold(element)) triggerLoadNewer();
    const filled = element.scrollHeight > element.clientHeight;
    if (filled && !(scrollState.userScrolled && element.scrollTop <= loadThreshold(element))) return;
    triggerLoadMore();
  }, [visibleMessages, hasMoreMessages, hasNewerMessages, loadedPages, loadMoreMessages]);
  // 채팅에 파일을 업로드해 프로젝트 폴더에 저장하고, 실제 터미널이 읽을 수 있는 상대 경로를 초안에 붙인다.
  // 여러 개면 차례로 올리고, 하나가 실패해도 나머지는 계속 올린다.
  async function uploadAttachments(files: File[]): Promise<void> {
    if (!selectedChat || !files.length) return;
    // 서버 제한을 넘는 파일은 애초에 전송을 시도하지 않는다 — 큰 파일을 다 올리다가 서버 거부로
    // 응답 없이 멈춰 보이는 것을 막고, 실패 이유를 바로 알려준다.
    if (files.length > CHAT_ATTACHMENT_MAX_FILES) {
      setAttachmentStatus(t("한 번에 최대 {count}개까지 첨부할 수 있습니다.", { count: CHAT_ATTACHMENT_MAX_FILES }));
      return;
    }
    const maxFileMb = CHAT_ATTACHMENT_MAX_FILE_BYTES / (1024 * 1024);
    const oversizedFile = files.find((file) => file.size > CHAT_ATTACHMENT_MAX_FILE_BYTES);
    if (oversizedFile) {
      setAttachmentStatus(t("\"{name}\"이(가) {size}MB 제한을 초과했습니다.", { name: oversizedFile.name || t("파일||하나"), size: maxFileMb }));
      return;
    }
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > CHAT_ATTACHMENT_MAX_TOTAL_BYTES) {
      setAttachmentStatus(t("전체 파일 크기가 {size}MB 제한을 초과했습니다.", { size: CHAT_ATTACHMENT_MAX_TOTAL_BYTES / (1024 * 1024) }));
      return;
    }
    const chatId = Number(selectedChat.id);
    const items = files.map((file) => ({ file, id: createClientUuid(), name: file.name || t("붙여넣기.png") }));
    setAttachmentStatus("");
    setPendingUploads((current) => [...current, ...items.map(({ id, name }) => ({ id, name, chatId, progress: 0 }))]);
    const failures: string[] = [];
    for (const { file, id, name } of items) {
      try {
        const form = new FormData();
        form.append("file", file, name);
        const data = await uploadFile(`/chats/${chatId}/attachments`, form, (progress) => {
          setPendingUploads((current) => current.map((item) => item.id === id ? { ...item, progress } : item));
        }, activeNodeId ?? null);
        const uploaded = data.uploads?.[0]?.path;
        if (uploaded) setDraft((current) => { const parts = splitDraft(current); return joinDraft({ ...parts, attachments: [...parts.attachments, uploaded] }); });
      } catch (error: any) {
        failures.push(`${name}: ${error?.message || t("첨부 업로드에 실패했습니다.")}`);
      } finally {
        setPendingUploads((current) => current.filter((item) => item.id !== id));
      }
    }
    if (failures.length) setAttachmentStatus(failures.join(" · "));
  }
  // 카드를 지우면 초안에서 그 파일을 뺀다.
  function removeAttachment(path: string): void {
    setDraft((current) => { const parts = splitDraft(current); return joinDraft({ ...parts, attachments: parts.attachments.filter((item) => item !== path) }); });
  }
  // 파일 붙여넣기는 업로드하고, 긴 일반 텍스트도 UTF-8 첨부로 전환한다.
  function handlePaste(event: React.ClipboardEvent<HTMLTextAreaElement>): void {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length) {
      event.preventDefault();
      void uploadAttachments(files);
      return;
    }
    const pastedText = event.clipboardData?.getData("text/plain") ?? "";
    const command = pastedText.trimStart();
    // Codex 자체 장문 paste placeholder보다 먼저 파일화하되 슬래시·셸 명령은 원래 의미를 유지한다.
    if (promptCharacterCount(pastedText) <= LONG_PROMPT_CHARACTER_THRESHOLD || command.startsWith("/") || command.startsWith("!")) return;
    event.preventDefault();
    const file = new File([pastedText], `pasted-text-${Date.now()}.txt`, { type: "text/plain;charset=utf-8" });
    void uploadAttachments([file]);
  }
  function handleDrop(event: React.DragEvent<HTMLElement>): void {
    event.preventDefault();
    void uploadAttachments(Array.from(event.dataTransfer?.files ?? []));
  }
  // Alt+Enter 또는 Ctrl+Enter로 줄바꿈 없이 바로 전송한다(Enter는 줄바꿈으로 남겨둔다).
  function handleComposerKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>): void {
    // 전송 예약은 바로 이어지는 조합 확정에만 유효하다. 그 전에 다른 키가 오면 확정이 오지 않은 것으로 보고
    // 버려서, 나중의 무관한 조합 확정이 전송을 일으키지 않게 한다.
    submitAfterComposition.current = false;
    // CLI처럼 Tab을 누르면 제안을 입력창에 넣어 고쳐 쓸 수 있다.
    if (event.key === "Tab" && !event.shiftKey && !event.altKey && !event.ctrlKey && !text && promptSuggestion) {
      event.preventDefault();
      setText(promptSuggestion);
      return;
    }
    if (mention) {
      if (event.key === "Escape") {
        event.preventDefault();
        setMention(null);
        return;
      }
      if (mentionResults.length) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setMentionIndex((index) => Math.min(index + 1, mentionResults.length - 1));
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setMentionIndex((index) => Math.max(index - 1, 0));
          return;
        }
        // Tab은 셸 자동완성처럼 폴더면 그 안으로 들어가고(파일이면 선택과 동일), Enter는 폴더든
        // 파일이든 항상 그 항목 자체를 링크로 선택한다 — 폴더 자체를 링크로 넣고 싶을 때 쓴다.
        if (event.key === "Tab" && !event.altKey && !event.ctrlKey) {
          event.preventDefault();
          const item = mentionResults[mentionIndex] ?? mentionResults[0];
          if (mention.type === "file" && item?.directory) drillIntoFolder(item.path);
          else selectMention(item);
          return;
        }
        if (event.key === "Enter" && !event.altKey && !event.ctrlKey) {
          event.preventDefault();
          selectMention(mentionResults[mentionIndex] ?? mentionResults[0]);
          return;
        }
      }
    }
    if (commandMenuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setCommandIndex((index) => Math.min(index + 1, Math.max(0, filteredCommands.length - 1)));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setCommandIndex((index) => Math.max(index - 1, 0));
        return;
      }
      if (event.key === "Enter" && !event.altKey && !event.ctrlKey) {
        event.preventDefault();
        const selected = filteredCommands[commandIndex] || filteredCommands[0];
        if (selected) insertSlashCommand(selected);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedCommandText(text);
        return;
      }
    }
    if (event.key === "Enter" && (event.altKey || event.ctrlKey)) {
      event.preventDefault();
      // 크롬 한글 IME는 이 keydown을 조합 확정보다 먼저 보낸다. 여기서 바로 보내면 입력창을 비운 뒤 IME가
      // 마지막 글자를 다시 넣어 그 글자가 따로 전송되므로, 확정(compositionend) 뒤로 전송을 미룬다.
      if (event.nativeEvent.isComposing) {
        submitAfterComposition.current = true;
        return;
      }
      event.currentTarget.form?.requestSubmit();
    }
  }
  // 조합 중 Ctrl/Alt+Enter로 예약한 전송을 IME가 마지막 글자를 확정한 뒤 실행한다.
  function handleComposerCompositionEnd(event: React.CompositionEvent<HTMLTextAreaElement>): void {
    if (!submitAfterComposition.current) return;
    const form = event.currentTarget.form;
    // 확정 처리가 모두 끝난 다음 틱에 보낸다. 그 사이 크롬이 같은 키의 keydown을 한 번 더 보내 이미
    // 전송했다면 keydown에서 예약이 풀렸으므로 다시 보내지 않는다.
    setTimeout(() => {
      if (!submitAfterComposition.current) return;
      submitAfterComposition.current = false;
      form?.requestSubmit();
    }, 0);
  }
  function insertSlashCommand(command: Json): void {
    const template = command.template || command.command || command.name;
    setText(template);
    setCommandIndex(0);
    setDismissedCommandText("");
    requestAnimationFrame(() => textarea.current?.focus());
  }
  // 캐럿(또는 클릭·화살표로 옮긴 위치) 기준으로 멘션 트리거 상태를 다시 계산한다. onChange 외에도
  // 클릭·화살표 이동으로 커서만 옮겨도 멘션 메뉴가 그 위치를 따라가거나 닫히도록 여러 이벤트에서 호출한다.
  function syncMentionFromElement(element: HTMLTextAreaElement | null): void {
    if (!element) return;
    setMention(detectMention(element.value, element.selectionStart ?? element.value.length));
  }
  // 멘션 트리거 토큰(예: "@src/fo")을 선택한 결과로 교체하고, 뒤에 공백을 하나 붙여 캐럿을 그 다음으로 옮긴다.
  function insertMentionText(label: string, href: string): void {
    if (!mention) return;
    const caret = textarea.current?.selectionStart ?? text.length;
    const before = text.slice(0, mention.start);
    const after = text.slice(caret);
    const inserted = `[${label}](${href}) `;
    setText(`${before}${inserted}${after}`);
    setMention(null);
    const nextCaret = before.length + inserted.length;
    requestAnimationFrame(() => {
      const element = textarea.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(nextCaret, nextCaret);
    });
  }
  // 셸 자동완성처럼 멘션 토큰을 "@폴더경로/"로 치환해 그 폴더 하위만 계속 검색하게 한다(메뉴는 유지).
  // 검색이 전체 경로 부분일치라 "폴더경로/"를 검색어로 쓰면 그 폴더 아래 파일·하위폴더가 자연히 다 걸린다.
  function drillIntoFolder(folderPath: string): void {
    if (!mention) return;
    const caret = textarea.current?.selectionStart ?? text.length;
    const before = text.slice(0, mention.start);
    const after = text.slice(caret);
    const query = `${folderPath}/`;
    const inserted = `@${query}`;
    setText(`${before}${inserted}${after}`);
    setMention({ type: "file", start: mention.start, query });
    setMentionIndex(0);
    const nextCaret = before.length + inserted.length;
    requestAnimationFrame(() => {
      const element = textarea.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(nextCaret, nextCaret);
    });
  }
  // 파일 멘션은 { path, directory } 검색 결과를, 채팅 멘션은 /chats 목록의 채팅 객체를 받는다.
  // 폴더를 선택해도 파일과 동일하게 링크를 넣는다 — 눌렀을 때 파일 탭에서 그 폴더를 그대로 연다.
  function selectMention(item: Json | undefined): void {
    if (!mention || item === undefined) { setMention(null); return; }
    if (mention.type === "file") {
      insertMentionText(item.path, item.path.split("/").filter(Boolean).map(encodeURIComponent).join("/"));
    } else if (mention.type === "chat") {
      insertMentionText(`#${item.id} ${item.title || t("제목 없음")}`, `chat:${item.id}`);
    }
  }
  const commandQuery = text.startsWith("/") && !/\s/.test(text) ? text.slice(1).toLowerCase() : "";
  const commandMenuOpen = !!selectedChat && text.startsWith("/") && !/\s/.test(text) && text !== dismissedCommandText;
  const filteredCommands = useMemo(() => {
    if (!commandMenuOpen) return [];
    const providerCommands = commandItems.filter((item: Json) => item.provider === selectedChat?.provider);
    const needle = commandQuery.trim();
    return providerCommands
      .filter((item: Json) => !needle || String(item.name || item.command || "").toLowerCase().includes(needle) || String(item.description || "").toLowerCase().includes(needle))
      .sort((a: Json, b: Json) => String(a.name || a.command).localeCompare(String(b.name || b.command)))
      .slice(0, 80);
  }, [commandItems, commandMenuOpen, commandQuery, selectedChat?.provider]);
  useEffect(() => { setCommandIndex(0); }, [commandQuery, selectedChat?.provider]);
  // 멘션 메뉴와 같은 이유로, 화살표 하이라이트가 스크롤 밖으로 벗어나지 않도록 그 행을 당겨온다.
  const activeCommandRowRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { activeCommandRowRef.current?.scrollIntoView({ block: "nearest" }); }, [commandIndex, commandQuery]);
  // 드롭다운에 표시하는 "(현재)"는 이 채팅의 실제 현재 모델·강도를 기준으로 계산해야 한다 —
  // modelOptions[].current는 채팅과 무관한 공용 상태 조회 PTY의 스냅샷 값이라, 모델을 바꿔도 이
  // 채팅 기준으로는 갱신되지 않고 계속 예전 값을 "(현재)"로 보여줬다(드롭다운이 실제로 어떤 값을
  // 선택해둘지는 이미 preferredModelOption/Effort로 채팅 기준으로 맞춰져 있었는데, 라벨 텍스트만
  // 그걸 안 쓰고 있었음).
  const currentModelOption = modelOptions ? preferredModelOption(modelOptions, selectedChat) : null;
  const currentEffortOption = modelOptions ? preferredEffortOption(modelOptions, selectedChat) : null;
  const allChatsSelected = !!(chats as Json[]).length && selectedChatIds.length === (chats as Json[]).length;
  // 프로젝트와 상관없이 실행 중인 채팅을 급한 순서로 묶어 보여준다(#100, #130). 다른 프로젝트 채팅은 onOpenChat이
  // 프로젝트 전환까지 하고, 상태는 현재 프로젝트로 걸러진 pendingApprovals가 아니라 전역 승인 목록으로 계산한다.
  function renderActiveChatsGroup(mobile = false): React.ReactElement | null {
    const items = (activeChats || []) as Json[];
    const elsewhere = (otherComputerChats || []) as OtherComputerChat[];
    if ((!items.length && !elsewhere.length) || selectingChats) return null;
    const hereName = ((computerProjectGroups || []) as Json[]).length > 1 ? activeNodeId ? activeComputerName || t("원격 컴퓨터") : MAIN_COMPUTER : "";
    const sections: Array<{ key: string; label: string; chats: Array<{ chat: Json; activity: { label: string; className: string }; other?: OtherComputerChat }> }> = [
      { key: "active-attention", label: t("답변 필요"), chats: [] }, { key: "active-working", label: t("작업 중"), chats: [] }, { key: "active-idle", label: t("열려 있음"), chats: [] },
    ];
    const sectionOf = ({ className }: { className: string }): number => ["needs-approval", "rate-limited", "error"].includes(className) ? 0 : ["working", "background"].includes(className) ? 1 : 2;
    for (const chat of items) {
      const activity = chatActivity(withSubagents(chat), approvals || []);
      sections[sectionOf(activity)].chats.push({ chat, activity });
    }
    // 다른 컴퓨터의 채팅도 같은 묶음에 컴퓨터 이름과 함께 보여준다(#193).
    for (const other of elsewhere) sections[sectionOf(other.activity)].chats.push({ chat: other.chat, activity: other.activity, other });
    // 어느 컴퓨터를 보고 있든 순서가 같도록 대화한 시각으로만 늘어놓는다(#297, #329).
    for (const section of sections) section.chats.sort((left, right) => (section.key === "active-working" ? byLastRequest : byRecentChat)(left.chat, right.chat));
    return <div className="active-chats-group">{sections.filter((section) => section.chats.length).map((section) => {
      const collapsed = !!collapsedGroups[section.key];
      return <div className="active-chats-section" key={section.key}>
        <button type="button" className="active-chats-head" aria-expanded={!collapsed} onClick={() => setCollapsedGroups((current) => ({ ...current, [section.key]: !current[section.key] }))}>
          <span className="chat-group-caret">{collapsed ? "▸" : "▾"}</span><b>{section.label}</b><span className="active-chats-count">{section.chats.length}</span>
        </button>
        {!collapsed && section.chats.map(({ chat, activity, other }) => {
          const providerFull = providerMeta(chat.provider).label;
          const projectName = [other ? other.computer : hereName, chat.project_name || t("프로젝트")].filter(Boolean).join(" · ");
          return <button type="button" className={`active-chat-row${!other && selectedChat?.id === chat.id ? " active" : ""}`} key={other ? `${other.nodeId ?? ""}:${chat.id}` : chat.id}
            aria-label={`${chat.title} · ${projectName} · ${providerFull} · ${activity.label}`} title={`#${chat.id} ${chat.title} · ${activity.label}`}
            onClick={() => { void (other ? onOpenComputerChat(other.nodeId, Number(chat.id)) : onOpenChat(Number(chat.id))); if (mobile) setMenuOpen(false); }}>
            <span className={`active-chat-dot ${activity.className}`} aria-hidden="true" />
            <span className="active-chat-title">{chat.title}</span>
            <span className="active-chat-meta"><span className={`provider ${chat.provider}`}>{compactProviderLabel(chat.provider, providerFull)}</span><span className="active-chat-project">{` · ${projectName}`}</span>{" · "}<span className={`activity-text ${activity.className}`}>{activity.label}</span></span>
          </button>;
        })}
      </div>;
    })}</div>;
  }
  // 공급자·계정을 고르는 "새 채팅" 메뉴. PC 목록과 휴대폰 서랍이 함께 쓴다.
  function newChatMenu(onCreated?: () => void): React.ReactElement | null {
    if (!createTargets.length) return null;
    return <ActionMenu className="new-chat-menu" align="left" label={t("새 채팅")} trigger={<><span>{t("새 채팅")}</span><Plus size={18} aria-hidden="true" /></>}>
      {createTargets.map((target) => <button type="button" key={target.key} title={t("새 {provider} 채팅", { provider: target.label })} onClick={() => { void createChat(target.provider, target.accountId); onCreated?.(); }}>{target.label}</button>)}
    </ActionMenu>;
  }
  function renderChatItem(chat: Json, mobile = false): React.ReactElement | null {
    // 번호가 같아도 다른 컴퓨터의 채팅이므로, 여기서는 열기만 하고 다중 선택에는 넣지 않는다(#297).
    const place = chat.elsewhere as { nodeId: string | null; computer: string } | undefined;
    if (place) {
      if (selectingChats) return null;
      const state = (otherComputerChats as OtherComputerChat[]).find((item) => item.nodeId === place.nodeId && item.chat.id === chat.id)?.activity ?? chatActivity(chat, []);
      const label = providerMeta(chat.provider).label;
      return <button type="button" className="chat-item" key={`${place.nodeId ?? ""}:${chat.id}`} onClick={() => { void onOpenComputerChat(place.nodeId, Number(chat.id)); if (mobile) setMenuOpen(false); }}>
        <span className={`active-chat-dot ${state.className}`} aria-hidden="true" />
        <strong>{chat.title}</strong>
        <span className="chat-item-id"><span className="chat-id">#{chat.id}</span></span>
        <small><span className={`provider ${chat.provider}`} title={label}>{compactProviderLabel(chat.provider, label)}</span><span className={`activity-chip ${state.className}`}>{state.label}</span><span className="chat-branch">{[place.computer, chat.git_branch].filter(Boolean).join(" · ")}</span></small>
      </button>;
    }
    const activity = activityOf(chat);
    const workingSubagents = Number(withSubagents(chat).working_subagents) || 0;
    const selectedForBulk = selectedChatIds.includes(Number(chat.id));
    const providerFull = providerMeta(chat.provider).label;
    const content = <>
      <span className={`active-chat-dot ${activity.className}`} aria-hidden="true" />
      <strong>{chat.title}</strong>
      <span className="chat-item-id"><span className="chat-id">#{chat.id}</span>{workingSubagents > 0 && <span className="chat-subagent-badge" title={t("진행 중 서브에이전트")} aria-label={t("진행 중 서브에이전트 {count}개", { count: workingSubagents })}>{workingSubagents}</span>}</span>
      <small><span className={`provider ${chat.provider}`} title={providerFull}>{compactProviderLabel(chat.provider, providerFull)}</span><span className={`activity-chip ${activity.className}`}>{activity.label}</span>{!project?.projectless && <span className="chat-branch">{projectElsewhere.length ? [activeNodeId ? activeComputerName : MAIN_COMPUTER, chat.git_branch].filter(Boolean).join(" · ") : chat.git_branch || t("프로젝트 공유")}</span>}</small>
      {chat.delete_error && <small className="chat-delete-error">{t("삭제하지 못함: {error}", { error: chat.delete_error })}</small>}
    </>;
    if (selectingChats) return <div className={`chat-select-row${selectedForBulk ? " selected" : ""}`} key={chat.id}>
      <input className="chat-select-checkbox" type="checkbox" aria-label={t("채팅 #{id} 선택", { id: chat.id })} checked={selectedForBulk} disabled={bulkDeleting} onChange={() => toggleChatSelection(Number(chat.id))} />
      <button type="button" className={`chat-item${selectedForBulk ? " bulk-selected" : ""}`} aria-pressed={selectedForBulk} disabled={bulkDeleting} onClick={() => toggleChatSelection(Number(chat.id))}>{content}</button>
    </div>;
    return <button type="button" className={`chat-item ${selectedChat?.id === chat.id ? "active" : ""}`} key={chat.id} onClick={() => { setSelectedChat(chat); if (mobile) setMenuOpen(false); }}>{content}</button>;
  }
  // 대화/터미널 전환을 계정 기본값으로 저장하되 실패하면 현재 화면을 원래 모드로 되돌린다.
  async function selectViewMode(mode: "chat" | "terminal"): Promise<void> {
    if (mode === "terminal" && user?.role !== "admin") return;
    if (mode === chatViewMode || viewModeSaving) return;
    setViewModeSaving(true);
    try {
      await changeChatViewMode(mode);
    } catch (error: any) {
      window.alert(error?.message || t("채팅 화면 모드를 저장하지 못했습니다."));
    } finally {
      setViewModeSaving(false);
    }
  }
  // 서버가 상태 판정에 실제 사용한 터미널 화면과 DB·승인 판정을 한 JSON으로 저장하고, 같은 파일을
  // 브라우저에도 내려받는다. 생성 응답에는 화면 원문을 넣지 않아 공용 API 디버그 로그에 노출되지 않는다.
  async function saveTerminalSnapshot(): Promise<void> {
    if (!selectedChat || terminalSnapshotSaving) return;
    setTerminalSnapshotSaving(true);
    try {
      const result = await api(`/chats/${selectedChat.id}/terminal-snapshots`, { method: "POST" });
      const snapshot = result.snapshot as Json;
      const link = document.createElement("a");
      link.href = resolveApiUrl(String(snapshot.downloadUrl));
      link.download = String(snapshot.filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTerminalSnapshotFilename(String(snapshot.filename));
      setSessionActionStatus(t("터미널 스냅샷을 저장했습니다."));
    } catch (error: any) {
      window.alert(error?.message || t("터미널 스냅샷을 저장하지 못했습니다."));
    } finally {
      setTerminalSnapshotSaving(false);
    }
  }
  // 상세 정보 칸을 연다.
  function openDetail(): void {
    if (!detailVisible) toggleDetail();
  }
  // 입력창의 모델 이름을 누르면 상세 정보 칸의 상태 탭을 열고 모델 선택으로 옮겨 간다.
  function openModelSettings(): void {
    setDetailTab("status");
    openDetail();
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".chat-detail .model-bar select")?.focus());
  }
  // 상세 정보 칸을 펼치거나 접는다. 넓은 화면의 선택은 저장한다.
  function toggleDetail(): void {
    if (!detailDocked) { if (detailOpen) dismissDetail(); else setDetailOpen(true); return; }
    localStorage.setItem("web_agent_manager_detail_collapsed", detailCollapsed ? "0" : "1");
    setDetailCollapsed(!detailCollapsed);
  }
  const closeDetail = detailDocked ? toggleDetail : () => dismissDetail();
  // 채팅·터미널 전환. 휴대폰에서는 대화 자리를 넓히려고 ⋯ 메뉴 안에 둔다.
  const modeTabs = user?.role === "admin" && <nav className="chat-view-tabs" aria-label={t("채팅 화면 모드")}>
        <button type="button" aria-pressed={!terminalMode} aria-label={t("채팅 모드")} disabled={viewModeSaving} onClick={() => void selectViewMode("chat")}>{t("채팅")}</button>
        <button type="button" aria-pressed={terminalMode} disabled={viewModeSaving || structuredChat} title={structuredChat ? t("app-server 후보 채팅은 PTY 터미널을 만들지 않습니다.") : undefined} aria-label={t("터미널 모드")} onClick={() => void selectViewMode("terminal")}>{t("터미널")}</button>
      </nav>;
  // 입력창의 글과 빠른 문구를 같은 길로 보낸다. 보내지 못한 글은 입력창에 돌려준다.
  function sendText(outgoing: string): void {
    setSendError("");
    // 이미 작업 중일 때 보낸 후속 입력은 TUI 큐로 들어간다. 중지 시 입력창에 복구할 대상은
    // 현재 실행을 시작한 원래 질문이어야 하므로 후속 입력으로 덮어쓰지 않는다.
    if (!busy) setLastSentByChatId((current) => ({ ...current, [selectedChat.id]: outgoing }));
    void send(outgoing).then((result: Json) => {
      if (result?.command?.state === "delivery_unknown") {
        setSendError(t("메시지 입력은 시도했지만 제출 여부를 확인하지 못했습니다. 자동 재전송하지 않았습니다. 터미널 또는 기록을 확인해주세요."));
      }
    }).catch((error: any) => { setSendError(error?.message || t("메시지 전송에 실패했습니다.")); setDraft((current) => prependDraft(outgoing, current)); });
  }
  // 가끔 쓰는 동작은 ⋯ 메뉴에 모은다. 종료·삭제는 아래쪽에 따로 둔다.
  const chatActions = selectedChat && <>
        {terminalMode && selectedChat && <button type="button" aria-label={t("현재 터미널 스냅샷 저장")} title={terminalSnapshotFilename ? t("서버 저장 및 다운로드 완료: {file}", { file: terminalSnapshotFilename }) : t("현재 터미널 화면과 상태 판정을 서버에 저장하고 JSON으로 내려받습니다")} disabled={terminalSnapshotSaving} onClick={() => void saveTerminalSnapshot()}>{terminalSnapshotSaving ? t("저장 중…") : terminalSnapshotFilename ? t("저장됨 ✓") : t("스냅샷")}</button>}
        {user?.role === "admin" && forkChat && selectedProvider.supportsFork && selectedChat.provider_session_id && <button type="button" disabled={busy || branching} title={t("현재 대화 시점을 공급자 네이티브 세션으로 분기해 새 채팅을 엽니다")} onClick={() => {
          setBranching(true);
          void forkChat(selectedChat.id).catch((error: any) => window.alert(error?.message || t("대화 분기에 실패했습니다."))).finally(() => setBranching(false));
        }}>{branching ? t("분기 중…") : t("대화 분기")}</button>}
        {user?.role === "admin" && continueChat && (continueTargets.length > 0 || otherComputers.length > 0) && selectedChat.provider_session_id && <button type="button" disabled={busy} title={t("지난 대화를 정리해 새 채팅으로 이어갑니다")} onClick={() => setContinuing(selectedChat.id)}>{otherComputers.length ? t("다른 컴퓨터·계정으로 이어하기") : t("다른 계정·공급자로 이어하기")}</button>}
        {user?.role === "admin" && rewindChat && !structuredChat && selectedProvider.rewindTuiTrigger && selectedChat.provider_session_id && <button type="button" disabled={busy || rewinding} title={selectedProvider.rewindTuiTrigger === "slash_rewind" ? t("Claude 네이티브 /rewind 체크포인트 선택기를 터미널에서 엽니다") : t("Antigravity 네이티브 되감기 피커(Esc×2)를 터미널에서 엽니다")} onClick={() => {
          setRewinding(true);
          void rewindChat(selectedChat.id, { mode: "tui" }).catch((error: any) => window.alert(error?.message || t("되감기 피커를 열지 못했습니다."))).finally(() => setRewinding(false));
        }}>{rewinding ? t("여는 중…") : t("되감기(터미널)")}</button>}
        <button type="button" onClick={() => void handleBackup()}>{t("세션 백업")}</button>
        <hr />
        {!["stopped", "error"].includes(selectedChat.status) && <button type="button" className="danger" onClick={() => void stopChatTerminal(selectedChat.title, () => stop(selectedChat.id))}>{structuredChat ? t("세션 종료") : t("터미널 종료")}</button>}
        <button type="button" className="danger" onClick={() => void handleDeleteOnly()}>{t("삭제")}</button>
        <button type="button" className="danger" onClick={() => void handleDelete()}>{t("백업 후 삭제")}</button>
  </>;
  // 제목 옆 상태 줄에 늘 보이는 모델·사용량·초기화까지 남은 시간. 누르면 모델 설정이 열린다.
  const usageSummary = selectedChat && <button type="button" className="model-chip" title={`${summaryUsageTitle ? `${summaryUsageTitle}\n` : ""}${t("모델·추론 강도 바꾸기")}`} onClick={openModelSettings}>
        <span className="summary-model">{selectedChat.model || t("모델 확인 중")}{currentEffortOption && <span className="summary-effort"> · {currentEffortOption.label}</span>}</span>
        {summaryUsageWindow && typeof summaryUsageWindow.usedPercent === "number" && <span className={`summary-usage${summaryUsageWindow.usedPercent >= 80 ? " hot" : ""}`}>{summaryUsageSelection?.isWeeklyFallback ? t("주간") : t("한도")} {summaryUsageWindow.usedPercent}%{summaryUsageResetIn && <span className="summary-reset"> · {summaryUsageResetIn}</span>}</span>}
      </button>;
  const detailControls = selectedChat && <div className="model-bar">
        {!!modelOptions?.models?.length && <select aria-label={t("모델 선택")} value={selectedModelIndex} onChange={(event) => setSelectedModelIndex(event.target.value)}>
          {!currentModelOption && <option value="" disabled>{selectedChat.model ? t("{model} (현재)", { model: selectedChat.model }) : t("모델 선택")}</option>}
          {modelOptions.models.map((item: Json) => <option key={item.index} value={item.index}>{item.label}{item.resolvedLabel && normalizeModelLabel(item.resolvedLabel) !== normalizeModelLabel(item.label) ? ` — ${item.resolvedLabel}` : ""}{item.index === currentModelOption?.index ? ` ${t("(현재)")}` : ""}</option>)}
        </select>}
        {!!modelOptions?.efforts?.length && <select aria-label={t("추론 강도 선택")} value={selectedEffortId} onChange={(event) => setSelectedEffortId(event.target.value)}>
          {modelOptions.efforts.map((item: Json) => <option key={item.id} value={item.id}>{item.label}{item.id === currentEffortOption?.id ? ` ${t("(현재)")}` : ""}</option>)}
        </select>}
        <button type="button" className="model-apply" disabled={modelLoading || modelApplying || !selectedModelIndex} onClick={() => void applyModelSelection()}>{modelApplying ? t("적용 중…") : modelLoading ? t("모델 확인 중…") : t("모델 적용")}</button>
        <button type="button" disabled={modelRefreshing} title={t("공급자의 direct 카탈로그를 다시 읽고 실패 시에만 TUI로 확인합니다")} onClick={() => void refreshModelOptions()}>{modelRefreshing ? t("새로고침 중…") : t("모델 목록 새로고침")}</button>
        {!structuredChat && selectedProvider.supportsPermissionMode && selectedChat.status === "running" && <button type="button" disabled={cyclingMode} title={t("기본(권한 요청)·auto-accept edits·plan mode 순으로 전환합니다")} onClick={() => {
          setCyclingMode(true);
          void cycleMode(selectedChat.id).catch((error: any) => window.alert(error?.message || t("모드 전환에 실패했습니다."))).finally(() => setCyclingMode(false));
        }}>{cyclingMode ? t("전환 중…") : t("모드 전환")}</button>}
        <label className="tool-details-toggle"><input type="checkbox" checked={showToolDetails} onChange={(event) => setShowToolDetails(event.target.checked)} />{t("도구·diff 상세 보기")}</label>
  </div>;
  return <>
    <section className={`chat-layout${sidePane ? ` has-${sidePane === "shell" ? "browser" : sidePane}` : ""}${tabletSidebarCollapsed ? " sidebar-collapsed" : ""}`}>
    <aside className="chat-list" ref={chatListRef} onScroll={(event) => { listState.scrollTop = event.currentTarget.scrollTop; }}><div className="list-title"><h3 className="sr-only">{t("채팅")}</h3>
        {!selectingChats && newChatMenu()}
        {!selectingChats && <button type="button" className="chat-search-toggle" aria-label={t("대화 검색")} title={t("대화 검색")} onClick={() => setSearchOpen(true)}><Search size={18} aria-hidden="true" /></button>}
        {!!(chats as Json[]).length && <button type="button" className="chat-select-toggle" aria-pressed={selectingChats} disabled={bulkDeleting} onClick={() => selectingChats ? closeChatSelection() : setSelectingChats(true)}>{selectingChats ? t("취소") : t("다중 선택")}</button>}
      </div>
      {selectingChats && <div className="chat-bulk-actions">
        <div><strong>{t("{count}개 선택", { count: selectedChatIds.length })}</strong><button type="button" disabled={bulkDeleting} onClick={toggleAllChats}>{allChatsSelected ? t("전체 해제") : unloadedChatCount ? t("불러온 채팅 선택") : t("전체 선택")}</button></div>
        <button type="button" className="danger" disabled={!selectedChatIds.length || bulkDeleting} onClick={() => void handleBulkDelete(false)}>{bulkDeleting ? t("처리 중…") : t("선택 삭제")}</button>
        <button type="button" className="danger" disabled={!selectedChatIds.length || bulkDeleting} onClick={() => void handleBulkDelete(true)}>{bulkDeleting ? t("처리 중…") : t("선택 백업 후 삭제")}</button>
      </div>}
      {renderActiveChatsGroup()}
      {!project && <p className="muted">{t("프로젝트를 먼저 선택하세요.")}</p>}
      {chatGroups.map((group) => <div className="chat-group" key={group.key}>
        <button type="button" className="chat-group-head" aria-expanded={!collapsedGroups[group.key]} onClick={() => setCollapsedGroups((current) => ({ ...current, [group.key]: !current[group.key] }))}>
          <span className="chat-group-caret">{collapsedGroups[group.key] ? "▸" : "▾"}</span>
          <b>{group.label}</b>
          <span className="chat-group-count">{group.chats.length + (group.worktreePath ? 0 : unloadedChatCount)}</span>
        </button>
        {!collapsedGroups[group.key] && <>
          {group.worktreePath && <div className="chat-group-actions">{createTargets.map((target) => (
            <button key={target.key} title={t("새 {provider} 채팅", { provider: target.label })} disabled={groupBusy === `${target.provider}:${group.worktreePath}`} onClick={() => void createChatInGroup(group, target.provider, target.accountId)}>+ {target.shortLabel}</button>
          ))}</div>}
          {!group.chats.length && <p className="chat-group-empty" title={group.worktreePath || ""}>{t("채팅 없는 작업공간입니다.")}</p>}
          {group.chats.map((chat: Json) => renderChatItem(chat))}
          {!group.worktreePath && <MoreChats remaining={unloadedChatCount} load={loadMoreChats} />}
        </>}
      </div>)}
      {!!sessionBackups?.length && <button className="backup-toggle" aria-pressed={showBackups} onClick={() => setShowBackups((open) => !open)}>{showBackups ? t("백업 목록 숨기기") : t("백업 목록 보기 ({count})", { count: sessionBackups.length })}</button>}
      {showBackups && !!sessionBackups?.length && <div className="backup-list"><h4>{t("백업")}</h4>{sessionBackups.map((backup: Json) => <article className="backup-item" key={backup.id}><b>{backup.auto ? `${t("[자동]")} ` : ""}{backup.title}</b><span>{providerMeta(backup.provider).label} · {formatBackupTime(backup.backedUpAt)}</span><div className="backup-item-actions"><button disabled={backup.chatExists} onClick={() => void handleRestore(backup.id)}>{backup.chatExists ? t("복원됨") : t("복원")}</button><button className="danger" onClick={() => void handleDeleteBackup(backup.id)}>{t("삭제")}</button></div></article>)}</div>}
    </aside>
    {searchOpen && <ChatSearchDialog project={project ? { id: project.id, name: project.name } : null} places={searchPlaces} providerLabel={(id) => providerMeta(id).label} onClose={() => setSearchOpen(false)} onOpen={(chatId, messageId, nodeId) => { setMenuOpen(false); void onOpenSearchResult(chatId, messageId, nodeId); }} onRestore={(id, nodeId) => restoreBackup(id, nodeId, false)} />}
    {selectedChat && continuing === selectedChat.id && continueChat && <ContinueChatDialog key={selectedChat.id} source={{ nodeId: activeNodeId ?? null, computer: activeNodeId ? activeComputerName || t("원격 컴퓨터") : MAIN_COMPUTER, chatId: selectedChat.id, provider: selectedChat.provider }} targets={continueTargets} computers={otherComputers} onClose={() => setContinuing(null)} onContinue={(target, instruction, place, idempotencyKey) => continueChat(selectedChat.id, { provider: target.provider, accountId: target.accountId, instruction, idempotencyKey }, place)} />}
    <div className={`workspace${terminalMode ? " terminal-mode" : ""}`}><div className="workspace-head"><div className="workspace-head-leading"><button type="button" className="mobile-menu-button" aria-label={t("메뉴 열기")} aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><Menu size={22} aria-hidden="true" /></button>{attentionCount > 0 && <button type="button" className="mobile-attention" aria-haspopup="dialog" aria-label={t("다른 채팅의 답변 필요 {count}개", { count: attentionCount })} onClick={onOpenAttention}>{attentionCount}</button>}<button type="button" className="icon-button tablet-sidebar-toggle" aria-label={tabletSidebarCollapsed ? t("채팅 목록 펼치기") : t("채팅 목록 접기")} title={tabletSidebarCollapsed ? t("채팅 목록 펼치기") : t("채팅 목록 접기")} aria-expanded={!tabletSidebarCollapsed} onClick={() => setTabletSidebarCollapsed((value) => !value)}>{tabletSidebarCollapsed ? <PanelLeftOpen size={17} aria-hidden="true" /> : <PanelLeftClose size={17} aria-hidden="true" />}</button></div><div>
      {editingTitle
        ? <form className="title-edit" onSubmit={(event) => { event.preventDefault(); void submitRename(); }}>
            <input autoFocus aria-label={t("채팅 이름")} value={renameValue} onChange={(event) => setRenameValue(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") setEditingTitle(false); }} />
            <button type="submit" disabled={renaming || !renameValue.trim()}>{renaming ? t("저장 중…") : t("저장")}</button>
            <button type="button" onClick={() => setEditingTitle(false)}>{t("취소")}</button>
          </form>
        : <h2><span className="title-text">{selectedChat?.title || t("에이전트 채팅")}</span>{selectedChat && !structuredChat && selectedProvider.supportsSessionRename && <button type="button" className="title-edit-button" aria-label={t("채팅 이름 변경")} title={t("이름 변경 (CLI /rename)")} onClick={() => { setRenameValue(selectedChat.title || ""); setEditingTitle(true); }}>✎</button>}</h2>}
      <div className="workspace-meta">{selectedChat && <button type="button" className={`workspace-status activity-text ${selectedActivity?.className ?? ""}`} aria-label={t("상세 정보 열기 · {status}", { status: selectedActivity?.label ?? selectedChat.status })} aria-expanded={detailVisible} onClick={openDetail}>{selectedActivity?.label ?? selectedChat.status}</button>}
      {structuredChat && (selectedChat.transport_cohort === "app-server-only"
        ? <span className="transport-badge" title={t("이 컴퓨터는 tmux 없이 Codex app-server로 채팅합니다(Windows 노드).")}>app-server</span>
        : <span className="transport-badge" title={`limited cohort: ${selectedChat.transport_cohort || t("미상")}`}>{t("app-server 후보")}</span>)}
      {selectedChat && !structuredChat && user?.role === "admin" && accountList.filter((account: Json) => account.provider === selectedChat.provider).length > 1 && ["stopped", "error"].includes(selectedChat.status)
        && <select className="chat-account-select" aria-label={t("이 채팅의 인증 계정")} value={selectedChat.account_id ?? ""} onChange={(event) => void changeAccount(Number(event.target.value))}>
          {accountList.filter((account: Json) => account.provider === selectedChat.provider).map((account: Json) => <option key={account.id} value={account.id}>{tLabel(account.label)}</option>)}
        </select>}
      {selectedChat && usageSummary}</div></div>{selectedChat && user?.role === "admin" && <div className="workspace-head-actions">
        {!phone && modeTabs}
        {["stopped", "error"].includes(selectedChat.status) && <button type="button" className="primary" onClick={() => void startChat(selectedChat.id).catch((error: any) => window.alert(error?.message || t("시작하지 못했습니다.")))}>{structuredChat ? t("세션 시작") : t("터미널 시작")}</button>}
        <button type="button" className="icon-button subagent-header-button" aria-label={t("서브 에이전트 관리")} title={t("서브 에이전트 · 스웜 관리")} aria-expanded={subagentOpen} onClick={() => setSubagentOpen(true)}>
          <Bot size={19} aria-hidden="true" />
          {(workingSubagentCounts[selectedChat.id] ?? 0) > 0 && <span className="chat-subagent-badge">{workingSubagentCounts[selectedChat.id]}</span>}
        </button>
        {canOperate && <button type="button" className={`icon-button browser-toggle${browser.state?.running ? " running" : ""}`} aria-label={t("브라우저")} title={t("브라우저 · 로그인과 미리보기")} aria-pressed={browserVisible} onClick={() => { if (browserOpen) closeBrowser(); else { setFilesTarget(null); setShellOpen(false); setBrowserOpen(true); } }}><Globe size={18} aria-hidden="true" /></button>}
        {browserDocked && canOperate && <button type="button" className={`icon-button browser-toggle${shells.state?.shells.length ? " running" : ""}`} aria-label={t("명령 터미널")} title={t("명령 터미널 · 명령을 실행하고 AI와 함께 보기")} aria-pressed={shellVisible} onClick={() => { if (shellOpen) closeShell(); else openShell(); }}><SquareTerminal size={18} aria-hidden="true" /></button>}
        {!phone && project && <button type="button" className="icon-button files-toggle" aria-label={t("채팅 옆 파일")} title={t("파일 · 채팅 옆에서 보고 고치기")} aria-pressed={Boolean(filesTarget)} onClick={() => { if (!filesTarget) openFiles(""); else if (browserDocked) setFilesTarget(null); else dismissFiles(); }}><FolderOpen size={18} aria-hidden="true" /></button>}
        {!phone && <button type="button" className="icon-button detail-toggle" aria-label={t("상세 정보")} title={t("상세 정보")} aria-pressed={detailVisible && !(sidePanelDocked && detailDocked)} onClick={() => { if (sidePanelDocked && detailDocked) { setBrowserOpen(false); setShellOpen(false); setFilesTarget(null); if (detailVisible) return; } toggleDetail(); }}><PanelRight size={19} aria-hidden="true" /></button>}
        <ActionMenu className="chat-actions-menu" label={t("채팅 메뉴")} trigger={<Ellipsis size={20} aria-hidden="true" />}>
          {phone && modeTabs}
          {phone && project && <button type="button" onClick={() => openFiles("")}>{t("파일 보기")}</button>}
          {!browserDocked && canOperate && <button type="button" onClick={openShell}>{t("명령 터미널 열기")}</button>}
          {chatActions}
        </ActionMenu>
      </div>}</div>
      {sessionActionStatus && !menuOpen && <div className="session-action-status" role="status">{sessionActionStatus}</div>}
      {selectedChat && canOperate && browserView.place && <BrowserRequests place={browserView.place} state={browser.state} onState={browser.setState} />}
      {selectedChat && canOperate && <ShellRequests chatId={Number(selectedChat.id)} state={shells.state} onState={shells.setState} />}
      {selectedChat && canOperate && <PhoneRequests chatId={Number(selectedChat.id)} state={phoneUse.state} onState={phoneUse.setState} />}
      {missingInstructions(selectedChat).length > 0 && <div className="workspace-validation needs-review" role="status">
        <strong>{t("지침 파일 없음")}</strong>
        <span>{t("프로젝트에 있는 {files} 파일이 이 작업공간에 없어 에이전트가 읽지 못합니다.", { files: missingInstructions(selectedChat).join(", ") })}</span>
      </div>}
      {selectedApprovals.length > 0 && <div className="inline-approvals">{selectedApprovals.map((item: Json) => <ApprovalCard key={item.id} item={item} decide={decide} />)}</div>}
      {delegatedApprovals.length > 0 && <div className="inline-approvals delegated-approvals">
        <div className="delegated-approvals-title"><div><strong>{t("서브 에이전트 권한 요청")}</strong><span>{t("부모 채팅에서 바로 처리할 수 있습니다.")}</span></div></div>
        {delegatedApprovals.map((item: Json) => <section className="delegated-approval" key={item.id}>
          <div className="delegated-approval-target">
            <span>{item.chat_title || t("채팅 #{id}", { id: item.chat_id })}</span>
            <button type="button" onClick={() => void onOpenChat(Number(item.chat_id))}>{t("채팅 #{id} 열기", { id: item.chat_id })}</button>
          </div>
          <ApprovalCard item={item} decide={decide} />
        </section>)}
      </div>}
      {terminalMode
        ? <section className="terminal-panel terminal-panel-full" aria-label={t("채팅 터미널")}><div className="terminal-panel-head"><span>{t("채팅 터미널")}</span><small>{t("현재 CLI 세션에 직접 입력합니다")}</small></div>{selectedChat ? <TerminalPanel chat={selectedChat} socket={socket} /> : emptyNotice()}</section>
        : <div className="conversation">
          <MessageList listRef={listRef} scrollParent={scrollParent} listScrollTop={listScrollTop} textHold={textHold}
            visibleMessages={visibleMessages} focusedMessageId={focusedMessageId} chatId={selectedChat?.id ?? null} scrollState={scrollState}
            notice={(list) => loadingMore ? <div className="load-more-indicator">{t("이전 메시지 불러오는 중…")}</div> : catchUpNotice(list)}
            empty={emptyNotice()} onScroll={handleMessagesScroll} onWheel={cancelAutomaticScroll} onTouchStart={(event) => { messagesTouchY.current = event.touches[0].clientY; cancelAutomaticScroll(); }} onTouchMove={collapseComposerOnScroll} onPointerDown={cancelAutomaticScroll} tabIndex={0} onKeyDown={handleMessagesKeyDown}>
            {(message) => <>
              {message.id === firstNewId && <div className="new-reply-line" role="separator"><span>{t("여기부터 새 답변")}</span></div>}
              {message.kind === "tool_steps" ? <ToolSteps
                row={message as ToolStepRow}
                open={!!openStepRows[message.id]}
                onToggle={() => { const id = message.id; setOpenStepRows((current) => ({ ...current, [id]: !current[id] })); }}
              /> : <MessageCard
                message={message}
                isActiveTurn={message.id === activeTurnUserMessageId}
                project={project}
                chat={selectedChat}
                onOpenProjectFile={openFiles}
                onOpenChat={onOpenChat}
                onForkTurn={user?.role === "admin" && !busy && !branching && forkChat && selectedProvider.supportsTurnFork
                  ? (turnId) => {
                    setBranching(true);
                    void forkChat(selectedChat.id, { turnId })
                      .catch((error: any) => window.alert(error?.message || t("턴 분기에 실패했습니다.")))
                      .finally(() => setBranching(false));
                  }
                  : undefined}
                onRewindBeforeTurn={user?.role === "admin" && !busy && !rewinding && rewindChat && selectedProvider.supportsTurnRewind
                  ? (turnId) => {
                    if (!window.confirm(t("이 질문과 이후 대화를 Codex 네이티브 롤백으로 되감으시겠습니까?"))) return;
                    setRewinding(true);
                    void rewindChat(selectedChat.id, { beforeTurnId: turnId, mode: "revert" })
                      .catch((error: any) => window.alert(error?.message || t("대화 되감기에 실패했습니다.")))
                      .finally(() => setRewinding(false));
                  }
                  : undefined}
              />}
            </>}
          </MessageList>
        {hasNewerMessages && <div className="return-latest"><button type="button" onClick={goToLatest}>{t("최신 대화로")}</button></div>}
        {selectedChat && !viewOnly && (selectedChat.rate_limit_waiting || selectedChat.status === "stopped") && <LimitHandoverNotice key={`handover:${selectedChat.id}`} chat={selectedChat} onOpenChat={(chatId) => void onOpenChat(chatId)} />}
        {selectedChat && !viewOnly && ["running", "resuming"].includes(selectedChat.status) && <OpenElsewhereNotice key={`elsewhere:${selectedChat.id}`} chat={selectedChat} providerLabel={selectedProvider.label} />}
        {selectedChat && !viewOnly && <PromptQueuePanel key={selectedChat.id} items={queuedPrompts ?? []} cliQueue={cliQueue} providerLabel={selectedProvider.label} canInterrupt onError={setSendError}
          onEdit={(entryId, nextText) => editQueuedPrompt(selectedChat.id, entryId, nextText)} onSendToCli={(entryId) => sendQueuedPromptNow(selectedChat.id, entryId)} onInterruptSend={(entryId) => sendQueuedPromptNow(selectedChat.id, entryId, true)}
          onCancel={(entryId) => cancelQueuedPrompt(selectedChat.id, entryId)} onSendCliNow={() => sendCliQueueNow(selectedChat.id)} />}
        {busy && <div className="busy-indicator"><span className="busy-dots"><i /><i /><i /></span><span>{t("작업중…")}</span>{!viewOnly && <button type="button" className="stop-button" disabled={interrupting} onClick={() => {
                  setInterrupting(true);
                  // 터미널에서도 취소된 질문이 입력창으로 복구되는 것과 동일하게, 웹 입력창이 비어 있을 때만
                  // 방금 보낸 질문을 되돌려준다(이미 다른 입력이 있으면 덮어쓰지 않는다). 터미널 쪽에는
                  // ESC 외에 아무것도 더 보내지 않으므로 실제 PTY에는 사용자가 직접 입력한 것만 들어간다.
                  const lastSent = lastSentByChatId[selectedChat.id];
                  if (lastSent && !draft.trim()) setDraft(lastSent);
                  void interrupt(selectedChat.id).catch(() => setInterrupting(false));
                }}><Square size={13} aria-hidden="true" />{interrupting ? t("중지 중…") : t("중지")}</button>}</div>}
        {backgroundSummary && <div className="busy-indicator background" role="status"><span className="busy-dots"><i /><i /><i /></span>{t("답변은 끝났고 뒤에서 작업중 · {work}", { work: backgroundSummary })}</div>}
        {/* app-server 채팅은 터미널이 없어 연결·응답 실패 사유를 여기서만 볼 수 있다(#143). */}
        {selectedChat && structuredChat && selectedChat.last_error && <div className="error compact structured-chat-error" role="alert">{serverLabel(selectedChat.last_error, selectedChat.last_error_text)}</div>}
        {selectedChat && viewOnly && <div className="composer view-only-notice" role="note">{t("관리자만 채팅을 보낼 수 있습니다. 이 계정에서는 대화를 보기만 할 수 있습니다.")}</div>}
        {selectedChat && !viewOnly && <form className="composer" onDragOver={(event) => event.preventDefault()} onDrop={handleDrop} onSubmit={(event) => {
          event.preventDefault();
          // 빈 입력창에서 보내면 옅게 보이는 CLI의 제안을 보낸다(#228).
          const outgoing = draft.trim() ? draft : promptSuggestion ?? "";
          // 아직 올리는 중이면 파일이 빠진 채 나가지 않게 기다린다.
          if (!outgoing || chatUploads.length) return;
          setDraft("");
          sendText(outgoing);
        }}>
          {attachmentStatus && <span className="attachment-status">{attachmentStatus}</span>}
          {sendError && <span className="attachment-status send-error">{sendError}</span>}
          <div className={`composer-row${composerIdle ? ` is-idle${promptSuggestion ? " has-suggestion" : ""}` : ""}`} onFocus={composer.onFocus} onBlur={composer.onBlur} onClick={(event) => { if (composerIdle && !(event.target as Element).closest("button, input")) textarea.current?.focus(); }}>
            <input ref={fileInput} type="file" multiple hidden onChange={(event) => { void uploadAttachments(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
            {/* 다른 컴퓨터의 채팅으로 옮기는 동안에는 프로젝트 정보가 아직 없을 수 있다(#239). */}
            {project && <AttachmentCards projectId={project.id} paths={attachments} pending={chatUploads} onRemove={removeAttachment} />}
            <div className="composer-input-wrap">
              {commandMenuOpen && <div className="slash-menu" role="listbox" aria-label={t("슬래시 명령어")}>
                {filteredCommands.length ? filteredCommands.map((item: Json, index: number) => <button key={item.id} ref={index === commandIndex ? activeCommandRowRef : undefined} type="button" role="option" aria-selected={index === commandIndex} className={index === commandIndex ? "active" : ""} onMouseDown={(event) => { event.preventDefault(); insertSlashCommand(item); }}>
                  <span className={`provider ${item.provider}`} title={providerMeta(item.provider).label}>{compactProviderLabel(item.provider, providerMeta(item.provider).label)}</span><strong>{item.name}</strong><small>{item.description}</small>
                </button>) : <div className="slash-empty">{t("명령을 찾을 수 없습니다.")}</div>}
              </div>}
              {!commandMenuOpen && mention && <div className="slash-menu mention-menu" role="listbox" aria-label={mention.type === "file" ? t("프로젝트 파일 링크") : t("채팅 링크")}>
                {!mentionResults.length && <div className="slash-empty">{mention.type === "file" ? t("일치하는 파일이 없습니다.") : t("일치하는 채팅이 없습니다.")}</div>}
                {mention.type === "file" && (mentionResults as Json[]).map((fileItem: Json, index: number) => {
                  const filePath = String(fileItem.path);
                  const isDirectory = !!fileItem.directory;
                  const slashIndex = filePath.lastIndexOf("/");
                  const baseName = slashIndex === -1 ? filePath : filePath.slice(slashIndex + 1);
                  const dirName = slashIndex === -1 ? "" : filePath.slice(0, slashIndex);
                  return <div key={filePath} ref={index === mentionIndex ? (el) => { activeMentionRowRef.current = el; } : undefined} className={`mention-row${index === mentionIndex ? " active" : ""}`}>
                    {/* 폴더는 눌렀을 때 셸 자동완성처럼 그 안으로 들어가 하위 파일을 계속 보여주고,
                        오른쪽 + 버튼으로만 폴더 자체를 링크로 넣는다(Tab/Enter도 각각 같은 구분을 따른다). */}
                    <button type="button" role="option" aria-selected={index === mentionIndex} className="mention-row-main" onMouseDown={(event) => { event.preventDefault(); if (isDirectory) drillIntoFolder(filePath); else selectMention(fileItem); }}>
                      <span className="mention-kind">{isDirectory ? t("폴더") : t("파일||하나")}</span><strong>{baseName}{isDirectory ? "/" : ""}</strong><small>{dirName}</small>
                    </button>
                    {isDirectory && <button type="button" className="mention-row-pick" title={t("이 폴더 자체를 링크로 추가")} aria-label={t("{path} 폴더를 링크로 추가", { path: filePath })} onMouseDown={(event) => { event.preventDefault(); selectMention(fileItem); }}>+</button>}
                  </div>;
                })}
                {mention.type === "chat" && (mentionResults as Json[]).map((chatItem: Json, index: number) => <button key={chatItem.id} ref={index === mentionIndex ? (el) => { activeMentionRowRef.current = el; } : undefined} type="button" role="option" aria-selected={index === mentionIndex} className={index === mentionIndex ? "active" : ""} onMouseDown={(event) => { event.preventDefault(); selectMention(chatItem); }}>
                  <span className={`provider ${chatItem.provider}`} title={providerMeta(chatItem.provider).label}>{compactProviderLabel(chatItem.provider, providerMeta(chatItem.provider).label)}</span><strong>{chatItem.title || t("채팅 #{id}", { id: chatItem.id })}</strong><small>{projects.find((item: Json) => item.id === chatItem.project_id)?.name || ""}</small>
                </button>)}
              </div>}
              <textarea
                ref={textarea}
                value={text}
                onChange={(event) => {
                  const value = event.target.value;
                  setText(value);
                  if (value !== dismissedCommandText) setDismissedCommandText("");
                  syncMentionFromElement(event.target);
                }}
                onClick={(event) => syncMentionFromElement(event.currentTarget)}
                onKeyUp={(event) => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) syncMentionFromElement(event.currentTarget); }}
                onBlur={() => { submitAfterComposition.current = false; setDismissedCommandText(text); setMention(null); }}
                onPaste={handlePaste}
                onKeyDown={handleComposerKeyDown}
                onCompositionEnd={handleComposerCompositionEnd}
                placeholder={promptSuggestion || t("질문을 입력하세요")}
                rows={1}
              />
            </div>
            {/* 버튼을 눌러도 입력창 포커스를 유지해 휴대폰 키보드가 닫히거나 창이 줄지 않게 한다. */}
            <div className="composer-actions" onMouseDown={(event) => event.preventDefault()}>
              <button type="button" className="attach-button" aria-label={t("파일 첨부")} onClick={() => fileInput.current?.click()}><Paperclip size={20} aria-hidden="true" /></button>
              <QuickPromptMenu draft={text}
                onInsert={(value) => { setText((current) => current.trim() ? `${current.trimEnd()}\n${value}` : value); textarea.current?.focus(); }}
                onSend={sendText} />
              <button className="primary send-button" aria-label={t("전송")} title={t("전송")} disabled={(!draft.trim() && !promptSuggestion) || chatUploads.length > 0}><ArrowUp size={20} aria-hidden="true" /></button>
            </div>
          </div>
        </form>}
      </div>}
    </div>
    {!phone && <PaneResizers side={sidePane} />}
    {browserVisible && <BrowserPanel key={selectedChat.id} view={browserView} projectName={project?.name ?? ""} state={browser.state} onState={browser.setState} onClose={closeBrowser} floating={!browserDocked}
      onAsk={(text, image) => { setDraft((current) => prependDraft(current, text)); if (image) void uploadAttachments([image]); if (browserDocked) textarea.current?.focus(); else closeBrowser(); }} />}
    {shellVisible && <ShellPanel key={`shell:${selectedChat.id}`} chat={selectedChat} state={shells.state} onState={shells.setState} socket={socket} onClose={closeShell} floating={!browserDocked}
      onAsk={(number) => { setDraft((current) => prependDraft(current, t("WAM 터미널 {number}번 화면을 확인해 줘.", { number }))); if (browserDocked) textarea.current?.focus(); else closeShell(); }} />}
    {filesTarget && project && <FilesView key={`files:${selectedChat.id}`} project={project} chat={selectedChat} target={filesTarget} providers={providerList} projects={projects} onLinkFileLine={onLinkFileLine}
      onNavigate={(path) => setFilesTarget({ ...filesTarget, path, line: null })}
      panel={{ floating: !browserDocked, onClose: () => { if (browserDocked) setFilesTarget(null); else dismissFiles(); }, onOpenInTab: (path) => { if (browserDocked) onOpenProjectFile(path); else dismissFiles(() => onOpenProjectFile(path)); } }} />}
    {detailVisible && !(sidePanelDocked && detailDocked) && selectedChat && project && <ChatDetailPanel tab={detailTab} onTab={setDetailTab}
      branchControl={!project.projectless && <GitBranchControl projectId={project.id} chat={selectedChat} canManage={user?.role === "admin"} variant="inline" onChanged={refreshChats} />}
      project={project} chat={selectedChat} activity={selectedActivity} accountName={accountLabel(selectedChat)} providerLabel={selectedProvider.label}
      effortLabel={currentEffortOption?.label} busy={busy} usageWindows={selectedUsageWindows} usageWindowLabels={selectedProvider.usageWindowLabels}
      delegations={subagentDelegations} nativeWorking={nativeWorkingByChatId[selectedChat.id] ?? 0} backgroundCommands={backgroundCommandsByChatId[selectedChat.id] ?? []} docked={detailDocked} onClose={closeDetail}
      onOpenChat={(chatId) => dismissDetail(() => void onOpenChat(chatId))}
      onOpenSubagents={user?.role === "admin" ? () => dismissDetail(() => setSubagentOpen(true)) : undefined}
      onOpenProjectFile={(...target) => dismissDetail(() => openFiles(...target))} onOpenGit={onOpenGit && (() => dismissDetail(onOpenGit))} controls={viewOnly ? null : detailControls}
      onSettingsChanged={!viewOnly ? refreshChats : undefined} providers={enabledProviders(providerList)} handoverTargets={continueTargets.filter((target) => !usesCurrentAccount(target))}
    />}
    </section>
    {menuOpen && <><button className="mobile-menu-backdrop" aria-label={t("메뉴 닫기")} onClick={() => setMenuOpen(false)} /><aside className="mobile-chat-menu" aria-label={t("모바일 메뉴")}>
      <div className="mobile-menu-head"><strong>{activeNodeId ? `${activeComputerName || t("원격 컴퓨터")} · WAM` : "web-agent-manager"}</strong><button aria-label={t("메뉴 닫기")} onClick={() => setMenuOpen(false)}>×</button></div>
      {attentionCount > 0 && <button type="button" className="mobile-menu-attention" onClick={() => { setMenuOpen(false); onOpenAttention?.(); }}>{t("답변 필요 {count}", { count: attentionCount })}</button>}
      {computerProjectGroups && computerProjectGroups.length > 1
        ? <label className="mobile-project-select"><span>{t("프로젝트 (전체 컴퓨터)")}</span><select value={project ? `${activeNodeId ?? "local"}:${project.id}` : ""} onChange={(event) => {
            const raw = event.target.value;
            if (!raw) { setProject(null); setMenuOpen(false); return; }
            const split = raw.lastIndexOf(":");
            const targetKey = raw.slice(0, split);
            const targetProjectId = Number(raw.slice(split + 1));
            onSelectComputerProject?.(targetKey === "local" ? null : targetKey, targetProjectId);
            setMenuOpen(false);
          }}>
            <option value="">{t("프로젝트 선택")}</option>
            {computerProjectGroups.map((group: Json) => (
              <optgroup key={group.nodeId ?? "local"} label={group.online === false ? t("{name} (오프라인)", { name: group.name }) : group.name}>
                {(group.projects || []).map((item: Json) => (
                  <option key={`${group.nodeId ?? "local"}:${item.id}`} value={`${group.nodeId ?? "local"}:${item.id}`}>{item.name}</option>
                ))}
              </optgroup>
            ))}
          </select></label>
        : <label className="mobile-project-select"><span>{t("프로젝트")}</span><select value={project?.id || ""} onChange={(event) => { setProject(projects.find((item: Json) => item.id === Number(event.target.value)) || null); setMenuOpen(false); }}><option value="">{t("프로젝트 선택")}</option>{projects.map((item: Json) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
      <div className="mobile-list-actions">
        {!selectingChats && newChatMenu(() => setMenuOpen(false))}
        {selectingChats
          ? <button type="button" disabled={bulkDeleting} onClick={closeChatSelection}>{t("취소")}</button>
          : <><button type="button" className="chat-search-toggle" aria-label={t("대화 검색")} onClick={() => setSearchOpen(true)}><Search size={20} aria-hidden="true" /></button><ActionMenu className="mobile-list-more" label={t("목록 메뉴")} trigger={<Ellipsis size={20} aria-hidden="true" />}>
            {!!(chats as Json[]).length && <button type="button" onClick={() => setSelectingChats(true)}>{t("다중 선택")}</button>}
            {!!sessionBackups?.length && <button type="button" aria-pressed={showBackups} onClick={() => setShowBackups((open) => !open)}>{showBackups ? t("백업 목록 숨기기") : t("백업 목록 보기 ({count})", { count: sessionBackups.length })}</button>}
            <button type="button" onClick={() => { addProject(); setMenuOpen(false); }}>{t("프로젝트 추가")}</button>
            {project && !project.projectless && <><hr /><button type="button" className="danger" onClick={() => { void deleteProject(project); setMenuOpen(false); }}>{t("현재 프로젝트를 목록에서 삭제")}</button></>}
          </ActionMenu></>}
      </div>
      {sessionActionStatus && <span className="session-action-status">{sessionActionStatus}</span>}
      {selectingChats && <div className="chat-bulk-actions">
        <div><strong>{t("{count}개 선택", { count: selectedChatIds.length })}</strong><button type="button" disabled={bulkDeleting} onClick={toggleAllChats}>{allChatsSelected ? t("전체 해제") : unloadedChatCount ? t("불러온 채팅 선택") : t("전체 선택")}</button></div>
        <button type="button" className="danger" disabled={!selectedChatIds.length || bulkDeleting} onClick={() => void handleBulkDelete(false)}>{bulkDeleting ? t("처리 중…") : t("선택 삭제")}</button>
        <button type="button" className="danger" disabled={!selectedChatIds.length || bulkDeleting} onClick={() => void handleBulkDelete(true)}>{bulkDeleting ? t("처리 중…") : t("선택 백업 후 삭제")}</button>
      </div>}
      {renderActiveChatsGroup(true)}
      {chatGroups.map((group) => <div className="chat-group" key={group.key}>
        <button type="button" className="chat-group-head" aria-expanded={!collapsedGroups[group.key]} onClick={() => setCollapsedGroups((current) => ({ ...current, [group.key]: !current[group.key] }))}>
          <span className="chat-group-caret">{collapsedGroups[group.key] ? "▸" : "▾"}</span>
          <b>{group.label}</b>
          <span className="chat-group-count">{group.chats.length + (group.worktreePath ? 0 : unloadedChatCount)}</span>
        </button>
        {!collapsedGroups[group.key] && <>
          {group.worktreePath && <div className="chat-group-actions">{createTargets.map((target) => (
            <button key={target.key} title={t("새 {provider} 채팅", { provider: target.label })} disabled={groupBusy === `${target.provider}:${group.worktreePath}`} onClick={() => { void createChatInGroup(group, target.provider, target.accountId).then(() => setMenuOpen(false)); }}>+ {target.shortLabel}</button>
          ))}</div>}
          {!group.chats.length && <p className="chat-group-empty" title={group.worktreePath || ""}>{t("채팅 없는 작업공간입니다.")}</p>}
          {group.chats.map((chat: Json) => renderChatItem(chat, true))}
          {!group.worktreePath && <MoreChats remaining={unloadedChatCount} load={loadMoreChats} />}
        </>}
      </div>)}
      {showBackups && !!sessionBackups?.length && <h4>{t("백업")}</h4>}
      {showBackups && sessionBackups?.map((backup: Json) => <article className="backup-item" key={backup.id}><b>{backup.auto ? `${t("[자동]")} ` : ""}{backup.title}</b><span>{providerMeta(backup.provider).label} · {formatBackupTime(backup.backedUpAt)}</span><div className="backup-item-actions"><button disabled={backup.chatExists} onClick={() => void handleRestore(backup.id)}>{backup.chatExists ? t("복원됨") : t("복원")}</button><button className="danger" onClick={() => void handleDeleteBackup(backup.id)}>{t("삭제")}</button></div></article>)}
    </aside></>}
    {subagentOpen && user?.role === "admin" && project && selectedChat && <SubagentManager
      project={project}
      selectedChat={selectedChat}
      providers={providerList}
      chats={chats}
      setSelectedChat={setSelectedChat}
      refreshChats={refreshChats}
      interrupt={interrupt}
      stop={stop}
      startChat={startChat}
      approvals={pendingApprovals}
      decide={decide}
      onClose={() => setSubagentOpen(false)}
    />}
  </>;
}
