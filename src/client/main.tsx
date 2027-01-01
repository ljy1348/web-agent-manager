import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ScreenErrorBoundary } from "./components/ScreenErrorBoundary";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import "./workbench.css";
import { byRecentChat } from "./lib/chat-order";
import { chatActivity, needsAnswer } from "./lib/approvals";
import { canManage } from "../shared/computer-status";
import { isComputerAlertLink, isNotificationLink, isRemoteChatLink, WATCH_LINK } from "../shared/remote-chat-link";
import { AttentionPanel, type AttentionAlert, type AttentionRequest } from "./components/AttentionPanel";
import { continueElsewhere, type ContinueOptions, type ContinuePlace } from "./lib/continue-chat";
import { MAIN_COMPUTER, useOtherComputerChats, type ComputerChats, useProjectChatsElsewhere } from "./use-other-computer-chats";
import { useCatchUp } from "./use-catch-up";
import { CanAnswerApprovals } from "./components/ApprovalCard";
import { appendDispatchedOptimisticMessage, hasMessageGap, mergeMessages, nextOptimisticTargetCount, reconcileOptimisticMessages, replaceWithLatestMessages } from "./message-display";
import { clearLastViews } from "./lib/last-view";
import { requestChatDeletion } from "./lib/chat-bulk-delete";
import type { RestoredBackup } from "./lib/backup-restore";
import { api, apiOn, ApiError, AUTHENTICATION_REQUIRED_EVENT, getActiveFederationNode, setActiveFederationNode, setCsrfToken, setSecurityBlockHandler } from "./api";
import { Login } from "./components/Login";
import { AgentIntegrationNotice } from "./components/AgentIntegrationNotice";
import { CliAuthPanel } from "./components/CliAuthPanel";
import { ProjectDialog } from "./components/ProjectDialog";
import { BrandMark, brandMarkSlotStyle } from "./components/BrandMark";
import { RequiredUpdateScreen, useAppUpdate } from "./components/AppUpdate";
import { SecurityBlockDialog, type SecurityBlockRequest } from "./components/SecurityBlockDialog";
import { closeImageLightbox, ImageLightboxHost } from "./components/ImageLightbox";
import {
  CalendarClock, Files, FolderPlus, Gauge, GitPullRequest, Menu, MessageSquareText, Monitor, ScrollText, Settings2, Trash2, Wrench, X,
} from "lucide-react";
import { Overview } from "./features/overview/Overview";
import { ChatView, type ChatListState } from "./features/chat/ChatView";
import { FilesView } from "./features/files/FilesView";
import { InstructionsView } from "./features/instructions/InstructionsView";
import { GitView } from "./features/git/GitView";
import { ToolsView } from "./features/tools/ToolsView";
import { SchedulesView } from "./features/schedules/SchedulesView";
import { SettingsView } from "./features/settings/SettingsView";
import { ConnectedComputersView, type ComputerWorkspaceLaunch } from "./features/federation/ConnectedComputersView";
import type { ConnectedComputer } from "./features/federation/FederationSettingsCard";
import { notificationPermission, requestNotificationPermission, showNotification } from "./lib/notifications";
import { initClientLogging } from "./lib/logger";
import { createRefreshThrottle } from "./lib/refresh-throttle";
import { startSlowBlink } from "./lib/slow-blink";
import { effectiveChatViewMode } from "./lib/chat-view-mode";
import { useDialogHistory } from "./lib/dialog-history";
import { createClientUuid } from "./lib/client-uuid";
import { createWebSocketConnectionManager } from "./lib/websocket-connection-manager";
import { lookupChat, type ChatLookup } from "./lib/chat-lookup";
import { watchNetwork } from "./lib/network-change";
import type { ChatScrollState, Json, Tab } from "./types";
import type { CliQueueState } from "../shared/types";
import { WAM_PAGE_ID } from "../shared/phones";
import { t } from "./lib/i18n";

// 렌더 전에 콘솔 티·전역 오류 수집을 설치해 이후 모든 로그가 서버에도 남게 한다.
initClientLogging();
startSlowBlink();

// 데스크톱은 전체 탭을 그대로 노출하고, 모바일 하단은 자주 쓰는 화면만 남긴다.
const TABS: Tab[] = ["overview", "chat", "files", "instructions", "git", "schedules", "tools", "computers", "settings"];
const MOBILE_PRIMARY_TABS: Tab[] = ["overview", "chat", "files", "git"];
const MOBILE_MORE_TABS: Tab[] = ["instructions", "schedules", "tools", "computers", "settings"];
const TAB_LABELS: Record<Tab, string> = { overview: t("대시보드"), chat: t("채팅"), files: t("파일"), instructions: t("지침"), git: "GitHub", schedules: t("예약"), tools: t("도구"), computers: t("컴퓨터||탭"), settings: t("설정") };
const MOBILE_MORE_DESCRIPTIONS: Partial<Record<Tab, string>> = {
  instructions: t("프로젝트 규칙"),
  schedules: t("매일·매주·간격 자동 입력"),
  tools: t("명령·스킬·MCP"),
  computers: t("연결된 WAM 관리"),
  settings: t("알림·계정·운영"),
};
const TAB_ICONS: Record<Tab, typeof Gauge> = {
  overview: Gauge,
  chat: MessageSquareText,
  files: Files,
  instructions: ScrollText,
  git: GitPullRequest,
  schedules: CalendarClock,
  tools: Wrench,
  computers: Monitor,
  settings: Settings2,
};

interface NavigationLocation {
  nodeId: string | null;
  tab: Tab;
  chatId: number | null;
  projectId: number | null;
  filePath: string | null;
  // 메인 기준 화면으로 오기 전에 보던 다른 컴퓨터의 채팅. 주소가 아니라 방문 기록에 남긴다(#311).
  left?: NavigationLocation | null;
}

// 채팅과 요청에 붙이는 컴퓨터 이름. 이 화면을 내주는 서버는 어디서 보든 '메인'으로 적는다.
function computerLabel(nodeId: string | null, computers: ConnectedComputer[]): string {
  return nodeId === null ? MAIN_COMPUTER : computers.find((item) => item.id === nodeId)?.name || nodeId;
}

// 연결된 컴퓨터의 프로젝트를 읽는다. 답이 없으면 꺼진 것으로 본다.
function readComputerProjects(nodeId: string): Promise<{ projects: Json[]; defaultPath: string; online: boolean }> {
  return api(`/federation/nodes/${encodeURIComponent(nodeId)}/api/projects`)
    .then((data) => ({ projects: data.projects || [], defaultPath: data.defaultPath || "", online: true }), () => ({ projects: [], defaultPath: "", online: false }));
}

interface ComputerProjectGroup {
  nodeId: string | null;
  name: string;
  defaultPath: string;
  projects: Json[];
  online: boolean;
}

// 채팅 선택이 바뀌는 경로를 브라우저 콘솔에서 추적하기 위한 민감정보 없는 로그를 남긴다.
function logChatTrace(event: string, details: Record<string, unknown>): void {
  console.info("[web-agent-manager:chat]", event, { at: new Date().toISOString(), ...details });
}

// WAM이 만든 `/?node=컴퓨터&chat=번호` 링크에서 열 채팅을 읽는다. 다른 주소면 null이다(#251).
function computerChatFromLink(href: string | null | undefined): { nodeId: string; chatId: number } | null {
  const match = /^\/\?node=([^&]+)&chat=(\d{1,12})$/.exec(href ?? "");
  return match ? { nodeId: decodeURIComponent(match[1]), chatId: Number(match[2]) } : null;
}

// 주소창의 ?chat=번호 값을 읽어 특정 채팅으로 바로 들어갈 수 있게 한다.
function chatIdFromLocation(): number | null {
  const value = new URLSearchParams(window.location.search).get("chat");
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && !isNotificationLink(id) ? id : null;
}

// 꺼져 있던 앱을 연결된 컴퓨터나 컴퓨터 이상 알림으로 열었을 때 주소창에 들어온 번호를 읽는다(#155, #273).
function notificationLinkFromLocation(): number | null {
  const id = Number(new URLSearchParams(window.location.search).get("chat"));
  return isNotificationLink(id) ? id : null;
}

// 현재 URL의 탐색 상태를 복원하고 삭제되었거나 유효하지 않은 탭은 기본 화면으로 돌린다.
// 어느 컴퓨터의 채팅을 보다 왔든 늘 메인을 기준으로 보여주는 화면(#311)
const MAIN_TABS: ReadonlySet<Tab> = new Set<Tab>(["overview", "computers", "settings"]);

function navigationFromLocation(): NavigationLocation {
  const search = new URLSearchParams(window.location.search);
  const rawNode = search.get("node")?.trim() || "";
  const nodeId = rawNode || null;
  const requestedTab = search.get("tab");
  const chatId = chatIdFromLocation();
  const projectValue = Number(search.get("project"));
  const projectId = Number.isInteger(projectValue) && projectValue > 0 ? projectValue : null;
  const filePath = search.get("file");
  const inferredTab: Tab = chatId ? "chat" : filePath !== null ? "files" : window.matchMedia("(max-width: 700px)").matches ? "chat" : "overview";
  const tab = TABS.includes(requestedTab as Tab) ? requestedTab as Tab : inferredTab;
  if (nodeId && MAIN_TABS.has(tab)) return { nodeId: null, tab, chatId: null, projectId: null, filePath: null };
  return { nodeId, tab, chatId, projectId, filePath };
}

// 프로젝트 경로 표시에서 서버가 알려준 홈 디렉터리(defaultPath, 하드코딩 아님) 접두사를 지워 목록을 덜 장황하게 보여준다.
function shortProjectPath(projectPath: string, home: string): string {
  if (!home) return projectPath;
  if (projectPath === home) return ".";
  if (projectPath.startsWith(`${home}/`)) return projectPath.slice(home.length + 1);
  return projectPath;
}

// 프로젝트 선택 목록의 문구. '프로젝트 없음'의 폴더는 WAM이 만든 내부용이라 경로를 보이지 않는다(#104).
function projectOptionLabel(item: Json, home: string): string {
  return item.projectless ? item.name : `${item.name} · ${shortProjectPath(item.path, home)}`;
}

// 앱 내부 탐색 상태를 URL에 기록하고 사용자 탐색만 새 history 항목으로 추가한다.
function writeNavigation(location: NavigationLocation, mode: "push" | "replace"): void {
  const url = new URL(window.location.href); const before = url.href;
  if (location.nodeId) url.searchParams.set("node", location.nodeId);
  else url.searchParams.delete("node");
  url.searchParams.set("tab", location.tab);
  if (location.chatId) url.searchParams.set("chat", String(location.chatId));
  else url.searchParams.delete("chat");
  if (location.projectId) url.searchParams.set("project", String(location.projectId));
  else url.searchParams.delete("project");
  if (location.tab === "files" && location.filePath !== null) url.searchParams.set("file", location.filePath);
  else url.searchParams.delete("file");
  // 주소만 고쳐 쓸 때 열린 창의 표시를 지우면, 위 창을 닫을 때 아래 창까지 닫힌다(#273).
  const kept = mode === "replace" ? window.history.state : null;
  // 같은 주소를 다시 쓰지 않는다. 안드로이드 앱은 그때마다 페이지가 열린 것으로 보고 기기 등록을 되풀이한다(#379).
  if (kept?.webAgentManager && url.href === before && JSON.stringify(kept.left ?? null) === JSON.stringify(location.left ?? null)) return;
  window.history[mode === "push" ? "pushState" : "replaceState"]({ ...kept, webAgentManager: true, left: location.left ?? null }, "", `${url.pathname}${url.search}${url.hash}`);
}

declare global {
  interface Window {
    __webAgentManagerResume__?: () => void;
    // Android 앱이 알림을 눌렀을 때 페이지를 다시 불러오지 않고 채팅만 바꾸는 진입점(#151).
    __webAgentManagerOpenChat__?: (chatId: number) => void;
  }
}

// 서버 하트비트(realtime.ts) 주기보다 넉넉히 길게 잡아, 정상 상황에서 오탐으로 소켓을 갈아끼우지
// 않게 한다. 서버는 25초마다 ping을 보내므로 이 시간 동안 아무것도 안 왔다면 연결이 죽은 것이다.
const SOCKET_SILENCE_LIMIT_MS = 70_000;
const SOCKET_WATCHDOG_INTERVAL_MS = 10_000;
// 화면을 켜 둔 동안의 되풀이 요청을 줄이는 최소 간격(#248). 보고 있는 채팅의 메시지와 권한 요청에는 쓰지 않는다.
const CHAT_LIST_REFRESH_GAP_MS = 3_000;
const USAGE_REFRESH_GAP_MS = 30_000;
const CORE_REFRESH_GAP_MS = 5 * 60_000;
// 앱에 돌아온 뒤 실시간 연결이 다시 이어지기를 기다려 목록을 받는 시간
const MISSED_LISTS_WAIT_MS = 1_000;
const SOCKET_CONNECT_TIMEOUT_MS = 15_000;
const SOCKET_RECONNECT_DELAY_MS = 2_000;
// 열려 있다는 연결에 ping을 보내고 이만큼 아무것도 오지 않으면 죽은 것으로 본다(#378).
const SOCKET_PROBE_WAIT_MS = 3_000;
// 로그인 확인의 답이 이만큼 없으면 기다리지 않고 다시 잇는다. 회선이 바뀐 직후에는 답이 오지 않을 수 있다(#378).
const SOCKET_SESSION_CHECK_MS = 3_000;
// 이 화면의 번호. 다시 붙었을 때 서버가 앞의 연결을 바로 정리한다(#378).
const SCREEN_ID = createClientUuid();
// 채팅 목록을 한 번에 받는 묶음 크기(#199).
const CHAT_PAGE_SIZE = 100;

// 서버 하트비트가 끊긴 걸 감지해 좀비 소켓을 되살린다. 복귀 훅은 나갔다 들어올 때만 도는데,
// 앱을 켜둔 채 대기하다 NAT 타임아웃 등으로 close 없이 죽는 경우는 그 경로를 아예 타지 않아
// 그대로 방치됐다(#54). 백그라운드에서는 WebView가 타이머를 멈추고 소켓도 어차피 유지되지
// 않으므로, 화면이 보일 때만 판정한다(복귀 자체는 기존 복귀 훅이 처리한다).
function createSocketWatchdog(options: {
  silenceLimitMs: number;
  isVisible: () => boolean;
  getLastMessageAt: () => number;
  markChecked: () => void;
  onSilent: () => void;
  now?: () => number;
}): { check: () => void } {
  const now = options.now ?? ((): number => Date.now());
  return {
    check(): void {
      if (!options.isVisible()) return;
      if (now() - options.getLastMessageAt() < options.silenceLimitMs) return;
      // 교체를 걸었으면 다음 판정까지 시간을 주기 위해 기준 시각을 지금으로 미룬다.
      options.markChecked();
      options.onSilent();
    },
  };
}
// end createSocketWatchdog

// visibilitychange가 안 뜨는 Android WebView 복귀까지 재조회·소켓 교체를 한 경로로 처리한다.
function createForegroundResume(options: {
  refresh: () => void;
  recoverSocket: () => void;
}): { resume: () => void; handleVisibility: () => void; dispose: () => void } {
  // visibilitychange와 Android 훅이 잇달아 와도 연결 관리자의 recover가 한 번의 복구로 합친다.
  function resume(): void {
    options.refresh();
    options.recoverSocket();
  }
  function handleVisibility(): void {
    if (document.visibilityState !== "visible") return;
    resume();
  }
  window.__webAgentManagerResume__ = resume;
  return {
    resume,
    handleVisibility,
    dispose() {
      if (window.__webAgentManagerResume__ === resume) delete window.__webAgentManagerResume__;
    },
  };
}
// end createForegroundResume

// CLI가 받아 둔 글이 없는 상태. 같은 객체를 써서 불필요한 다시 그리기를 막는다.
// 채팅의 대화를 받지 못했을 때 다시 받기까지 기다리는 시간(#343)
const CHAT_LOAD_RETRY_MS = [1_000, 3_000, 6_000];
const EMPTY_CLI_QUEUE: CliQueueState = { items: [], canSendNow: false };

interface ComputerScreen {
  chats: Json[]; activeChats: Json[]; approvals: Json[]; providers: Json[]; providerCapabilities: Json[]; accounts: Json[]; defaultProjectPath: string; defaultWorkspacePath: string;
  usage: Json[]; system: Json; runtime: Json; slack: Json; ntfy: Json; deploymentSecurity: Json;
}

// 전체 관리 화면 상태와 실시간 갱신을 조정한다.
function App(): React.ReactElement {
  const initialNavigation = useRef<NavigationLocation>(navigationFromLocation());
  const coreLoadedAt = useRef(0);
  const [securityBlock, setSecurityBlock] = useState<SecurityBlockRequest | null>(null); const securityBlockResolveRef = useRef<((reauthenticated: boolean) => void) | null>(null);
  const [user, setUser] = useState<Json | null>(null); const [temporary, setTemporary] = useState(false); const [loading, setLoading] = useState(true); const [tab, setTab] = useState<Tab>(initialNavigation.current.tab);
  const [projects, setProjects] = useState<Json[]>([]); const [project, setProject] = useState<Json | null>(null); const [defaultProjectPath, setDefaultProjectPath] = useState(""); const [defaultWorkspacePath, setDefaultWorkspacePath] = useState(""); const [providers, setProviders] = useState<Json[]>([]); const [accounts, setAccounts] = useState<Json[]>([]); const [chats, setChats] = useState<Json[]>([]); const [allProjectActiveChats, setAllProjectActiveChats] = useState<Json[]>([]); const activeChatsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); const [chat, setChat] = useState<Json | null>(null); const [messages, setMessages] = useState<Json[]>([]); const [queuedPrompts, setQueuedPrompts] = useState<Json[]>([]); const [cliQueue, setCliQueue] = useState<CliQueueState>(EMPTY_CLI_QUEUE); const [promptSuggestion, setPromptSuggestion] = useState<string | null>(null); const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [targetChatId, setTargetChatId] = useState<number | null>(initialNavigation.current.chatId);
  const [usage, setUsage] = useState<Json[]>([]); const [system, setSystem] = useState<Json>({}); const [runtime, setRuntime] = useState<Json>({}); const [slack, setSlack] = useState<Json>({}); const [ntfy, setNtfy] = useState<Json>({}); const [approvals, setApprovals] = useState<Json[]>([]); const [sessionBackups, setSessionBackups] = useState<Json[]>([]); const [socket, setSocket] = useState<WebSocket | null>(null); const [error, setError] = useState("");
  const [providerCapabilities, setProviderCapabilities] = useState<Json[]>([]);
  const [deploymentSecurity, setDeploymentSecurity] = useState<Json>({ issues: [] });
  const [allComputers, setAllComputers] = useState<ConnectedComputer[]>([]);
  // 채팅과 파일을 여는 화면에는 관리할 수 있는 컴퓨터만 쓴다. 상태만 보는 컴퓨터는 컴퓨터 탭과 설정에만 나온다(#275).
  const connectedComputers = useMemo(() => allComputers.filter(canManage), [allComputers]);
  // 이상 알림을 눌러 들어와 상세 창을 펼칠 컴퓨터(#273)
  const [focusedComputer, setFocusedComputer] = useState<string | null>(null);
  const [focusedWatch, setFocusedWatch] = useState<{ nodeId: string | null } | null>(null);
  const clearFocusedComputer = (): void => setFocusedComputer(null);
  const [computersLoaded, setComputersLoaded] = useState(false);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(() => {
    const initial = initialNavigation.current.nodeId;
    setActiveFederationNode(initial);
    return initial;
  });
  const [localProjectsSnapshot, setLocalProjectsSnapshot] = useState<{ projects: Json[]; defaultPath: string }>({ projects: [], defaultPath: "" });
  const [remoteProjectsByNode, setRemoteProjectsByNode] = useState<Record<string, { projects: Json[]; defaultPath: string; online: boolean }>>({});
  const [showProjectDialog, setShowProjectDialog] = useState(false);
  const [showCliAuth, setShowCliAuth] = useState(false);
  const [cliAuthPending, setCliAuthPending] = useState(false);
  const [showMobileMore, setShowMobileMore] = useState(false);
  const [showAttention, setShowAttention] = useState(false);
  const dismissAttention = useDialogHistory(showAttention, () => setShowAttention(false), "attention");
  const dismissMobileMore = useDialogHistory(showMobileMore, () => setShowMobileMore(false), "mobile-more");
  const [fileTarget, setFileTarget] = useState<{ projectId: number; path: string; line?: number | null; requestId: number } | null>(
    initialNavigation.current.projectId && initialNavigation.current.filePath !== null
      ? { projectId: initialNavigation.current.projectId, path: initialNavigation.current.filePath, requestId: Date.now() }
      : null,
  );
  // 파일 미리보기의 줄 링크로 채팅을 열었을 때, 그 채팅 입력창에 채워 넣을 참조 텍스트.
  // ChatView가 이 값이 바뀔 때마다 자기 입력창 상태에 한 번만 반영한다(요청 ID로 중복 적용 방지).
  const [composerPrefill, setComposerPrefill] = useState<{ requestId: number; text: string } | null>(null);
  // ChatView는 다른 앱 탭으로 이동하면 언마운트된다. 입력 원문을 DB/localStorage에 영구 저장하지 않고
  // 현재 로그인 세션의 App 메모리에 채팅별로 보존해 탭·채팅 왕복에서만 복원한다.
  // 채팅 번호는 컴퓨터마다 따로라 컴퓨터까지 함께 구분한다(#308).
  const [composerDrafts, setComposerDrafts] = useState<Record<string, string>>({});
  function setComposerDraft(key: string, value: string | ((current: string) => string)): void {
    setComposerDrafts((current) => {
      const nextValue = typeof value === "function" ? value(current[key] ?? "") : value;
      if (nextValue === (current[key] ?? "")) return current;
      if (!nextValue) {
        const next = { ...current };
        delete next[key];
        return next;
      }
      return { ...current, [key]: nextValue };
    });
  }
  // 브라우저 알림 권한 상태. 탭을 새로고침하거나 다른 곳에서 권한을 바꿀 수 있어 마운트 시 한 번 읽어둔다.
  const [notifPermission, setNotifPermission] = useState<NotificationPermission>(() => notificationPermission());
  // ChatView는 tab이 바뀌면 언마운트되므로, 그 안의 useRef(사용자 스크롤 여부·이전 위치)로는 탭을 벗어났다
  // 돌아올 때 상태가 초기화되어 "채팅이 바뀐 것"으로 오인해 정렬이 처음부터 재실행되고 자동 로드가
  // 재발동하는 문제가 있었다. App은 언마운트되지 않으므로 여기서 들고 있다가 그대로 넘겨준다.
  const chatScrollStateRef = useRef<ChatScrollState>({ userScrolled: false, prevChatId: null, scrollTop: 0 });
  // WS chat_queue_updated와 send-now HTTP 응답이 같은 큐 항목을 중복 전달할 때 낙관적 말풍선을 두 번 추가하지 않도록 기록한다.
  const dispatchedQueueIdsRef = useRef<Map<number, Set<string>>>(new Map());
  const chatRef = useRef(chat);
  chatRef.current = chat;
  // 검색에서 고른 글. 그 채팅의 메시지를 불러올 때 글 주변부터 받는다(#162).
  const focusTargetRef = useRef<{ chatId: number; messageId: string } | null>(null);
  const [messageFocus, setMessageFocus] = useState<{ chatId: number; messageId: string; nonce: number } | null>(null);
  // 지금 화면이 과거 구간이라 뒤에 더 있는 채팅. 이 동안에는 새 답변을 이어 붙이지 않아 사이가 비지 않게 한다.
  const [newerChatId, setNewerChatId] = useState<number | null>(null);
  const newerChatIdRef = useRef<number | null>(null);
  function markNewer(chatId: number | null): void { newerChatIdRef.current = chatId; setNewerChatId(chatId); }
  const messagesRef = useRef<Json[]>([]);
  messagesRef.current = messages;
  // 연 채팅의 대화를 받는 중인지, 받지 못했는지. 빈 화면의 이유를 보이고 다시 받는 데 쓴다(#343).
  const [chatLoad, setChatLoad] = useState<"loading" | "ready" | "failed">("loading");
  // 화면을 비울 때마다 커진다. 같은 채팅을 다시 열어도 비운 뒤에는 반드시 새로 받게 한다.
  const [emptied, setEmptied] = useState(0);
  // 지금 담긴 글이 어느 채팅의 것인지
  const messagesOwnerRef = useRef("");
  // 보던 대화를 비운다.
  function clearMessages(): void { setMessages([]); setHasMoreMessages(false); setChatLoad("loading"); setEmptied((current) => current + 1); }
  const { catchUp, begin: beginCatchUp, finish: finishCatchUp, fail: failCatchUp, clear: clearCatchUp } = useCatchUp(chat?.id ?? null);
  const projectRef = useRef(project);
  projectRef.current = project;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  // 보고 있는 채팅이 없을 때 그 까닭. 여는 중, 채팅이 없음, 받지 못함을 화면에서 가른다(#377).
  const [chatPick, setChatPick] = useState<"loading" | "empty" | "failed">("loading");
  const targetChatIdRef = useRef(targetChatId);
  targetChatIdRef.current = targetChatId;
  const userRef = useRef(user);
  userRef.current = user;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const fileTargetRef = useRef(fileTarget);
  fileTargetRef.current = fileTarget;
  const activeNodeIdRef = useRef<string | null>(activeNodeId);
  activeNodeIdRef.current = activeNodeId;
  const pendingProjectIdRef = useRef<number | null>(initialNavigation.current.projectId);
  const projectSwitchRef = useRef(0);
  const selectionVersionRef = useRef(0);
  const chatListRequestRef = useRef(0);
  // 지금 프로젝트에서 최근 채팅을 몇 개까지 받을지와 전체 개수(#199). 전체 개수를 모르는 이전 버전의 컴퓨터는 모두 보내 준다.
  const chatWindowRef = useRef({ key: "", limit: CHAT_PAGE_SIZE });
  const [chatTotal, setChatTotal] = useState(0);
  const lastSessionSaveVersionRef = useRef(0);
  const lastSessionSaveQueueRef = useRef<Promise<void>>(Promise.resolve());

  // 비동기 갱신에서도 즉시 같은 값을 보도록 채팅 타깃 state와 ref를 함께 바꾼다.
  function setPendingChatTarget(chatId: number | null): void {
    targetChatIdRef.current = chatId;
    setTargetChatId(chatId);
  }

  // 세션이 서버에서 무효라고 확인된 순간 현재 계정의 메모리 상태를 지우고 Login을 렌더링한다.
  // URL은 유지해 다시 로그인한 뒤 원래 작업 위치를 복원할 수 있게 한다.
  function requireLogin(): void {
    closeSecurityBlock(false);
    closeImageLightbox();
    selectionVersionRef.current += 1;
    chatListRequestRef.current += 1;
    setCsrfToken("");
    setTemporary(false);
    setComposerDrafts({});
    setComposerPrefill(null);
    setProjects([]);
    projectRef.current = null;
    setProject(null);
    setChats([]);
    setAllProjectActiveChats([]);
    chatRef.current = null;
    setChat(null);
    clearMessages();
    setAccounts([]);
    setAllComputers([]);
    setComputersLoaded(false);
    setActiveFederationNode(null);
    activeNodeIdRef.current = null;
    setActiveNodeId(null);
    setLocalProjectsSnapshot({ projects: [], defaultPath: "" });
    setRemoteProjectsByNode({});
    setApprovals([]);
    setSessionBackups([]);
    setSocket(null);
    setShowProjectDialog(false);
    setShowCliAuth(false);
    setShowMobileMore(false);
    setError("");
    clearLastViews();
    screensRef.current.clear();
    setUser(null);
  }

  // 상태를 조회하다 알게 된 권한을 컴퓨터 목록에 바로 반영한다. 화면마다 다른 권한을 보이지 않게 목록은 하나만 둔다(#275).
  function updateAccess(computers: Array<Pick<ConnectedComputer, "id" | "access">>): void {
    const known = new Map(computers.map(({ id, access }) => [id, access]));
    setAllComputers((current) => current.some((node) => known.has(node.id) && canManage(node) !== canManage({ access: known.get(node.id) })) ? current.map((node) => known.has(node.id) ? { ...node, access: known.get(node.id) } : node) : current);
  }

  async function refreshConnectedComputers(): Promise<void> {
    const data = await api("/federation/nodes");
    setAllComputers(data.nodes || []);
    setComputersLoaded(true);
  }
  useEffect(() => {
    if (loading) return;
    if (user?.role !== "admin" || temporary) {
      setAllComputers([]);
      setComputersLoaded(false);
      if (activeNodeIdRef.current !== null) {
        setActiveFederationNode(null);
        activeNodeIdRef.current = null;
        setActiveNodeId(null);
      }
      return;
    }
    // 목록을 받지 못한 것을 연결이 지워진 것으로 보면 보던 컴퓨터의 채팅으로 돌아갈 수 없다(#308).
    void refreshConnectedComputers().catch(() => undefined);
  }, [loading, user?.id, user?.role, temporary]);

  // URL의 ?node=...가 연결 해제되었거나 존재하지 않으면 이 컴퓨터로 안전하게 되돌린다.
  useEffect(() => {
    if (!computersLoaded || !activeNodeId) return;
    if (!connectedComputers.some((node) => node.id === activeNodeId)) {
      // 열 수 없는 주소를 기록에 남기면 뒤로 갈 때마다 다시 거친다(#308).
      selectComputer(null, { tab: tabRef.current === "computers" ? "chat" : tabRef.current }, null, "replace");
    }
  }, [computersLoaded, connectedComputers, activeNodeId]);

  // 연결된 컴퓨터가 있으면 통합 프로젝트 선택기에 표시할 로컬+원격 프로젝트 목록을 백그라운드로 모은다.
  useEffect(() => {
    if (user?.role !== "admin" || temporary || !connectedComputers.length) {
      setRemoteProjectsByNode({});
      return;
    }
    let cancelled = false;
    function loadAllComputerProjects(): void {
      if (activeNodeIdRef.current !== null) {
        void fetch("/api/projects").then((res) => res.ok ? res.json() : null).then((data) => {
          if (!cancelled && data) setLocalProjectsSnapshot({ projects: data.projects || [], defaultPath: data.defaultPath || "" });
        }).catch(() => undefined);
      }
      // 꺼진 컴퓨터는 답이 10초 넘게 걸리므로 기다리지 않고 답이 온 컴퓨터부터 채운다(#188).
      for (const node of connectedComputers) {
        void readComputerProjects(node.id).then((entry) => { if (!cancelled) setRemoteProjectsByNode((current) => ({ ...current, [node.id]: entry })); });
      }
    }
    loadAllComputerProjects();
    return () => { cancelled = true; };
  }, [user?.id, user?.role, temporary, connectedComputers.map((node) => node.id).join(","), activeNodeId]);

  // 컴퓨터마다 마지막으로 연 채팅. 고른 채팅이 없어지면 여기로 돌아간다(#377).
  const lastChatRef = useRef(new Map<string | null, number>());
  if (chat) lastChatRef.current.set(activeNodeId, chat.id);

  // 현재 선택 ref를 기준으로 URL 상태를 추가하거나 교체한다.
  function syncNavigation(mode: "push" | "replace", overrides: Partial<NavigationLocation> = {}): void {
    const nextNodeId = overrides.nodeId !== undefined ? overrides.nodeId : activeNodeIdRef.current;
    const nextTab = overrides.tab ?? tabRef.current;
    const nextFilePath = overrides.filePath !== undefined
      ? overrides.filePath
      : nextTab === "files" ? fileTargetRef.current?.path ?? "" : null;
    writeNavigation({
      nodeId: nextNodeId,
      tab: nextTab,
      chatId: overrides.chatId !== undefined ? overrides.chatId : chatRef.current?.id ?? null,
      projectId: overrides.projectId !== undefined ? overrides.projectId : projectRef.current?.id ?? null,
      filePath: nextFilePath,
      left: MAIN_TABS.has(nextTab) ? leftWorkRef.current : null,
    }, mode);
  }

  // 앞 컴퓨터의 상태가 새 컴퓨터의 것으로 보이지 않게 비운다(#308, #311).
  // 화면의 값을 그 컴퓨터에서 마지막으로 본 값으로 바꾼다. 비웠다가 다시 받으면 화면 전체가 새로고침된 것처럼 보인다(#324).
  // 값은 컴퓨터마다 따로 기억하므로 앞 컴퓨터의 요청이나 한도가 새 컴퓨터의 것으로 보이지 않는다(#308).
  function moveToComputer(nodeId: string | null, projectId: number | null): void {
    const leaving = activeNodeIdRef.current; const now = screenNowRef.current;
    screensRef.current.set(leaving, now);
    rememberChats(leaving, { chats: now.activeChats, pending: now.approvals.filter(needsAnswer) });
    const saved = screensRef.current.get(nodeId); const seen = seenOnComputersRef.current(nodeId);
    setActiveFederationNode(nodeId);
    activeNodeIdRef.current = nodeId;
    setActiveNodeId(nodeId);
    pendingProjectIdRef.current = projectId;
    projectRef.current = null;
    setProject(null);
    setProjects(seen.projects);
    setChats([]);
    setAllProjectActiveChats(seen.active?.chats ?? saved?.activeChats ?? []);
    setApprovals(seen.active?.pending ?? saved?.approvals ?? []);
    if (saved?.providers.length) { setProviders(saved.providers); setProviderCapabilities(saved.providerCapabilities); setAccounts(saved.accounts); }
    if (saved?.defaultProjectPath) { setDefaultProjectPath(saved.defaultProjectPath); setDefaultWorkspacePath(saved.defaultWorkspacePath); }
    setUsage(saved?.usage ?? []);
    setSystem(saved?.system ?? {});
    setRuntime(saved?.runtime ?? {});
    setSlack(saved?.slack ?? {});
    setNtfy(saved?.ntfy ?? {});
    setDeploymentSecurity(saved?.deploymentSecurity ?? { issues: [] });
    setSessionBackups([]);
    chatRef.current = null;
    setChat(null);
    clearMessages();
  }
  // 옮겨 간 컴퓨터의 프로젝트를 고르고, 이미 받아 둔 그 프로젝트의 채팅을 먼저 보여준다. 최신 목록은 뒤이어 받는다.
  function showSeenProject(nodeId: string | null, next: Json): void {
    // 새로 받은 값이 뒤에 와서 예전에 보던 값을 덮는다.
    const known = new Map([...(screensRef.current.get(nodeId)?.chats ?? []), ...seenOnComputersRef.current(nodeId).chats].filter((item) => item.project_id === next.id).map((item) => [item.id, item]));
    projectRef.current = next;
    setProject(next);
    setChats([...known.values()].sort(byRecentChat));
  }
  // 컴퓨터마다 마지막으로 보던 화면의 값.
  const screensRef = useRef(new Map<string | null, ComputerScreen>());
  const screenNowRef = useRef<ComputerScreen>(null as never);
  screenNowRef.current = { chats, activeChats: allProjectActiveChats, approvals, providers, providerCapabilities, accounts, defaultProjectPath, defaultWorkspacePath, usage, system, runtime, slack, ntfy, deploymentSecurity };
  // 옆 목록의 스크롤과 접은 묶음. 컴퓨터를 옮기면 채팅 화면이 새로 만들어지므로 여기서 들고 있는다(#324).
  const chatListStateRef = useRef<ChatListState>({ scrollTop: 0, collapsed: {} });
  // 메인 기준 화면으로 오기 전에 보던 다른 컴퓨터의 채팅. 그 사이 다른 것을 열면 잊는다(#311).
  const leftWorkRef = useRef<NavigationLocation | null>(MAIN_TABS.has(initialNavigation.current.tab) ? window.history.state?.left ?? null : null);
  // 주소를 바꾸고 그 주소의 화면을 연다.
  function showLocation(location: NavigationLocation): void {
    writeNavigation(location, "push");
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
  // 활성 워크스페이스 컴퓨터를 전환하고 원격·로컬 상태를 깨끗이 교체한다.
  function selectComputer(nextNodeId: string | null, options: ComputerWorkspaceLaunch = {}, left: NavigationLocation | null = null, mode: "push" | "replace" = "push"): void {
    const normalized = nextNodeId && nextNodeId.trim() ? nextNodeId.trim() : null;
    const currentNodeId = activeNodeIdRef.current;
    const wantedTab: Tab = options.tab ?? (tabRef.current === "computers" ? "chat" : tabRef.current);
    const nextTab: Tab = normalized !== null && MAIN_TABS.has(wantedTab) ? "chat" : wantedTab;
    leftWorkRef.current = left;
    if (normalized === currentNodeId) {
      if (options.projectId) {
        const matched = projects.find((item) => item.id === options.projectId) || null;
        if (matched) selectProject(matched);
      }
      if (tabRef.current !== nextTab) selectTab(nextTab);
      if (options.openProjectDialog) setShowProjectDialog(true);
      return;
    }
    moveToComputer(normalized, options.projectId ?? null);
    const nextProject = options.projectId ? seenOnComputersRef.current(normalized).projects.find((item) => item.id === options.projectId) : null;
    if (nextProject) showSeenProject(normalized, nextProject);
    selectionVersionRef.current += 1;
    projectSwitchRef.current += 1;
    fileTargetRef.current = null;
    setComposerPrefill(null);
    setFileTarget(null);
    setError("");
    setPendingChatTarget(null);
    tabRef.current = nextTab;
    setTab(nextTab);
    if (options.openProjectDialog) setShowProjectDialog(true);
    syncNavigation(mode, { nodeId: normalized, tab: nextTab, projectId: options.projectId ?? null, chatId: null, filePath: null });
  }

  // 통합 프로젝트 선택기에서 어느 컴퓨터의 프로젝트든 바로 열어 전환한다.
  function selectComputerProject(targetNodeId: string | null, targetProjectId: number): void {
    if (targetNodeId === activeNodeIdRef.current) {
      const matched = projects.find((item) => item.id === targetProjectId) || null;
      selectProject(matched);
      return;
    }
    selectComputer(targetNodeId, {
      projectId: targetProjectId,
    });
  }

  // 사용자가 탭을 누르면 현재 채팅·프로젝트를 유지한 새 브라우저 history 항목을 만든다.
  // 메인 기준 화면으로 가면 메인으로 돌아오고, 채팅 쪽으로 다시 오면 보던 컴퓨터의 채팅을 그대로 연다(#311).
  function selectTab(nextTab: Tab): void {
    if (tabRef.current === nextTab) return;
    if (MAIN_TABS.has(nextTab) && activeNodeIdRef.current !== null) {
      const left: NavigationLocation = { nodeId: activeNodeIdRef.current, tab: tabRef.current, chatId: chatRef.current?.id ?? targetChatIdRef.current, projectId: projectRef.current?.id ?? null, filePath: fileTargetRef.current?.path ?? null };
      return selectComputer(null, { tab: nextTab }, left);
    }
    // 그 사이 연결을 지운 컴퓨터의 채팅은 다시 열지 않는다(#308).
    if (computersLoaded && leftWorkRef.current?.nodeId && !connectedComputers.some((node) => node.id === leftWorkRef.current?.nodeId)) leftWorkRef.current = null;
    const left = leftWorkRef.current;
    if (left && !MAIN_TABS.has(nextTab)) return showLocation({ ...left, tab: nextTab, filePath: nextTab === "files" ? left.filePath ?? "" : null });
    tabRef.current = nextTab;
    setTab(nextTab);
    syncNavigation("push", { tab: nextTab, filePath: nextTab === "files" ? fileTargetRef.current?.path ?? "" : null });
  }

  // 프로젝트 기본 경로를 포함한 핵심 화면 데이터를 한 번에 다시 불러온다.
  async function loadCore(): Promise<void> {
    const requestNodeId = activeNodeIdRef.current;
    const projectSwitchVersion = projectSwitchRef.current;
    const selectionVersion = selectionVersionRef.current;
    const wantedChatId = targetChatIdRef.current;
    const preferredChatId = wantedChatId ?? (requestNodeId === null && !chatRef.current ? Number(userRef.current?.last_chat_id || 0) || null : null);
    logChatTrace("loadCore:start", { nodeId: requestNodeId, preferredChatId, currentChatId: chatRef.current?.id ?? null, targetChatId: targetChatIdRef.current, selectionVersion, userLastChatId: userRef.current?.last_chat_id ?? null });
    if (!projectRef.current) setChatPick("loading");
    // 채팅을 여는 데 필요 없는 정보는 함께 요청하되 기다리지 않는다. 휴대폰에서는 이 대기만 1초였다(#190).
    const secondary = Promise.all([
      api("/usage"),
      api("/system"),
      api("/runtime"),
      api("/slack").catch(() => ({})),
      api("/ntfy").catch(() => ({})),
      api("/approvals"),
      api("/security/deployment").catch(() => ({ issues: [] })),
    ]);
    secondary.catch(() => undefined);
    const [providerData, capabilityData, projectData, preferredChat] = await Promise.all([
      api("/providers"),
      api("/providers/capabilities").catch(() => ({ providers: [] })),
      api("/projects"),
      preferredChatId ? lookupChat(preferredChatId) : Promise.resolve(null),
    ]);
    if (activeNodeIdRef.current !== requestNodeId) return;
    const projectList = projectData.projects || [];
    if (requestNodeId === null) {
      setLocalProjectsSnapshot({ projects: projectList, defaultPath: projectData.defaultPath || "" });
    } else {
      setRemoteProjectsByNode((current) => ({ ...current, [requestNodeId]: { projects: projectList, defaultPath: projectData.defaultPath || "", online: true } }));
    }
    refreshActiveChats();
    if (projectData.defaultPath) setDefaultProjectPath(projectData.defaultPath);
    if (projectData.defaultWorkspacePath) setDefaultWorkspacePath(projectData.defaultWorkspacePath);
    const pendingProjectId = pendingProjectIdRef.current;
    const foundChat = preferredChat?.state === "found" ? preferredChat.chat : null;
    // 그 사이 다른 것을 고르지 않았을 때만 찾은 채팅을 연다.
    const untouched = projectSwitchRef.current === projectSwitchVersion && selectionVersionRef.current === selectionVersion;
    const openable = untouched && !chatRef.current && targetChatIdRef.current === wantedChatId;
    const preferredProjectId = (
      (wantedChatId !== null && openable ? foundChat?.project_id : null)
      ?? pendingProjectId
      ?? foundChat?.project_id
      ?? (requestNodeId === null ? Number(userRef.current?.last_project_id || 0) : 0)
    ) || null;
    const preferredProject = projectList.find((item: Json) => item.id === preferredProjectId) || null;
    if (pendingProjectId !== null && preferredProject) pendingProjectIdRef.current = null;
    setProviders(providerData.providers || []);
    setProviderCapabilities(capabilityData.providers || []);
    // 계정 목록은 관리자 전용 API라 일반 사용자에게는 비워둔다(계정 선택 UI 자체가 나타나지 않는다).
    if (userRef.current?.role === "admin") void api("/agent-accounts").then((data) => { if (activeNodeIdRef.current === requestNodeId) setAccounts(data.accounts || []); }).catch(() => undefined);
    setProjects(projectList);
    if (!projectList.length) setChatPick("empty");
    const shown = projectRef.current && projectList.some((item: Json) => item.id === projectRef.current?.id) ? projectRef.current : null;
    // 주소의 프로젝트나 열려던 채팅의 프로젝트로 맞춘다. 채팅이 이미 열려 있으면 보던 프로젝트를 그대로 둔다(#102).
    const follow = preferredProject && (pendingProjectId !== null || (wantedChatId !== null && openable && foundChat));
    const nextProject: Json | null = shown && (!untouched || !follow) ? shown : preferredProject || projectList[0] || null;
    projectRef.current = nextProject;
    projectsRef.current = projectList;
    setProject(nextProject);
    // URL은 최초 state와 popstate에서만 입력으로 읽는다. 이후 replaceState로 갱신된 URL을 매 실시간
    // 새로고침마다 다시 타깃으로 해석하면, 클릭 직전에 시작된 요청이 과거 채팅을 되살릴 수 있다.
    // 주소로 연 채팅도 바로 연다. 맡긴 채팅은 목록에 없어 목록에서만 찾으면 다른 채팅이 열린다(#251).
    if (openable && preferredChat) {
      logChatTrace("loadCore:preferred", { preferredChatId, state: preferredChat.state, selectionVersion });
      if (preferredChat.state === "failed") {
        // 받지 못한 것이면 다른 채팅으로 바꾸지 않고 그 채팅을 다시 열 수 있게 둔다(#377).
        setPendingChatTarget(preferredChatId);
        setChatPick("failed");
      } else {
        // 채팅 목록을 기다리지 않고 바로 열어 내용을 함께 받는다(#190). 지워졌거나 볼 수 없는 프로젝트의 채팅이면 목록에서 고르게 한다.
        setPendingChatTarget(null);
        if (foundChat && nextProject?.id === foundChat.project_id) {
          chatRef.current = foundChat;
          setChat(foundChat);
        }
      }
    }
    const [usageData, systemData, runtimeData, slackData, ntfyData, approvalData, securityData] = await secondary;
    if (activeNodeIdRef.current !== requestNodeId) return;
    coreLoadedAt.current = Date.now();
    setDeploymentSecurity(securityData);
    setUsage(usageData.usage); setSystem(systemData); setRuntime(runtimeData); setSlack(slackData); setNtfy(ntfyData); setApprovals(approvalData.approvals);
  }
  // 권한 요청과 사용량을 다시 받는다. 그 사이 컴퓨터를 바꿨으면 앞 컴퓨터의 답은 버린다(#308).
  function refreshApprovals(): void {
    const nodeId = activeNodeIdRef.current;
    void api("/approvals").then((data) => { if (activeNodeIdRef.current === nodeId) setApprovals(data.approvals || []); }).catch(() => undefined);
  }
  function refreshUsage(): void {
    const nodeId = activeNodeIdRef.current;
    void api("/usage").then((data) => { if (activeNodeIdRef.current === nodeId) setUsage(data.usage || []); }).catch(() => undefined);
  }
  // 떠 있는 차단 안내창을 닫고 기다리던 요청에 재인증 여부를 알린다.
  function closeSecurityBlock(reauthenticated: boolean): void {
    const resolve = securityBlockResolveRef.current;
    securityBlockResolveRef.current = null;
    setSecurityBlock(null);
    resolve?.(reauthenticated);
  }
  useEffect(() => {
    // 새 차단이 오면 이전 안내창을 대체하되, 기다리던 요청은 재인증 실패로 끝내 멈춘 채 남지 않게 한다.
    setSecurityBlockHandler((reason, message) => new Promise<boolean>((resolve) => {
      securityBlockResolveRef.current?.(false);
      securityBlockResolveRef.current = resolve;
      setSecurityBlock({ reason, message });
    }));
    return () => setSecurityBlockHandler(null);
  }, []);
  useEffect(() => {
    window.addEventListener(AUTHENTICATION_REQUIRED_EVENT, requireLogin);
    return () => window.removeEventListener(AUTHENTICATION_REQUIRED_EVENT, requireLogin);
  }, []);
  useEffect(() => { fetch("/api/auth/me").then(async (response) => { if (!response.ok) return; const data = await response.json(); setCsrfToken(data.csrfToken); setUser(data.user); setTemporary(!!data.temporary); }).finally(() => setLoading(false)); }, []);
  // 현재 선택된 채팅의 최신 메시지를 다시 읽어온다. 과거 구간과 작업 중 큐에 넣은 낙관적 입력을
  // 유지하되, JSONL에 실제 user 메시지가 새로 확인된 입력만 하나씩 확정해 중복을 제거한다.
  // 되감기(replace: true)처럼 기록 자체가 축소된 경우에는 기존 메시지와 합치지 않고 그대로 교체한다.
  async function refetchCurrentMessages(options: { replace?: boolean } = {}): Promise<void> {
    const requestChatId = chatRef.current?.id;
    const requestNodeId = activeNodeIdRef.current;
    const selectionVersion = selectionVersionRef.current;
    if (!requestChatId) return;
    let data = await api(`/chats/${requestChatId}/messages`);
    // 뒤로 가 있던 동안 한 페이지보다 많이 쌓였으면 서버가 주는 최대 크기로 다시 받아 빈 구간을 메운다(#128).
    if (!options.replace && newerChatIdRef.current !== requestChatId && data.hasMore && hasMessageGap(messagesRef.current, data.messages)) data = await api(`/chats/${requestChatId}/messages?limit=200`);
    if (chatRef.current?.id !== requestChatId || activeNodeIdRef.current !== requestNodeId || selectionVersionRef.current !== selectionVersion) {
      logChatTrace("messages:discard-stale", { requestChatId, currentChatId: chatRef.current?.id ?? null, selectionVersion });
      return;
    }
    if (options.replace) {
      setMessages(data.messages);
      setHasMoreMessages(Boolean(data.hasMore));
      markNewer(null);
    } else if (newerChatIdRef.current !== requestChatId) {
      setMessages((current: Json[]) => (hasMessageGap(current, data.messages) ? replaceWithLatestMessages : reconcileOptimisticMessages)(current, data.messages));
      setHasMoreMessages((current: boolean) => current || data.hasMore);
    }
    setChatLoad("ready");
    finishCatchUp(requestChatId, data.messages);
    if (Array.isArray(data.queuedPrompts)) setQueuedPrompts(data.queuedPrompts);
    setCliQueue(data.cliQueue ?? EMPTY_CLI_QUEUE);
  }
  // "작업중" 여부는 서버가 채팅별로 DB에 영속화해 관리한다(core/chat-busy.ts) — 클라이언트는 그 값을
  // 그대로 표시만 한다. 예전엔 웹소켓 chat_busy 이벤트만으로 별도 Set을 관리했는데, 모바일에서
  // 백그라운드로 갔다 온 사이 이벤트를 놓치면 영영 안 풀리거나, 메시지 내용만으로 완료 여부를
  // 추측하다 보니(새 프롬프트를 보내고 아직 아무 것도 기록되기 전과 실제로 끝난 뒤를 구분 못 함)
  // 자꾸 오판이 났다. /chats 목록을 다시 불러오기만 하면 항상 정확한 현재 상태로 재동기화된다.
  // 프로젝트와 상관없이 실행 중인 채팅 목록(#100). 실시간 이벤트가 몰려도 요청 하나로 묶는다.
  function refreshActiveChats(): void {
    if (activeChatsTimerRef.current) clearTimeout(activeChatsTimerRef.current);
    activeChatsTimerRef.current = setTimeout(() => {
      activeChatsTimerRef.current = null;
      const requestNodeId = activeNodeIdRef.current;
      void api("/chats?scope=active").then((data) => {
        if (activeNodeIdRef.current !== requestNodeId) return;
        setAllProjectActiveChats(data.chats || []);
      }).catch(() => undefined);
    }, 400);
  }
  async function refetchChats(): Promise<void> {
    const requestId = ++chatListRequestRef.current;
    if (!projectRef.current?.id) return;
    // 열려는 채팅이 따로 있으면 그 채팅을 확인한 결과가 안내를 정한다.
    const report = (state: "loading" | "empty" | "failed"): void => { if (chatListRequestRef.current === requestId && !chatRef.current && targetChatIdRef.current === null) setChatPick(state); };
    report("loading");
    try { if (await loadChats(requestId)) report("empty"); }
    catch (caught) { report("failed"); throw caught; }
  }
  // 이 프로젝트의 채팅 목록을 받고, 보고 있는 채팅이 없으면 하나를 연다. 그 사이 다른 곳으로 옮겨 버린 목록이면 false다.
  async function loadChats(requestId: number): Promise<boolean> {
    const requestProjectId = projectRef.current?.id;
    const requestNodeId = activeNodeIdRef.current;
    if (!requestProjectId) return false;
    const windowKey = `${requestNodeId ?? ""}:${requestProjectId}`;
    if (chatWindowRef.current.key !== windowKey) chatWindowRef.current = { key: windowKey, limit: CHAT_PAGE_SIZE };
    // 보고 있거나 열려는 채팅은 오래됐어도 목록에 함께 받는다.
    const lastChatId = chatRef.current ? null : lastChatRef.current.get(requestNodeId);
    const include = [...new Set([chatRef.current?.id, targetChatIdRef.current, lastChatId].filter(Boolean))].join(",");
    const data = await api(`/chats?projectId=${requestProjectId}&limit=${chatWindowRef.current.limit}${include ? `&include=${include}` : ""}`);
    if (projectRef.current?.id !== requestProjectId || activeNodeIdRef.current !== requestNodeId || chatListRequestRef.current !== requestId) {
      logChatTrace("refetchChats:discard-stale", { requestId, latestRequestId: chatListRequestRef.current, requestProjectId, currentProjectId: projectRef.current?.id ?? null, count: data.chats?.length ?? 0 });
      return false;
    }
    logChatTrace("refetchChats:loaded", { projectId: requestProjectId, count: data.chats?.length ?? 0, currentChatId: chatRef.current?.id ?? null, targetChatId: targetChatIdRef.current, firstChatId: data.chats?.[0]?.id ?? null });
    setChats(data.chats);
    setChatTotal(data.total ?? data.chats.length);
    const current = chatRef.current;
    const requestedTargetId = targetChatIdRef.current;
    const targeted = requestedTargetId ? data.chats.find((item: Json) => item.id === requestedTargetId) : null;
    const listedCurrent = current ? data.chats.find((item: Json) => item.id === current.id) : null;
    // 위임으로 목록에서 숨긴 채팅도 단건으로 연 뒤에는 새로고침이 선택을 빼앗지 않게 한다.
    const keepCurrent = current && current.project_id === requestProjectId ? current : null;
    const last = data.chats.find((item: Json) => item.id === lastChatId && item.project_id === requestProjectId);
    // 열려는 채팅이 목록에 없어도 지워진 것이 확인되기 전에는 다른 채팅으로 바꾸지 않는다(#377).
    const next = targeted || listedCurrent || keepCurrent || (requestedTargetId === null ? last || data.chats[0] : null) || null;
    if (current?.id !== next?.id) logChatTrace("refetchChats:select", { previousChatId: current?.id ?? null, nextChatId: next?.id ?? null, targetedChatId: targeted?.id ?? null, fallbackFirstChatId: data.chats?.[0]?.id ?? null });
    chatRef.current = next;
    setChat(next);
    if (requestedTargetId && next?.id === requestedTargetId && targetChatIdRef.current === requestedTargetId) {
      logChatTrace("refetchChats:clear-target", { targetChatId: requestedTargetId });
      setPendingChatTarget(null);
    }
    if (next) syncNavigation("replace", { chatId: next.id });
    return true;
  }
  // 화면이 바뀌어 채팅 목록을 받는 유일한 시작점이다. 컴퓨터나 프로젝트가 바뀌었거나, 채팅 화면인데 열린 채팅이 없으면 받는다.
  // 받은 목록에서 마지막에 보던 채팅이나 가장 최근 채팅을 여는 것은 loadChats가 한다. 어디에서 왔든 빈 화면으로 두지 않는다(#377).
  const needsChat = tab === "chat" && !chat && targetChatId === null;
  const chatListKey = project ? [user?.id, activeNodeId, project.id, usage.length, approvals.length].join(":") : "";
  const chatListKeyRef = useRef("");
  useEffect(() => {
    const changed = chatListKeyRef.current !== chatListKey;
    chatListKeyRef.current = chatListKey;
    if (!project) { setChats([]); return; }
    // 방금 받은 목록에서 채팅을 골라 더 고를 것이 없어졌을 때는 다시 받지 않는다.
    if (changed || needsChat) void refetchChats().catch(() => undefined);
  }, [chatListKey, needsChat]);
  // 번호로 채팅을 연다. 지워진 것이 확인되면 목표를 놓아 다른 채팅을 고르게 하고, 받지 못했으면 목표를 그대로 둔 채 다시 해 볼 수 있게 알린다(#377).
  // 그 사이 다른 것을 골랐거나 목록이 먼저 그 채팅을 열었으면 null이다.
  async function openTargetChat(chatId: number): Promise<ChatLookup | null> {
    const nodeId = activeNodeIdRef.current;
    const selectionVersion = selectionVersionRef.current;
    setChatPick("loading");
    const found = await lookupChat(chatId);
    if (selectionVersionRef.current !== selectionVersion || targetChatIdRef.current !== chatId || activeNodeIdRef.current !== nodeId) return null;
    if (found.state === "failed") { setChatPick("failed"); return found; }
    setPendingChatTarget(null);
    if (found.state === "gone") return found;
    // 프로젝트 목록이 아직 오지 않았으면 목록이 올 때 이 프로젝트를 고르게 한다(#311).
    const nextProject = projectsRef.current.find((item: Json) => item.id === found.chat.project_id);
    if (!nextProject) pendingProjectIdRef.current = found.chat.project_id ?? null;
    else if (projectRef.current?.id !== nextProject.id) {
      projectRef.current = nextProject;
      setProject(nextProject);
    }
    chatRef.current = found.chat;
    setChat(found.chat);
    return found;
  }
  // 핵심 정보를 받지 못했을 때 채팅 화면이 여는 중으로 남지 않게 한다.
  function failCore(): void { if (!projectRef.current || targetChatIdRef.current !== null) setChatPick("failed"); }
  // 채팅을 열지 못했을 때 다시 해 본다. 열려던 채팅이 있으면 그 채팅부터 다시 연다.
  async function retryChatPick(): Promise<void> {
    if (!projectRef.current) return loadCore().catch(failCore);
    // 지워진 채팅이면 목표가 비어 위의 효과가 목록을 받는다.
    if (targetChatIdRef.current !== null && (await openTargetChat(targetChatIdRef.current))?.state === "gone") return;
    await refetchChats().catch(() => undefined);
  }
  // 목록 끝에 닿으면 이전 채팅을 한 묶음 더 받는다.
  async function loadMoreChats(): Promise<void> {
    chatWindowRef.current.limit += CHAT_PAGE_SIZE;
    await refetchChats();
  }
  // 계정별 마지막 작업 위치를 서버에 저장한다(원격 컴퓨터 탐색은 로컬 기본 위치에 덮어쓰지 않는다).
  function rememberLastSession(projectId: number | null | undefined, chatId: number | null | undefined): void {
    if (activeNodeIdRef.current !== null) return;
    const version = ++lastSessionSaveVersionRef.current;
    const body = { projectId: projectId || null, chatId: chatId || null };
    logChatTrace("lastSession:save:queued", { ...body, version });
    lastSessionSaveQueueRef.current = lastSessionSaveQueueRef.current.catch(() => undefined).then(async () => {
      logChatTrace("lastSession:save:start", { ...body, version });
      const data = await api("/auth/last-session", { method: "POST", body: JSON.stringify(body) });
      if (lastSessionSaveVersionRef.current !== version) return;
      logChatTrace("lastSession:save:done", { projectId: data.lastProjectId, chatId: data.lastChatId, version });
      setUser((current) => current ? { ...current, last_project_id: data.lastProjectId, last_chat_id: data.lastChatId } : current);
    }).catch((error) => logChatTrace("lastSession:save:error", { message: error instanceof Error ? error.message : "저장 실패", version }));
  }
  // 현재 웹 계정의 채팅 화면 모드를 즉시 반영하고 서버에 영속화한다.
  async function changeChatViewMode(chatViewMode: "chat" | "terminal"): Promise<void> {
    const previous = userRef.current?.chat_view_mode === "terminal" ? "terminal" : "chat";
    setUser((current) => current ? { ...current, chat_view_mode: chatViewMode } : current);
    try {
      const data = await api("/auth/chat-view-mode", { method: "PUT", body: JSON.stringify({ chatViewMode }) });
      setUser((current) => current ? { ...current, chat_view_mode: data.chatViewMode } : current);
    } catch (error) {
      setUser((current) => current?.chat_view_mode === chatViewMode ? { ...current, chat_view_mode: previous } : current);
      throw error;
    }
  }
  // 채팅 선택은 URL과 계정별 마지막 세션 저장을 함께 처리한다.
  function selectChat(next: Json | null): void {
    leftWorkRef.current = null;
    logChatTrace("selectChat:user", { previousChatId: chatRef.current?.id ?? null, nextChatId: next?.id ?? null, projectId: next?.project_id ?? projectRef.current?.id ?? null });
    selectionVersionRef.current += 1;
    chatRef.current = next;
    setChat(next);
    clearMessages();
    setPendingChatTarget(null);
    tabRef.current = "chat";
    setTab("chat");
    syncNavigation("push", {
      tab: "chat",
      chatId: next?.id ?? null,
      projectId: next?.project_id ?? projectRef.current?.id ?? null,
      filePath: null,
    });
    if (next) rememberLastSession(next.project_id ?? projectRef.current?.id, next.id);
  }
  // 프로젝트 선택은 계정별 마지막 프로젝트 저장을 함께 처리한다.
  function selectProject(next: Json | null): void {
    leftWorkRef.current = null;
    logChatTrace("selectProject:user", { previousProjectId: projectRef.current?.id ?? null, nextProjectId: next?.id ?? null, currentChatId: chatRef.current?.id ?? null });
    selectionVersionRef.current += 1;
    projectSwitchRef.current += 1;
    projectRef.current = next;
    chatRef.current = null;
    setProject(next);
    setChat(null);
    setChats([]);
    clearMessages();
    setPendingChatTarget(null);
    syncNavigation("push", { chatId: null, projectId: next?.id ?? null, filePath: tabRef.current === "files" ? "" : null });
    if (next) rememberLastSession(next.id, null);
  }
  // chats/chat 상태의 한 항목만 낙관적으로(서버 응답을 기다리지 않고) 갱신한다. chat_busy 웹소켓
  // 이벤트 처리와 send()의 즉시 표시 양쪽에서 같이 쓴다.
  function patchChatBusy(chatId: number, busy: boolean): void {
    const patch = (item: Json): Json => item.id === chatId ? { ...item, busy: busy ? 1 : 0 } : item;
    setChats((items: Json[]) => items.map(patch));
    setChat((currentChat: Json | null) => currentChat ? patch(currentChat) : currentChat);
  }
  // history_updated는 웹소켓 연결 수립 시점의 클로저에 갇히므로 ref로 현재 선택된 채팅을 참조한다.
  // 모바일 브라우저는 탭이 백그라운드로 가면 소켓을 끊어버리고 복귀해도 알아서 재연결하지 않는 경우가
  // 많아, 그 상태로는 새로고침 전까지 어떤 실시간 갱신도 받지 못했다. 연결이 끊기면 자동 재연결하고,
  // 앱이 다시 화면에 보이는 시점(visibilitychange 또는 Android onResume 훅)에는 그 사이 놓쳤을
  // 이벤트를 보완하기 위해 무조건 최신 상태를 한 번 다시 불러오며, 소켓이 끊긴 상태였다면 재연결
  // 대기 없이 즉시 다시 연결한다.
  useEffect(() => {
    if (!user) return;
    void loadCore().catch((caught) => { setError(caught.message); failCore(); });
    let messageRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    // 마지막으로 서버에서 뭔가 받은 시각. 앱을 켜둔 채 대기하는 동안 조용히 죽은 소켓을 잡아내는
    // 기준이다(#54) — onclose 없이 끊기면 이 값만 멈춘다.
    let lastMessageAt = Date.now();

    // 한 턴에서 JSONL이 여러 번 갱신돼도 목록·메시지는 각각 한 요청으로 합친다. 예전에는 모든
    // history_updated마다 loadCore의 11개 API까지 다시 호출해 활성 채팅과 열린 브라우저 수에
    // 비례해 서버 CPU를 불필요하게 사용했다.
    const chatRefresh = createRefreshThrottle(() => { void refetchChats().catch(() => undefined); }, 250, CHAT_LIST_REFRESH_GAP_MS);
    const usageRefresh = createRefreshThrottle(refreshUsage, 250, USAGE_REFRESH_GAP_MS);

    let pendingReplaceRefresh = false;
    function scheduleMessageRefresh(replace = false): void {
      if (replace) pendingReplaceRefresh = true;
      if (messageRefreshTimer) clearTimeout(messageRefreshTimer);
      messageRefreshTimer = setTimeout(() => {
        messageRefreshTimer = null;
        const shouldReplace = pendingReplaceRefresh;
        pendingReplaceRefresh = false;
        void refetchCurrentMessages({ replace: shouldReplace }).catch(() => undefined);
      }, 120);
    }

    // 떠나 있거나 끊긴 사이 놓친 것을 다시 받는다. 앱에 돌아왔을 때와 실시간 연결이 다시 이어졌을 때 함께 쓴다.
    // 돌아오면 곧 연결도 새로 이어지므로 목록은 그때 한 번만 받고, 그 안에 이어지지 않으면 listsAfterMs 뒤에 받는다.
    let missedTimer: ReturnType<typeof setTimeout> | null = null;
    function receiveMissed(listsAfterMs: number, onMessagesFailed: () => void = () => undefined): void {
      void refetchCurrentMessages().catch(onMessagesFailed);
      if (missedTimer) clearTimeout(missedTimer);
      missedTimer = setTimeout(() => {
        missedTimer = null;
        void refetchChats().catch(() => undefined);
        // 공급자·설정처럼 잘 바뀌지 않는 정보는 잠깐 나갔다 온 경우 다시 받지 않는다(#248).
        if (Date.now() - coreLoadedAt.current >= CORE_REFRESH_GAP_MS) { void loadCore().catch(() => undefined); return; }
        usageRefresh.schedule();
        refreshActiveChats();
        refreshApprovals();
      }, listsAfterMs);
    }
    // 화면을 연 뒤 처음 이어진 것이면 나머지는 loadCore가 받고 있다.
    let connectedBefore = false;

    function receiveSocketMessage(ws: WebSocket, event: MessageEvent): void {
        // 어떤 메시지든 도착했다는 건 연결이 살아있다는 뜻이라, 종류를 따지기 전에 먼저 기록한다.
        lastMessageAt = Date.now();
        // 브라우저 장면은 자주 오고 크며, 주소가 실린 상태도 기록하지 않는다. BrowserPanel이 직접 받는다(#288).
        // 터미널의 출력과 지름길의 표도 마찬가지다(#331).
        if (typeof event.data === "string" && /^\{"type":"(?:browser_|shell_|terminal_output|direct_)/.test(event.data)) return;
        const message = JSON.parse(event.data);
        // 서버 하트비트. 답만 해주면 되고 화면 상태와는 무관하다.
        if (message.type === "ping") {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pong" }));
          return;
        }
        if (message.type === "pong") return;
        // TODO(임시 상세 로그): 웹소켓 수신 원본 전체 기록. 문제가 안정화되면 제거하거나 레벨을 낮춘다.
        console.debug("[web-agent-manager:ws]", "recv", typeof event.data === "string" && event.data.length > 1500 ? `${event.data.slice(0, 1500)}…` : event.data);
        if (["history_updated", "chat_status", "chat_deleted", "chat_model", "chat_title", "chat_permission_mode", "chat_busy", "chat_browser_computer", "approval_requested", "approval_resolved"].includes(message.type)) {
          logChatTrace("ws:event", { type: message.type, payloadChatId: message.payload?.chatId ?? null, currentChatId: chatRef.current?.id ?? null, targetChatId: targetChatIdRef.current });
        }
        if (message.type === "system_metrics") setSystem((currentSystem: Json) => ({ ...currentSystem, latest: message.payload }));
        if (message.type === "history_updated" && message.payload?.chatId === chatRef.current?.id) scheduleMessageRefresh(message.payload?.replace === true);
        // 에이전트나 다른 화면이 브라우저를 켤 컴퓨터를 바꾸면 열어 둔 브라우저도 따라간다(#396).
        if (message.type === "history_updated" || message.type === "chat_browser_computer") chatRefresh.schedule();
        if (message.type === "chat_deleted" && Number.isInteger(message.payload?.chatId)) {
          setChats((items: Json[]) => items.filter((item) => item.id !== message.payload.chatId));
          if (chatRef.current?.id === message.payload.chatId) setChat(null);
        }
        if (message.type === "session_backups_updated") void loadSessionBackups(projectRef.current?.id).catch(() => undefined);
        // 서버가 끝내 지우지 못한 채팅은 이유와 함께 목록에 돌아온다(#112).
        if (message.type === "chat_delete_failed") {
          chatRefresh.schedule();
          showNotification(t("채팅을 삭제하지 못했습니다"), `${message.payload?.title || ""} · ${message.payload?.message || ""}`);
        }
        // chat_status는 usage/approvals 배열 길이와 무관하게 오므로, 상태를 직접 반영해 재개 진행 상황이 화면에 즉시 보이게 한다.
        if (message.type === "chat_status" && Number.isInteger(message.payload?.chatId)) {
          const patch = (item: Json): Json => item.id === message.payload.chatId ? { ...item, status: message.payload.status, last_error: message.payload.error, last_error_text: message.payload.errorText } : item;
          setChats((items: Json[]) => items.map(patch));
          setChat((currentChat: Json | null) => currentChat ? patch(currentChat) : currentChat);
        }
        if (message.type === "chat_model" && Number.isInteger(message.payload?.chatId)) {
          const patch = (item: Json): Json => item.id === message.payload.chatId ? { ...item, model: message.payload.model } : item;
          setChats((items: Json[]) => items.map(patch));
          setChat((currentChat: Json | null) => currentChat ? patch(currentChat) : currentChat);
        }
        // /rename을 보낸 탭이 아닌 다른 탭·기기에서도 새 이름이 바로 반영되게 한다.
        if (message.type === "chat_title" && Number.isInteger(message.payload?.chatId)) {
          const patch = (item: Json): Json => item.id === message.payload.chatId ? { ...item, title: message.payload.title } : item;
          setChats((items: Json[]) => items.map(patch));
          setChat((currentChat: Json | null) => currentChat ? patch(currentChat) : currentChat);
        }
        // Claude 하단 상태줄에서 감지한 현재 권한 모드(auto/manual/accept edits/plan)를 그대로 반영한다.
        if (message.type === "chat_permission_mode" && Number.isInteger(message.payload?.chatId)) {
          const patch = (item: Json): Json => item.id === message.payload.chatId ? { ...item, permission_mode: message.payload.mode } : item;
          setChats((items: Json[]) => items.map(patch));
          setChat((currentChat: Json | null) => currentChat ? patch(currentChat) : currentChat);
        }
        // busy는 서버 DB에 영속화된 값을 그대로 반영만 한다(core/chat-busy.ts) — 별도 클라이언트 상태로
        // 추측하지 않으므로, 이 이벤트를 놓쳐도 다음 refetchChats()(재연결·재방문 시)가 항상 정확한
        // 현재 값으로 재동기화해준다.
        if (message.type === "chat_busy" && Number.isInteger(message.payload?.chatId)) patchChatBusy(message.payload.chatId, !!message.payload.busy);
        if (message.type === "chat_prompt_suggestion" && message.payload?.chatId === chatRef.current?.id) setPromptSuggestion(message.payload.suggestion || null);
        if (message.type === "chat_queue_updated" && message.payload?.chatId === chatRef.current?.id && Array.isArray(message.payload?.queuedPrompts)) {
          setQueuedPrompts(message.payload.queuedPrompts);
          if (message.payload.cliQueue) setCliQueue(message.payload.cliQueue);
          const dispatched = message.payload?.dispatched;
          if (dispatched?.id && typeof dispatched?.text === "string" && dispatched.text.trim()) {
            appendDispatchedQueueMessage(Number(message.payload.chatId), String(dispatched.id), dispatched.text, typeof dispatched.sentAt === "string" ? dispatched.sentAt : undefined);
          }
        }
        // 다른 앱에서 작업을 시작하거나 끝낸 대화(#151).
        if (message.type === "chat_external_busy" && Number.isInteger(message.payload?.chatId)) {
          const patch = (item: Json): Json => item.id === message.payload.chatId ? { ...item, external_busy: message.payload.busy ? 1 : 0, ...(message.payload.doneAt ? { external_done_at: message.payload.doneAt } : {}) } : item;
          setChats((items: Json[]) => items.map(patch));
          setChat((currentChat: Json | null) => currentChat ? patch(currentChat) : currentChat);
        }
        if (["chat_busy", "chat_status", "chat_deleted", "chat_delete_failed", "chat_external_busy", "chat_title", "chat_workspace"].includes(message.type)) refreshActiveChats();
        // task_completed는 실제 응답 완료에만 뜨는 별도 이벤트라(도구 호출 중간 턴 등은 제외) 그대로
        // 알림 트리거로 쓴다. rate_limit_reset은 계정 단위라 어느 채팅인지 특정하지 않는다.
        if (message.type === "task_completed") showNotification(t("작업이 완료됐습니다"), message.payload?.title || t("채팅을 확인해보세요."));
        if (message.type === "task_failed") showNotification(t("작업이 오류로 끝났습니다"), message.payload?.title || t("채팅을 확인해보세요."));
        if (message.type === "rate_limit_reset") showNotification(t("사용량 한도가 초기화됐습니다"), t("대기 중이던 작업을 이어갑니다."));
        if (message.type === "usage_session_reset") showNotification(
          message.payload?.title || t("{name} 사용량 초기화", { name: message.payload?.windowLabel || t("세션") }),
          message.payload?.body || t("{name} 사용량을 확인해보세요.", { name: message.payload?.label || message.payload?.provider || "AI" }),
        );
        if (message.type === "codex_reset_credits_changed" || message.type === "claude_reset_credits_changed") {
          showNotification(
            message.payload?.title || t("{provider} 초기화권 변경", { provider: message.payload?.provider === "claude" ? "Claude" : "Codex" }),
            message.payload?.body || t("초기화권 잔여량 또는 만료 기한이 변경되었습니다."),
          );
          refreshUsage();
        }
        if (message.type === "usage_keepalive_exhausted") showNotification(
          message.payload?.title || t("세션 유지 실패"),
          message.payload?.body || t("keepalive를 보냈지만 사용량 창이 확정되지 않았습니다."),
        );
        // 실시간 이벤트마다 system/runtime/projects까지 전부 다시 읽지 않고 바뀐 자료만 갱신한다.
        if (message.type === "usage_updated") usageRefresh.schedule();
        if (message.type === "approval_requested" || message.type === "approval_resolved") {
          refreshApprovals();
        }
        // 시간이 지난 요청을 다시 물을 수 있는지는 그 채팅의 대기열과 새로 한 말에 달렸다(#432).
        if (["chat_queue_updated", "chat_busy"].includes(message.type) && screenNowRef.current.approvals.some((item) => item.status === "expired" && needsAnswer(item) && item.chat_id === message.payload?.chatId)) refreshApprovals();
    }

    const wsNodeQuery = activeNodeId ? `?node=${encodeURIComponent(activeNodeId)}` : "";
    const connection = createWebSocketConnectionManager({
      createSocket: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws${wsNodeQuery}`),
      connectTimeoutMs: SOCKET_CONNECT_TIMEOUT_MS,
      reconnectDelayMs: SOCKET_RECONNECT_DELAY_MS,
      probe: { ask: (ws) => (ws as WebSocket).send(JSON.stringify({ type: "ping" })), waitMs: SOCKET_PROBE_WAIT_MS },
      // 끊겼다 재연결된 경우 그 사이 놓친 이벤트가 있을 수 있어 open마다 서버 기준으로 맞춘다.
      onOpen(ws) {
        lastMessageAt = Date.now();
        (ws as WebSocket).send(JSON.stringify({ type: "screen_id", id: SCREEN_ID }));
        setSocket(ws as WebSocket);
        if (connectedBefore) { receiveMissed(0); return; }
        connectedBefore = true;
        void refetchChats().catch(() => undefined);
        void refetchCurrentMessages().catch(() => undefined);
      },
      onMessage: (ws, event) => receiveSocketMessage(ws as WebSocket, event),
      onSocketCleared: (ws) => setSocket((currentSocket) => (currentSocket === ws ? null : currentSocket)),
      onUnexpectedClose(scheduleReconnect) {
        // 보던 컴퓨터가 상태만 볼 수 있게 바뀌어 끊겼을 수 있다. 목록을 다시 받아 그렇다면 이 컴퓨터로 돌아온다(#275).
        if (activeNodeIdRef.current) void refreshConnectedComputers().catch(() => undefined);
        // 서버가 만료된 세션의 소켓을 끊은 경우 곧바로 /auth/me의 401을 공통 로그인 전환으로
        // 전달한다. 응답을 기다리는 사이 새 generation이 열리면 manager가 이 재연결을 무효화한다.
        const late = setTimeout(scheduleReconnect, SOCKET_SESSION_CHECK_MS);
        void api("/auth/me").then(scheduleReconnect).catch((caught) => {
          if (caught instanceof ApiError && caught.status === 401) { clearTimeout(late); return; }
          scheduleReconnect();
        });
      },
    });
    connection.connect();
    // 앱이 메인까지의 더 빠른 길을 찾거나 잃으면 실시간 연결도 그 길로 옮긴다(#334).
    const changeRoute = (): void => connection.replace();
    window.addEventListener("web-agent-manager:route-changed", changeRoute);
    // 회선이 바뀌면 끊긴 것을 알게 될 때까지 기다리지 않고 바로 새로 잇는다. 직접 연결도 이때 새 회선으로 다시 찾는다(#378).
    // 다시 온라인이 된 것만 알 때는 열린 연결이 살아 있는지 물어보고 바꾼다.
    const forgetNetwork = watchNetwork((switched) => connection.recover(switched ? "network-switched" : "online"));

    // Android onResume 훅과 visibilitychange가 같은 resume()을 타게 해 소켓을 연달아 두 번 갈아끼우지 않는다.
    const foregroundResume = createForegroundResume({
      refresh() {
        // 과거 구간을 찾아 읽던 중이면 최신 내용으로 바뀌지 않으므로 알리지 않는다.
        if (chatRef.current && newerChatIdRef.current !== chatRef.current.id) beginCatchUp(chatRef.current.id, messagesRef.current);
        receiveMissed(MISSED_LISTS_WAIT_MS, failCatchUp);
      },
      // 다른 컴퓨터의 연결도 함께 살핀다(computer-socket.ts).
      recoverSocket: () => { connection.recover("returned"); window.dispatchEvent(new Event("web-agent-manager:returned")); },
    });
    document.addEventListener("visibilitychange", foregroundResume.handleVisibility);

    const socketWatchdog = createSocketWatchdog({
      silenceLimitMs: SOCKET_SILENCE_LIMIT_MS,
      isVisible: () => document.visibilityState === "visible",
      getLastMessageAt: () => lastMessageAt,
      markChecked: () => { lastMessageAt = Date.now(); },
      onSilent: () => foregroundResume.resume(),
    });
    const watchdog = setInterval(() => socketWatchdog.check(), SOCKET_WATCHDOG_INTERVAL_MS);

    return () => {
      clearInterval(watchdog);
      foregroundResume.dispose();
      document.removeEventListener("visibilitychange", foregroundResume.handleVisibility);
      chatRefresh.dispose();
      usageRefresh.dispose();
      if (messageRefreshTimer) clearTimeout(messageRefreshTimer);
      if (missedTimer) clearTimeout(missedTimer);
      window.removeEventListener("web-agent-manager:route-changed", changeRoute);
      forgetNetwork();
      connection.dispose();
    };
  }, [user?.id, activeNodeId]);
  const seenOnComputersRef = useRef<(nodeId: string | null) => { projects: Json[]; chats: Json[]; active?: ComputerChats }>(() => ({ projects: [], chats: [] }));
  useEffect(() => {
    function handlePopState(): void {
      const navigation = navigationFromLocation();
      const nodeChanged = navigation.nodeId !== activeNodeIdRef.current;
      // 이미 받아 둔 그 컴퓨터의 프로젝트와 채팅으로 먼저 그려 화면이 비었다 차지 않게 한다(#311).
      const seen = nodeChanged ? seenOnComputersRef.current(navigation.nodeId) : { projects, chats };
      leftWorkRef.current = MAIN_TABS.has(navigation.tab) ? window.history.state?.left ?? null : null;
      if (nodeChanged) moveToComputer(navigation.nodeId, navigation.projectId);
      const nextChatId = navigation.chatId;
      // 주소에 채팅이 없는 채팅 화면으로 돌아왔으면 보던 채팅을 그대로 둔다(#377).
      const kept = !nodeChanged && navigation.tab === "chat" && !nextChatId && (!navigation.projectId || navigation.projectId === chatRef.current?.project_id) ? chatRef.current : null;
      selectionVersionRef.current += 1;
      const wasFilesTab = tabRef.current === "files";
      tabRef.current = navigation.tab;
      setTab(navigation.tab);
      if (navigation.tab === "files" && navigation.projectId) {
        const nextPath = navigation.filePath ?? "";
        // 다이얼로그(예: ImageLightbox)만 history.back()으로 닫힌 경우 URL의 파일 경로가 바뀌지 않았으므로
        // fileTarget을 재생성하지 않아 파일 탭의 현재 미리보기·전체화면 상태를 유지한다.
        const sameFileTarget = !nodeChanged
          && wasFilesTab
          && fileTargetRef.current?.projectId === navigation.projectId
          && fileTargetRef.current?.path === nextPath;
        if (!sameFileTarget) {
          const nextTarget = { projectId: navigation.projectId, path: nextPath, requestId: Date.now() };
          fileTargetRef.current = nextTarget;
          setFileTarget(nextTarget);
        }
      } else {
        fileTargetRef.current = null;
        setFileTarget(null);
      }
      if (!kept && (nodeChanged || chatRef.current?.id !== nextChatId)) {
        chatRef.current = null;
        setChat(null);
        clearMessages();
      }
      setPendingChatTarget(nextChatId);
      const cachedProjects = seen.projects;
      const cachedChats = seen.chats;
      if (navigation.projectId && projectRef.current?.id !== navigation.projectId) {
        const nextProject = cachedProjects.find((item: Json) => item.id === navigation.projectId) || null;
        if (nextProject && nodeChanged) showSeenProject(navigation.nodeId, nextProject);
        else if (nextProject) {
          projectRef.current = nextProject;
          setProject(nextProject);
        }
      }
      if (nextChatId) {
        const knownChat = cachedChats.find((item: Json) => item.id === nextChatId);
        const knownProject = cachedProjects.find((item: Json) => item.id === knownChat?.project_id);
        // 다른 컴퓨터의 채팅은 프로젝트까지 알 때만 바로 연다. 모르면 첫 프로젝트로 잘못 맞춰진다.
        if (knownChat && (knownProject || !nodeChanged)) {
          if (nodeChanged) showSeenProject(navigation.nodeId, knownProject!);
          chatRef.current = knownChat;
          setChat(knownChat);
          setPendingChatTarget(null);
          return;
        }
        void openTargetChat(nextChatId);
      } else if (kept) {
        syncNavigation("replace");
      } else if (navigation.tab === "chat") {
        setChats((items) => items.filter((item) => item.project_id === projectRef.current?.id));
      }
    }
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [projects, chats]);
  // 늦게 온 다른 컴퓨터나 앞 프로젝트의 목록은 버린다(#308).
  const backupsRequestRef = useRef(0);
  async function loadSessionBackups(projectId = project?.id): Promise<void> {
    const requestId = ++backupsRequestRef.current;
    if (!projectId) { setSessionBackups([]); return; }
    const nodeId = activeNodeIdRef.current;
    const data = await apiOn(nodeId, `/projects/${projectId}/session-backups`);
    if (backupsRequestRef.current === requestId && activeNodeIdRef.current === nodeId && projectRef.current?.id === projectId) setSessionBackups(data.backups || []);
  }
  // 손님은 백업 목록을 볼 수 없으므로 거절되면 빈 목록으로 둔다.
  useEffect(() => {
    let active = true;
    void loadSessionBackups().catch(() => { if (active) setSessionBackups([]); });
    return () => { active = false; };
  }, [project?.id, activeNodeId]);
  useEffect(() => {
    if (!chat) {
      setMessages([]);
      setQueuedPrompts([]);
      setCliQueue(EMPTY_CLI_QUEUE);
      setPromptSuggestion(null);
      setHasMoreMessages(false);
      return;
    }
    const requestChatId = chat.id;
    const requestNodeId = activeNodeId;
    let active = true;
    let retry: number | undefined;
    setChatLoad("loading");
    // 목록이 다른 채팅으로 바꿔 준 때처럼 비우지 않고 옮겨 왔으면, 앞 채팅의 글이 이 채팅의 것으로 남지 않게 한다.
    const owner = `${requestNodeId ?? ""}:${requestChatId}`;
    if (messagesOwnerRef.current !== owner) setMessages([]);
    messagesOwnerRef.current = owner;
    setPromptSuggestion(null);
    // 앞 채팅의 대기 글이 새 채팅의 것으로 보이지 않게 한다(#308).
    setQueuedPrompts([]);
    setCliQueue(EMPTY_CLI_QUEUE);
    if (focusTargetRef.current?.chatId !== requestChatId) focusTargetRef.current = null;
    const focusId = focusTargetRef.current?.messageId;
    markNewer(null);
    // 받지 못하면 잠시 뒤 다시 받는다. 화면을 옮기면 정리 함수가 멈추므로, 다른 이유로 답을 버려 빈 화면이 남는 일이 없다.
    const load = (attempt: number): void => {
      void api(`/chats/${requestChatId}/messages${focusId ? `?around=${encodeURIComponent(focusId)}&limit=200` : ""}`).then((data) => {
        if (!active || chatRef.current?.id !== requestChatId || activeNodeIdRef.current !== requestNodeId) return;
        // 다시 받는 사이에 보낸 글이나 실시간 갱신이 있으면 합친다.
        setMessages((current: Json[]) => attempt ? reconcileOptimisticMessages(current, data.messages) : data.messages);
        setChatLoad("ready");
        setQueuedPrompts(Array.isArray(data.queuedPrompts) ? data.queuedPrompts : []);
        setCliQueue(data.cliQueue ?? EMPTY_CLI_QUEUE);
        setPromptSuggestion(data.promptSuggestion || null);
        setHasMoreMessages(data.hasMore);
        if (!data.messages.length) logChatTrace("messages:empty", { chatId: requestChatId, attempt });
        if (!focusId) return;
        focusTargetRef.current = null;
        markNewer(data.hasNewer ? requestChatId : null);
        setMessageFocus({ chatId: requestChatId, messageId: focusId, nonce: Date.now() });
      }, (error: unknown) => {
        if (!active) return;
        const refused = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
        logChatTrace("messages:load-failed", { chatId: requestChatId, attempt, error: error instanceof Error ? error.message : String(error) });
        if (refused || attempt >= CHAT_LOAD_RETRY_MS.length) { setChatLoad("failed"); return; }
        retry = window.setTimeout(() => load(attempt + 1), CHAT_LOAD_RETRY_MS[attempt]);
      });
    };
    load(0);
    return () => { active = false; window.clearTimeout(retry); };
  }, [chat?.id, activeNodeId, emptied]);
  // 이미 열린 채팅에서 고른 글로 이동한다. 불러온 구간에 없으면 그 주변을 새로 받는다(#162).
  async function focusMessage(chatId: number, messageId: string): Promise<void> {
    if (!messagesRef.current.some((message) => message.id === messageId)) {
      const selectionVersion = selectionVersionRef.current;
      const data = await api(`/chats/${chatId}/messages?around=${encodeURIComponent(messageId)}&limit=200`);
      if (chatRef.current?.id !== chatId || selectionVersionRef.current !== selectionVersion) return;
      setMessages(data.messages);
      setHasMoreMessages(Boolean(data.hasMore));
      markNewer(data.hasNewer ? chatId : null);
    }
    setMessageFocus({ chatId, messageId, nonce: Date.now() });
  }
  // 검색 결과를 연다. 글을 골랐으면 그 자리로, 채팅만 골랐으면 최신 대화로 간다(#162).
  async function openSearchResult(chatId: number, messageId: string | null, nodeId: string | null): Promise<void> {
    const alreadyOpen = nodeId === activeNodeIdRef.current && chatRef.current?.id === chatId;
    focusTargetRef.current = messageId && !alreadyOpen ? { chatId, messageId } : null;
    if (messageId && userRef.current?.chat_view_mode === "terminal") void changeChatViewMode("chat").catch(() => undefined);
    await openChatOnComputer(nodeId, chatId);
    if (messageId && alreadyOpen) await focusMessage(chatId, messageId).catch((error: any) => window.alert(error?.message || t("찾은 글을 열지 못했습니다.")));
  }
  // 과거 구간을 보다가 아래로 내려가면 이어지는 구간을 받아 붙인다.
  async function loadNewerMessages(): Promise<void> {
    const requestChatId = chatRef.current?.id;
    const last = messagesRef.current.filter((message) => !message.optimistic).at(-1);
    if (!requestChatId || newerChatIdRef.current !== requestChatId || !last) return;
    const selectionVersion = selectionVersionRef.current;
    const data = await api(`/chats/${requestChatId}/messages?after=${encodeURIComponent(last.id)}&limit=200`);
    if (chatRef.current?.id !== requestChatId || selectionVersionRef.current !== selectionVersion || newerChatIdRef.current !== requestChatId) return;
    setMessages((current: Json[]) => mergeMessages(current, data.messages));
    markNewer(data.hasNewer ? requestChatId : null);
  }
  // 과거 구간에서 최신 대화로 돌아간다. 그사이 보낸 말풍선은 남긴다.
  async function returnToLatestMessages(): Promise<void> {
    const requestChatId = chatRef.current?.id;
    if (!requestChatId || newerChatIdRef.current !== requestChatId) return;
    const selectionVersion = selectionVersionRef.current;
    const data = await api(`/chats/${requestChatId}/messages`);
    if (chatRef.current?.id !== requestChatId || selectionVersionRef.current !== selectionVersion) return;
    setMessages((current: Json[]) => replaceWithLatestMessages(current, data.messages));
    setHasMoreMessages(Boolean(data.hasMore));
    markNewer(null);
  }
  // 대화창을 위로 스크롤했을 때 이전 구간을 커서 기반으로 더 불러와 앞에 붙인다.
  // 도구 실행 로그가 많은 세션은 메시지 하나하나가 커서 화면에 몇 개 안 보이고 금세 맨 위 근처로
  // 판정되므로, 기본 60개씩이면 왕복이 여러 번 이어져 버벅이는 느낌을 준다. 서버 최대치(200)까지 요청한다.
  async function loadMoreMessages(): Promise<number> {
    if (!chat || !messages.length) return 0;
    const requestChatId = chat.id;
    const selectionVersion = selectionVersionRef.current;
    const data = await api(`/chats/${requestChatId}/messages?before=${encodeURIComponent(messages[0].id)}&limit=200`);
    if (chatRef.current?.id !== requestChatId || selectionVersionRef.current !== selectionVersion) return 0;
    setHasMoreMessages(data.hasMore);
    // 불러오는 동안 새로 들어온 답변이 사라지지 않게 그 시점의 목록에 붙인다.
    setMessages((current: Json[]) => mergeMessages(data.messages, current));
    const known = new Set(messages.map((message: Json) => message.id));
    return data.messages.filter((message: Json) => !known.has(message.id)).length;
  }
  // accountId를 주면 그 인증 계정으로 채팅을 만든다(생략하면 공급자의 기본 계정).
  async function createChat(provider: string, accountId?: number | null): Promise<boolean> {
    return project ? openNewChat("/chats", { projectId: project.id, provider, accountId: accountId ?? null }) : false;
  }
  // 채팅을 만들어 연다. 연 채팅이 화면에 나왔으면 true다.
  async function openNewChat(path: string, body: Json): Promise<boolean> {
    const from = whereNow();
    const data = await apiOn(from.nodeId, path, { method: "POST", body: JSON.stringify(body) });
    return showNewChat(data.chat, from);
  }
  // 다른 탭에 다녀왔는지 알아보는 번호. 돌아온 탭의 이름만으로는 알 수 없다(#308).
  const tabVisitRef = useRef(0);
  useEffect(() => { tabVisitRef.current += 1; }, [tab]);
  // 기다리기 전에 보고 있던 곳. 기다린 뒤 그대로인지 비교한다.
  function whereNow(): { nodeId: string | null; selectionVersion: number; tab: Tab; tabVisit: number } {
    return { nodeId: activeNodeIdRef.current, selectionVersion: selectionVersionRef.current, tab: tabRef.current, tabVisit: tabVisitRef.current };
  }
  const isStillAt = (from: ReturnType<typeof whereNow>): boolean => {
    const now = whereNow();
    return now.nodeId === from.nodeId && now.selectionVersion === from.selectionVersion && now.tab === from.tab && now.tabVisit === from.tabVisit;
  };
  // 만들거나 복원한 채팅이 보고 있는 프로젝트의 것이면 목록에 넣는다.
  function listNewChat(created: Json, nodeId: string | null): void {
    if (activeNodeIdRef.current === nodeId && projectRef.current?.id === created.project_id) setChats((items: Json[]) => [created, ...items.filter((item) => item.id !== created.id)]);
  }
  // 만들거나 복원한 채팅을 목록에 넣고 연다. 기다리는 사이 다른 컴퓨터, 채팅, 탭으로 옮겼으면 그 화면을 바꾸지 않는다(#308).
  function showNewChat(created: Json | undefined, from: ReturnType<typeof whereNow>): boolean {
    if (!created) return false;
    listNewChat(created, from.nodeId);
    if (!isStillAt(from)) return false;
    selectChat(created);
    return true;
  }
  // 실제 응답 도착은 history_updated 웹소켓 알림으로 반영되므로 여기서는 전송만 담당한다.
  // JSONL에 실제로 기록되기까지는 시간차가 있어, 보내는 즉시 화면에 사용자 메시지를 먼저 띄워두고
  // history_updated가 오면(위 핸들러에서) 실제 메시지로 교체되며 사라진다. 전송 자체가 실패하면 바로 걷어낸다.
  async function send(text: string): Promise<Json | void> {
    if (!chat) return;
    // 기다리는 사이 컴퓨터나 채팅을 바꿔도 누른 채팅으로 보내고, 옮겨 간 화면은 건드리지 않는다(#308).
    const chatId = chat.id;
    const queuedWhileBusy = Boolean(chat.busy);
    const requestNodeId = activeNodeIdRef.current;
    const selectionVersion = selectionVersionRef.current;
    const isStillSelected = (): boolean => chatRef.current?.id === chatId
      && activeNodeIdRef.current === requestNodeId
      && selectionVersionRef.current === selectionVersion;
    // 과거 구간을 보던 중이면 최신 대화로 돌아온 뒤 보낸다. 돌아오지 못해도 전송은 한다.
    await returnToLatestMessages().catch(() => undefined);
    const optimisticId = `optimistic:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const sentAtIso = new Date().toISOString();
    if (isStillSelected()) {
      clearCatchUp();
      // 이전에 위로 스크롤해둔 채였더라도, 사용자가 직접 보낸 메시지는 항상 맨 아래로 따라가 보여준다.
      chatScrollStateRef.current.releaseText?.(); chatScrollStateRef.current.userScrolled = false;
      setPromptSuggestion(null);
    }
    if (isStillSelected()) setMessages((current: Json[]) => {
      const optimisticMessage: Json = {
        id: optimisticId,
        role: "user",
        kind: "text",
        content: text,
        createdAt: sentAtIso,
        optimistic: true,
        queuedWhileBusy,
        deliveryState: queuedWhileBusy ? "queued_busy" : "dispatching",
        requiredRecordedCount: nextOptimisticTargetCount(current, text),
      };
      return [...current, optimisticMessage];
    });
    if (activeNodeIdRef.current === requestNodeId) patchChatBusy(chatId, true);
    logChatTrace("send:start", { chatId, textLength: text.length, queuedWhileBusy, selectedChatId: chatRef.current?.id ?? null });
    const idempotencyKey = createClientUuid();
    const request = () => apiOn(requestNodeId, `/chats/${chatId}/messages`, {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ text }),
    });
    try {
      let result: Json;
      try {
        result = await request();
      } catch (error) {
        // 응답이 사라진 네트워크 오류만 같은 키로 한 번 재조회한다. 서버 원장에 이미 접수됐다면
        // 두 번째 요청은 기존 command를 반환하고 절대 다시 dispatch하지 않는다.
        if (!(error instanceof TypeError)) throw error;
        result = await request();
      }
      if (result.queued) {
        if (isStillSelected()) {
          setMessages((current: Json[]) => current.filter((item) => item.id !== optimisticId));
          if (Array.isArray(result.queuedPrompts)) setQueuedPrompts(result.queuedPrompts);
        }
        logChatTrace("send:queued", { chatId, entryId: result.queueItem?.id ?? null });
        return result;
      }
      const nextState = result.command?.state === "delivery_unknown"
        ? "delivery_unknown"
        : /^\s*[/!]/.test(text)
          ? "command_sent"
          : queuedWhileBusy
          ? "queued_busy"
          : "starting";
      if (isStillSelected()) {
        setMessages((current: Json[]) => current.map((item) => item.id === optimisticId
          ? { ...item, commandId: result.command?.id, deliveryState: nextState }
          : item));
      }
      logChatTrace("send:accepted", { chatId, commandId: result.command?.id, commandState: result.command?.state, nextState, replayed: result.replayed });
      return result;
    } catch (error) {
      if (isStillSelected()) {
        setMessages((current: Json[]) => current.filter((item) => item.id !== optimisticId));
      }
      if (!queuedWhileBusy && activeNodeIdRef.current === requestNodeId) patchChatBusy(chatId, false);
      logChatTrace("send:error", { chatId, message: error instanceof Error ? error.message : "전송 실패" });
      throw error;
    }
  }
  async function editQueuedPrompt(chatId: number, entryId: string, text: string): Promise<void> {
    const requestNodeId = activeNodeIdRef.current;
    const selectionVersion = selectionVersionRef.current;
    const data = await api(`/chats/${chatId}/queue/${encodeURIComponent(entryId)}`, {
      method: "PATCH",
      body: JSON.stringify({ text }),
    });
    if (chatRef.current?.id === chatId && activeNodeIdRef.current === requestNodeId && selectionVersionRef.current === selectionVersion && Array.isArray(data.queuedPrompts)) {
      setQueuedPrompts(data.queuedPrompts);
    }
  }
  async function cancelQueuedPrompt(chatId: number, entryId: string): Promise<void> {
    const requestNodeId = activeNodeIdRef.current;
    const selectionVersion = selectionVersionRef.current;
    const data = await api(`/chats/${chatId}/queue/${encodeURIComponent(entryId)}`, { method: "DELETE" });
    if (chatRef.current?.id === chatId && activeNodeIdRef.current === requestNodeId && selectionVersionRef.current === selectionVersion && Array.isArray(data.queuedPrompts)) {
      setQueuedPrompts(data.queuedPrompts);
    }
  }
  function appendDispatchedQueueMessage(chatId: number, entryId: string, text: string, sentAt?: string): void {
    let seen = dispatchedQueueIdsRef.current.get(chatId);
    if (!seen) {
      seen = new Set<string>();
      dispatchedQueueIdsRef.current.set(chatId, seen);
    }
    if (seen.has(entryId)) return;
    seen.add(entryId);
    if (seen.size > 100) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    setMessages((current: Json[]) => appendDispatchedOptimisticMessage(current, { id: entryId, text, sentAt }));
  }
  // 바로 보내지 못하면 요청이 CLI 대기열에 남아 있을 수 있어 실제 상태를 다시 보여준다(#184).
  async function withQueueRefreshOnError(request: () => Promise<any>): Promise<any> {
    try { return await request(); } catch (error) { void refetchCurrentMessages().catch(() => undefined); throw error; }
  }
  // CLI가 받아 둔 글을 하던 작업을 멈추고 바로 실행시킨다(#133).
  async function sendCliQueueNow(chatId: number): Promise<void> {
    const selectionVersion = selectionVersionRef.current;
    const data = await withQueueRefreshOnError(() => api(`/chats/${chatId}/cli-queue/send-now`, { method: "POST" }));
    if (chatRef.current?.id === chatId && selectionVersionRef.current === selectionVersion) setCliQueue(data.cliQueue ?? EMPTY_CLI_QUEUE);
  }
  // 대기 요청을 CLI로 보낸다. interrupt면 하던 작업을 멈추고 바로 실행시킨다(#157).
  async function sendQueuedPromptNow(chatId: number, entryId: string, interrupt = false): Promise<void> {
    const requestNodeId = activeNodeIdRef.current;
    const selectionVersion = selectionVersionRef.current;
    const data = await withQueueRefreshOnError(() => api(`/chats/${chatId}/queue/${encodeURIComponent(entryId)}/${interrupt ? "interrupt-send" : "send-now"}`, { method: "POST" }));
    const sameContext = chatRef.current?.id === chatId
      && activeNodeIdRef.current === requestNodeId
      && selectionVersionRef.current === selectionVersion;
    if (sameContext) {
      if (Array.isArray(data.queuedPrompts)) setQueuedPrompts(data.queuedPrompts);
      if (data.cliQueue) setCliQueue(data.cliQueue);
      if (data.dispatched?.id && typeof data.dispatched?.text === "string") {
        chatScrollStateRef.current.releaseText?.(); chatScrollStateRef.current.userScrolled = false;
        appendDispatchedQueueMessage(chatId, String(data.dispatched.id), data.dispatched.text, typeof data.dispatched.sentAt === "string" ? data.dispatched.sentAt : undefined);
      }
    }
    if (activeNodeIdRef.current === requestNodeId) {
      patchChatBusy(chatId, true);
    }
  }
  // 원래 채팅에서 만든 새 채팅을 목록에 넣고, 그 사이 다른 곳으로 옮기지 않았으면 연다.
  async function openDerivedChat(chatId: number, action: "fork" | "continue", body: Json): Promise<Json> {
    const requestNodeId = activeNodeIdRef.current;
    const requestProjectId = projectRef.current?.id ?? null;
    const selectionVersion = selectionVersionRef.current;
    const data = await api(`/chats/${chatId}/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    const sameContext = activeNodeIdRef.current === requestNodeId
      && (projectRef.current?.id ?? null) === requestProjectId
      && selectionVersionRef.current === selectionVersion;
    if (sameContext) {
      if (data.chat) {
        setChats((items: Json[]) => [data.chat, ...items.filter((item) => item.id !== data.chat.id)]);
        selectChat(data.chat);
      }
      await refetchChats();
    }
    return data.chat;
  }
  const forkChat = (chatId: number, options: { turnId?: string; title?: string } = {}): Promise<Json> => openDerivedChat(chatId, "fork", options);
  // 채팅을 이어받는다. 다른 컴퓨터를 골랐으면 거기에 만들고, 그 사이 화면을 옮기지 않았으면 그 채팅을 연다(#406).
  async function continueChat(chatId: number, options: ContinueOptions, place?: ContinuePlace): Promise<Json> {
    if (!place) return openDerivedChat(chatId, "continue", options);
    const from = whereNow();
    const created = await continueElsewhere({ nodeId: from.nodeId, name: computerLabel(from.nodeId, connectedComputers), chatId }, place, options);
    if (isStillAt(from)) await openChatOnComputer(place.computer.id, created.id);
    return created;
  }
  async function rewindChat(chatId: number, options: { beforeTurnId?: string; mode?: "revert" | "tui" } = {}): Promise<Json> {
    const requestNodeId = activeNodeIdRef.current;
    const selectionVersion = selectionVersionRef.current;
    const data = await api(`/chats/${chatId}/rewind`, {
      method: "POST",
      body: JSON.stringify(options),
    });
    if (data.openTerminal) {
      if (chatRef.current?.id === chatId && activeNodeIdRef.current === requestNodeId && selectionVersionRef.current === selectionVersion) {
        await changeChatViewMode("terminal");
      }
    } else if (chatRef.current?.id === chatId && activeNodeIdRef.current === requestNodeId && selectionVersionRef.current === selectionVersion) {
      const refreshed = await api(`/chats/${chatId}/messages`);
      if (chatRef.current?.id === chatId && activeNodeIdRef.current === requestNodeId && selectionVersionRef.current === selectionVersion) {
        setMessages(refreshed.messages || []);
        setHasMoreMessages(!!refreshed.hasMore);
        markNewer(null);
        if (Array.isArray(refreshed.queuedPrompts)) setQueuedPrompts(refreshed.queuedPrompts);
        setCliQueue(refreshed.cliQueue ?? EMPTY_CLI_QUEUE);
        setPromptSuggestion(refreshed.promptSuggestion || null);
      }
      await refetchChats();
    }
    return data;
  }
  async function backupChat(id: number): Promise<void> {
    const nodeId = activeNodeIdRef.current;
    await apiOn(nodeId, `/chats/${id}/backup`, { method: "POST" });
    if (activeNodeIdRef.current === nodeId) await loadSessionBackups(projectRef.current?.id);
  }
  // 선택한 채팅을 삭제하고, 필요하면 삭제 전에 서버에서 백업을 생성한다.
  // 삭제를 서버에 맡기고 지운 채팅을 목록에서 바로 뺀다. 지우지 못한 채팅 수는 호출한 화면이 비교해 알린다.
  async function deleteChats(ids: number[], backup: boolean, onSlow?: () => void): Promise<number[]> {
    const nodeId = getActiveFederationNode();
    let uncertain = false;
    const deleted = await requestChatDeletion(ids, backup, () => { uncertain = true; onSlow?.(); });
    // 기다리는 사이 다른 컴퓨터로 바꿨으면 그 목록의 번호가 같은 채팅을 숨기지 않는다(#307).
    if (getActiveFederationNode() !== nodeId) return deleted;
    const gone = new Set(deleted);
    setChats((items: Json[]) => {
      const next = items.filter((item) => !gone.has(item.id));
      setChat((current) => {
        if (!current || !gone.has(current.id)) return current;
        syncNavigation("replace", { chatId: next[0]?.id ?? null });
        return next[0] || null;
      });
      return next;
    });
    // 위쪽 `답변 필요`와 진행 중 목록에서도 함께 뺀다.
    setAllProjectActiveChats((items: Json[]) => items.filter((item) => !gone.has(item.id)));
    if (chat && gone.has(chat.id)) clearMessages();
    // 답이 늦었으면 그 사이 삭제에 실패해 되돌아온 채팅이 있을 수 있어 실제 목록으로 맞춘다(#308).
    if (uncertain) { void refetchChats().catch(() => undefined); refreshActiveChats(); }
    return deleted;
  }
  // 백업을 그 컴퓨터에 되돌린다. 백업 목록과 대화 검색이 함께 쓰고, 찾은 글로 직접 가는 검색은 open을 끈다(#405).
  async function restoreBackup(id: string, nodeId = activeNodeIdRef.current, open = true): Promise<RestoredBackup> {
    const from = whereNow();
    const data = await apiOn(nodeId, `/session-backups/${id}/restore`, { method: "POST" });
    if (open) showNewChat(data.chat, from); else listNewChat(data.chat, nodeId);
    // 목록을 다시 받지 못해도 되돌리기는 끝났다.
    if (activeNodeIdRef.current === nodeId) await loadSessionBackups(projectRef.current?.id).catch(() => undefined);
    return { chatId: data.chat.id, resumable: data.resumable !== false, permissionsUnknown: data.permissionsUnknown === true };
  }
  // 백업 사본(JSONL·메타데이터)만 지운다 — 원본 채팅·공급자 기록은 그대로 둔다.
  async function deleteBackup(id: string): Promise<void> {
    const nodeId = activeNodeIdRef.current;
    await apiOn(nodeId, `/session-backups/${id}`, { method: "DELETE" });
    if (activeNodeIdRef.current === nodeId) await loadSessionBackups(projectRef.current?.id);
  }
  // 채팅의 터미널을 끈다. 뒤이어 목록을 다시 받지 못한 것은 끄지 못한 것으로 보지 않는다.
  async function stop(id: number): Promise<void> { await api(`/chats/${id}/stop`, { method: "POST" }); await loadCore().catch(() => undefined); }
  // 진행 중인 응답을 ESC로 중단한다. 서버가 잠시 후 터미널 상태를 다시 확인해 chat_busy를 정리해 알려준다.
  async function interrupt(id: number): Promise<void> { await api(`/chats/${id}/interrupt`, { method: "POST" }); }
  // Shift+Tab을 보내 Claude Code CLI의 기본·auto-accept edits·plan mode를 순환 전환한다.
  async function cycleMode(id: number): Promise<void> { await api(`/chats/${id}/mode-cycle`, { method: "POST" }); }
  // 종료된 채팅을 웹에서 다시 시작한다. chat_status 웹소켓 알림이 실제 진행 상태를 반영한다.
  async function startChat(id: number): Promise<void> { await api(`/chats/${id}/start`, { method: "POST" }); }
  // 요청이 온 컴퓨터로 답을 보낸다. 지금 보고 있는 컴퓨터를 바꾸지 않는다(#297).
  async function decideOn(nodeId: string | null, id: string, decision: string, answer?: string): Promise<void> {
    if (nodeId === activeNodeIdRef.current) return decide(id, decision, answer);
    await apiOn(nodeId, `/approvals/${id}/decision`, { method: "POST", body: JSON.stringify({ decision, answer }) });
    forgetApproval(nodeId, id);
  }
  async function decide(id: string, decision: string, answer?: string): Promise<void> { await api(`/approvals/${id}/decision`, { method: "POST", body: JSON.stringify({ decision, answer }) }); await loadCore(); }
  // 실제 클릭(사용자 제스처) 안에서 호출해야 브라우저가 권한 팝업을 띄워준다.
  async function enableNotifications(): Promise<void> { setNotifPermission(await requestNotificationPermission()); }
  // 로컬 경로와 GitHub 저장소를 선택할 수 있는 프로젝트 생성 화면을 연다.
  function addProject(): void { setShowProjectDialog(true); }
  // 생성·재활성화한 프로젝트를 최신 목록에서 선택하고 채팅 탭으로 이동한다.
  async function openProject(target: Json): Promise<void> {
    const data = await api("/projects");
    const nextProjects = data.projects || [];
    const next = nextProjects.find((item: Json) => item.id === target.id) || target;
    setProjects(nextProjects.some((item: Json) => item.id === next.id) ? nextProjects : [next, ...nextProjects]);
    tabRef.current = "chat";
    setTab("chat");
    selectProject(next);
  }
  // 메시지 속 채팅 링크(chat:번호, 입력창의 "#채팅" 멘션이 삽입)를 눌러 프로젝트가 다르더라도
  // 그 채팅으로 바로 이동한다. popstate 핸들러의 크로스 프로젝트 전환 로직과 같은 순서를 따른다:
  // 이미 로드된 채팅 목록에 있으면 즉시 전환하고, 없으면 단건 조회로 소속 프로젝트를 확인해 전환한다.
  async function openChatById(chatId: number): Promise<void> {
    leftWorkRef.current = null;
    if (chatRef.current?.id === chatId) return selectTab("chat");
    logChatTrace("openChatById:start", { chatId, currentChatId: chatRef.current?.id ?? null });
    selectionVersionRef.current += 1;
    tabRef.current = "chat";
    setTab("chat");
    fileTargetRef.current = null;
    setFileTarget(null);
    const known = chats.find((item: Json) => item.id === chatId);
    if (known) {
      chatRef.current = known;
      setChat(known);
      clearMessages();
      setPendingChatTarget(null);
      syncNavigation("push", { tab: "chat", chatId: known.id, projectId: known.project_id ?? projectRef.current?.id ?? null, filePath: null });
      rememberLastSession(known.project_id ?? projectRef.current?.id, known.id);
      return;
    }
    chatRef.current = null;
    setChat(null);
    clearMessages();
    setPendingChatTarget(chatId);
    // 주소를 먼저 바꾼다. 받지 못해도 어떤 채팅을 열려던 것인지 남아 다시 해 볼 수 있다.
    syncNavigation("push", { tab: "chat", chatId, projectId: null, filePath: null });
    const found = await openTargetChat(chatId);
    if (found?.state === "gone") window.alert(found.message);
    const opened = chatRef.current as Json | null;
    if (opened?.id !== chatId) return;
    syncNavigation("replace", { chatId, projectId: opened.project_id });
    // selectChat처럼 마지막 세션을 저장해 새로고침·loadCore가 옛 프로젝트로 되돌리지 않게 한다(#102).
    rememberLastSession(opened.project_id, chatId);
  }
  // 컴퓨터 이상 알림을 눌렀을 때 그 컴퓨터의 상세 창을 연다(#273). 한 대뿐이면 컴퓨터 탭이 없어 설정에서 연다.
  async function openComputerAlert(link: number): Promise<void> {
    try {
      const target = await api(`/federation/computer-alerts/${link}`);
      setFocusedComputer(String(target.computerId));
      selectTab(target.alone ? "settings" : "computers");
    } catch (error: any) {
      window.alert(error?.message || t("알림의 컴퓨터를 찾을 수 없습니다."));
    }
  }
  // 알림의 채팅을 연다. 연결된 컴퓨터의 채팅이면 그 컴퓨터로, 이 서버의 채팅이면 이 컴퓨터로 먼저 바꾼다(#155).
  async function openNotificationChat(number: number): Promise<void> {
    if (isComputerAlertLink(number)) return openComputerAlert(number);
    let target: { nodeId: string | null; chatId: number } = { nodeId: null, chatId: number };
    if (isRemoteChatLink(number)) {
      try {
        target = await api(`/federation/chat-links/${number}`);
      } catch (error: any) {
        window.alert(error?.message || t("알림의 채팅을 찾을 수 없습니다."));
        return;
      }
    }
    // 웹사이트·백업 알림은 채팅이 아니라 그 컴퓨터의 확인 화면을 연다(#278).
    if (target.chatId === WATCH_LINK) { setFocusedWatch({ nodeId: target.nodeId }); selectTab("settings"); return; }
    return openChatOnComputer(target.nodeId, target.chatId);
  }
  // 어느 컴퓨터의 채팅이든 연다. 다른 컴퓨터면 그 컴퓨터로 먼저 바꾼다(null이면 이 컴퓨터).
  async function openChatOnComputer(nodeId: string | null, chatId: number): Promise<void> {
    if (nodeId === activeNodeIdRef.current) return openChatById(chatId);
    showLocation({ nodeId, tab: "chat", chatId, projectId: null, filePath: null });
  }
  // 다른 컴퓨터의 채팅을 여는 링크는 페이지를 새로 불러오지 않고 앱 안에서 바꾼다(#251). 새 탭으로 여는 동작은 브라우저에 맡긴다.
  useEffect(() => {
    const open = (event: MouseEvent): void => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = computerChatFromLink(event.target instanceof Element ? event.target.closest("a")?.getAttribute("href") : null);
      if (!target) return;
      event.preventDefault();
      void openChatOnComputer(target.nodeId, target.chatId);
    };
    document.addEventListener("click", open);
    return () => document.removeEventListener("click", open);
  });
  const pendingChatLink = useRef(notificationLinkFromLocation());
  useEffect(() => {
    if (loading || !user || pendingChatLink.current === null) return;
    const link = pendingChatLink.current;
    pendingChatLink.current = null;
    void openNotificationChat(link);
  }, [loading, user?.id]);
  // 알림을 누른 Android 앱이 이 함수로 채팅을 연다. 매 렌더의 최신 함수를 가리키게 다시 등록한다(#151).
  useEffect(() => {
    const open = (chatId: number): void => { if (Number.isInteger(chatId) && chatId > 0) void openNotificationChat(chatId); };
    window.__webAgentManagerOpenChat__ = open;
    return () => { if (window.__webAgentManagerOpenChat__ === open) delete window.__webAgentManagerOpenChat__; };
  });
  // 채팅의 프로젝트 파일 링크를 파일 탭의 정확한 경로 탐색 요청으로 변환한다. line이 있으면(파일
  // 미리보기의 줄 링크로 채팅에 걸어둔 참조) 그 줄로 스크롤·강조까지 이어간다.
  function openProjectFile(path: string, line?: number): void {
    if (!project) return;
    const nextTarget = { projectId: project.id, path, line: line ?? null, requestId: Date.now() };
    fileTargetRef.current = nextTarget;
    setFileTarget(nextTarget);
    tabRef.current = "files";
    setTab("files");
    syncNavigation("push", { tab: "files", projectId: project.id, filePath: path });
  }
  // 파일 미리보기의 특정 줄을 채팅에 연결한다. 기존 채팅을 골랐으면 그 채팅으로(프로젝트가 달라도)
  // 이동하고, provider를 골랐으면 현재 프로젝트에 새 채팅을 만든 뒤, 두 경우 모두 입력창에
  // "[경로:줄](경로#L줄)" 참조를 채워 넣어 사용자가 확인하고 보낼 수 있게 한다.
  async function linkFileLineToChat(filePath: string, line: number, target: { chatId: number } | { provider: string; accountId?: number | null }): Promise<void> {
    if ("chatId" in target) await openChatById(target.chatId);
    else if (!await createChat(target.provider, target.accountId ?? null)) return;
    const href = `${filePath.split("/").filter(Boolean).map(encodeURIComponent).join("/")}#L${line}`;
    setComposerPrefill({ requestId: Date.now(), text: `[${filePath}:${line}](${href})` });
  }
  // 파일 탭 안의 폴더·미리보기 이동도 브라우저 뒤로가기로 복원되도록 기록한다.
  function navigateFile(path: string): void {
    if (!project) return;
    const nextTarget = { projectId: project.id, path, requestId: Date.now() };
    fileTargetRef.current = nextTarget;
    syncNavigation("push", { tab: "files", projectId: project.id, filePath: path });
  }
  // 실제로 지우지 않고 목록에서만 숨긴다(서버가 active=0으로 표시, 채팅 기록은 보존).
  async function deleteProject(target: Json): Promise<void> {
    const message = target.chat_count > 0 ? t("\"{name}\" 프로젝트를 목록에서 삭제할까요? 채팅 {count}개는 삭제되지 않고 보존됩니다.", { name: target.name, count: target.chat_count }) : t("\"{name}\" 프로젝트를 목록에서 삭제할까요?", { name: target.name });
    if (!window.confirm(message)) return;
    await api(`/projects/${target.id}`, { method: "DELETE" });
    if (project?.id === target.id) selectProject(null);
    await loadCore();
  }
  // 재시작하는 순간에 물어 꺼진 것으로 적은 컴퓨터가 다시 답하면, 프로젝트를 다시 읽어 되돌린다.
  const reviveComputer = (nodeId: string | null): void => {
    if (nodeId === null || remoteProjectsByNode[nodeId]?.online !== false) return;
    void readComputerProjects(nodeId).then((entry) => setRemoteProjectsByNode((current) => entry.online && current[nodeId]?.online === false ? { ...current, [nodeId]: entry } : current));
  };
  const { chats: otherComputerChats, approvals: otherComputerApprovals, forgetApproval, lastSeen: lastSeenChats, remember: rememberChats } = useOtherComputerChats(connectedComputers, activeNodeId, user?.role === "admin" && !temporary, reviveComputer);
  const activeComputer = connectedComputers.find((node) => node.id === activeNodeId) ?? null;
  const computerProjectGroups = useMemo<ComputerProjectGroup[]>(() => {
    const localProjects = activeNodeId === null ? projects : localProjectsSnapshot.projects;
    const localDefaultPath = activeNodeId === null ? defaultProjectPath : localProjectsSnapshot.defaultPath;
    const groups: ComputerProjectGroup[] = [
      { nodeId: null, name: t("이 컴퓨터"), defaultPath: localDefaultPath, projects: localProjects, online: true },
    ];
    for (const node of connectedComputers) {
      if (activeNodeId === node.id) {
        groups.push({ nodeId: node.id, name: node.name, defaultPath: defaultProjectPath, projects, online: true });
      } else {
        const cached = remoteProjectsByNode[node.id];
        groups.push({ nodeId: node.id, name: node.name, defaultPath: cached?.defaultPath || "", projects: cached?.projects || [], online: cached?.online ?? true });
      }
    }
    return groups;
  }, [activeNodeId, projects, defaultProjectPath, localProjectsSnapshot, connectedComputers, remoteProjectsByNode]);
  // 같은 이름의 프로젝트를 둔 다른 컴퓨터의 채팅도 한 목록에 보여준다(#297).
  const sameProjectId = (group: ComputerProjectGroup): number | null => {
    if (!project) return null;
    if (group.nodeId === activeNodeId) return Number(project.id);
    const matched = project.projectless ? [] : group.projects.filter((item) => !item.projectless && item.name === project.name);
    return matched.length === 1 ? Number(matched[0].id) : null;
  };
  const projectElsewhere = useProjectChatsElsewhere(computerProjectGroups.filter((group) => group.nodeId !== activeNodeId && group.online).flatMap((group) => {
    const projectId = sameProjectId(group);
    return projectId === null ? [] : [{ nodeId: group.nodeId, computer: computerLabel(group.nodeId, connectedComputers), projectId }];
  }));
  // 대화 검색은 보고 있는 컴퓨터와 상관없이 모든 컴퓨터에서 찾는다.
  const searchPlaces = computerProjectGroups.map((group) => ({ nodeId: group.nodeId, computer: computerLabel(group.nodeId, connectedComputers), projectId: sameProjectId(group) }));
  // 다른 컴퓨터에서 이미 받아 둔 프로젝트와 채팅을 찾는다.
  seenOnComputersRef.current = (nodeId) => ({
    projects: computerProjectGroups.find((group) => group.nodeId === nodeId)?.projects ?? [],
    chats: [...projectElsewhere.filter((item) => item.nodeId === nodeId).map((item) => item.chat), ...(lastSeenChats(nodeId)?.chats ?? [])],
    active: lastSeenChats(nodeId),
  });
  // 권한 요청과 사람이 봐야 하는 채팅을 모든 컴퓨터에서 모은다(#297).
  const attention = useMemo(() => {
    const several = connectedComputers.length > 0;
    const label = (provider: string): string => providers.find((item) => item.id === provider)?.label || provider;
    const projectName = (nodeId: string | null, id: unknown): string => computerProjectGroups.find((group) => group.nodeId === nodeId)?.projects.find((item) => Number(item.id) === Number(id))?.name || "";
    const pending = approvals.filter(needsAnswer);
    const here = several ? computerLabel(activeNodeId, connectedComputers) : "";
    const requests: AttentionRequest[] = [...pending.map((item) => ({ nodeId: activeNodeId, computer: here, item })), ...otherComputerApprovals]
      .map((entry) => ({ ...entry, project: projectName(entry.nodeId, entry.item.chat_project_id), provider: label(entry.item.provider) }));
    const alerts: AttentionAlert[] = [...allProjectActiveChats.map((item) => ({ nodeId: activeNodeId, computer: here, chat: item, activity: chatActivity(item, approvals) })), ...otherComputerChats]
      .filter((entry) => ["rate-limited", "error"].includes(entry.activity.className)).map((entry) => ({ ...entry, provider: label(entry.chat.provider) }));
    return { requests, alerts, count: requests.length + alerts.length };
  }, [approvals, otherComputerApprovals, otherComputerChats, allProjectActiveChats, computerProjectGroups, connectedComputers, activeNodeId, providers]);
  // 마지막 요청까지 답하면 창을 닫는다.
  useEffect(() => { if (showAttention && !attention.count) dismissAttention(); }, [showAttention, attention.count]);
  const workspaceKey = activeNodeId ?? "local";
  const appUpdate = useAppUpdate(Boolean(user));
  if (loading) return <div className="splash">web-agent-manager</div>;
  if (!user) return <Login onLogin={(data) => {
    setComposerDrafts({});
    setCsrfToken(data.csrfToken);
    setUser(data.user);
    setTemporary(!!data.temporary);
    if (data.user?.role === "admin" && !data.temporary) {
      const requestedNode = navigationFromLocation().nodeId;
      if (requestedNode) {
        setActiveFederationNode(requestedNode);
        activeNodeIdRef.current = requestedNode;
        setActiveNodeId(requestedNode);
      }
    }
  }} />;
  // 설치에도 본인 확인이 필요하므로 필수 업데이트 화면에서도 같은 안내창을 띄운다.
  const securityDialog = securityBlock && <SecurityBlockDialog key={`${securityBlock.reason}:${securityBlock.message}`} request={securityBlock} temporary={temporary} onClose={closeSecurityBlock} />;
  if (appUpdate.status?.required) return <><RequiredUpdateScreen status={appUpdate.status} admin={user.role === "admin" && !temporary} onStatus={appUpdate.setStatus}
    onLogout={() => { void api("/auth/logout", { method: "POST" }).catch(() => undefined).then(() => window.location.reload()); }} />{securityDialog}</>;
  const testOnly = user.access_scope === "test_only";
  // 위쪽 메뉴에 모든 프로젝트의 답변 필요·작업 중 채팅 수를 보여준다(#130).
  const activeStates = allProjectActiveChats.map((item) => ({ chat: item, state: chatActivity(item, approvals).className }));
  // 휴대폰의 채팅 화면에서는 지금 보는 채팅 밖에서 기다리는 것만 센다. 이 채팅의 요청은 대화 안에 보인다.
  const attentionOutside = attention.requests.filter((item) => item.nodeId !== activeNodeId || Number(item.item.chat_id) !== Number(chat?.id)).length
    + attention.alerts.filter((item) => item.nodeId !== activeNodeId || Number(item.chat.id) !== Number(chat?.id)).length;
  const workingChatCount = activeStates.filter((item) => ["working", "background"].includes(item.state)).length
    + otherComputerChats.filter((item) => ["working", "background"].includes(item.activity.className)).length;
  const visibleChatViewMode = chat?.interactive_transport === "app_server"
    ? "chat"
    : effectiveChatViewMode(user.role, user.chat_view_mode);
  return <CanAnswerApprovals.Provider value={user.role === "admin"}><div className={`app-shell tab-${tab}`}><header><div className="brand"><span style={brandMarkSlotStyle}><BrandMark /></span><div><b>web-agent-manager</b><small>Agent workspace</small></div></div>
    {/* 메뉴마다 숨기거나 보이면 메뉴 줄이 좌우로 움직이므로 늘 보여준다(#139). */}
    <div className="project-bar">
      {/* 컴퓨터는 고르지 않고 연 채팅이나 프로젝트를 따라간다. 어디 것인지 이름만 보인다(#297, #311). */}
      {connectedComputers.length > 0 && <>
        <span className="project-bar-label">{t("컴퓨터")}</span>
        <span className="computer-select computer-name">{computerLabel(activeNodeId, connectedComputers)}</span>
      </>}
      <span className="project-bar-label">{t("작업 프로젝트")}</span>
      {connectedComputers.length > 0
        ? <select
            aria-label={t("작업 프로젝트")}
            disabled={testOnly}
            value={project ? `${activeNodeId ?? "local"}:${project.id}` : ""}
            onChange={(event) => {
              const raw = event.target.value;
              if (!raw) { selectProject(null); return; }
              const split = raw.lastIndexOf(":");
              const targetKey = raw.slice(0, split);
              const targetProjectId = Number(raw.slice(split + 1));
              selectComputerProject(targetKey === "local" ? null : targetKey, targetProjectId);
            }}
          >
            <option value="">{t("프로젝트 선택")}</option>
            {computerProjectGroups.map((group) => (
              <optgroup key={group.nodeId ?? "local"} label={group.online ? group.name : t("{name} (오프라인)", { name: group.name })}>
                {group.projects.map((item) => (
                  <option value={`${group.nodeId ?? "local"}:${item.id}`} key={`${group.nodeId ?? "local"}:${item.id}`}>
                    {projectOptionLabel(item, group.defaultPath)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        : <select aria-label={t("작업 프로젝트")} disabled={testOnly} value={project?.id || ""} onChange={(event) => selectProject(projects.find((item) => item.id === Number(event.target.value)) || null)}><option value="">{t("프로젝트 선택")}</option>{projects.map((item) => <option value={item.id} key={item.id}>{projectOptionLabel(item, defaultProjectPath)}</option>)}</select>}
      {!testOnly && <button className="project-add" aria-label={t("프로젝트")} onClick={addProject}><FolderPlus size={16} /><span>{t("프로젝트 추가")}</span></button>}
      {project && !project.projectless && !testOnly && <button type="button" className="project-delete" title={t("목록에서 프로젝트 삭제")} aria-label={t("프로젝트 삭제")} onClick={() => void deleteProject(project)}><Trash2 size={16} /></button>}
    </div>
    <nav>{TABS.filter((item) => item !== "computers" || allComputers.length > 0).map((item) => <button key={item} className={tab === item ? "active" : ""} onClick={() => selectTab(item)}>{React.createElement(TAB_ICONS[item], { size: 16, "aria-hidden": true })}<span>{TAB_LABELS[item]}</span></button>)}</nav><div className="header-meta">{attention.count > 0 && <button type="button" className="header-attention" aria-haspopup="dialog" aria-expanded={showAttention} title={t("모든 컴퓨터의 권한 요청 보기")} onClick={() => showAttention ? dismissAttention() : setShowAttention(true)}>{t("답변 필요 {count}", { count: attention.count })}</button>}<span className="live">{t("작업 중 {count}", { count: workingChatCount })}</span>{testOnly && <span className="test-only-badge">{t("테스트 전용")}</span>}<span className="header-user">{user.username}</span></div></header>
    <AgentIntegrationNotice key={`integration:${workspaceKey}`} user={user} />
    {error && <div className="global-error" onClick={() => setError("")}>{error}</div>}
    <main id={WAM_PAGE_ID} className={`main${tab === "chat" ? " main-chat" : ""}${tab === "chat" && visibleChatViewMode === "terminal" ? " main-chat-terminal" : ""}`}>
      <ScreenErrorBoundary resetKey={`${workspaceKey}:${tab}:${chat?.id ?? ""}`}>
      {tab === "overview" && <Overview key={`overview:${workspaceKey}`} user={user} temporary={temporary} deploymentSecurity={deploymentSecurity} providers={providers} usage={usage} connectedComputers={connectedComputers} system={system} runtime={runtime} projects={projects} activeChats={allProjectActiveChats} otherComputerChats={otherComputerChats} openComputerChat={openChatOnComputer} requests={attention.requests} approvals={approvals} decide={decideOn} openChat={(id: number) => void openChatById(id)} refresh={loadCore} />}
      {tab === "chat" && <ChatView key={`chat:${workspaceKey}`} chatLoad={chatLoad} onReloadChat={clearMessages} chatPick={chatPick} onRetryPick={() => void retryChatPick()} listState={chatListStateRef.current} catchUp={catchUp} onRetryCatchUp={() => void refetchCurrentMessages().catch(failCatchUp)} user={user} temporary={temporary} chatViewMode={visibleChatViewMode} changeChatViewMode={changeChatViewMode} providers={providers} accounts={accounts} project={project} projects={projects} setProject={selectProject} addProject={addProject} deleteProject={deleteProject} chats={chats} unloadedChatCount={Math.max(0, chatTotal - chats.length)} loadMoreChats={loadMoreChats} activeChats={allProjectActiveChats} otherComputerChats={otherComputerChats} projectElsewhere={projectElsewhere} attentionCount={attentionOutside} onOpenAttention={() => setShowAttention(true)} onOpenComputerChat={openChatOnComputer} selectedChat={chat} setSelectedChat={selectChat} refreshChats={refetchChats} createChat={createChat} openNewChat={openNewChat} send={send} stop={stop} interrupt={interrupt} cycleMode={cycleMode} startChat={startChat} forkChat={forkChat} continueChat={continueChat} rewindChat={rewindChat} messages={messages} queuedPrompts={queuedPrompts} editQueuedPrompt={editQueuedPrompt} cancelQueuedPrompt={cancelQueuedPrompt} sendQueuedPromptNow={sendQueuedPromptNow} cliQueue={chat?.busy ? cliQueue : EMPTY_CLI_QUEUE} sendCliQueueNow={sendCliQueueNow} promptSuggestion={chat?.busy ? null : promptSuggestion} hasMoreMessages={hasMoreMessages} loadMoreMessages={loadMoreMessages} usage={usage} busy={!!chat?.busy} socket={socket} approvals={approvals} decide={decide} scrollState={chatScrollStateRef.current} sessionBackups={sessionBackups} backupChat={backupChat} deleteChats={deleteChats} restoreBackup={restoreBackup} deleteBackup={deleteBackup} onOpenProjectFile={openProjectFile} onLinkFileLine={linkFileLineToChat} onOpenChat={openChatById} onOpenSearchResult={openSearchResult} searchPlaces={searchPlaces} messageFocus={messageFocus} hasNewerMessages={newerChatId !== null && newerChatId === chat?.id} loadNewerMessages={loadNewerMessages} returnToLatestMessages={returnToLatestMessages} composerPrefill={composerPrefill} clearComposerPrefill={() => setComposerPrefill(null)} composerDrafts={composerDrafts} setComposerDraft={setComposerDraft} activeNodeId={activeNodeId} activeComputerName={activeComputer?.name ?? null} computers={allComputers} computerProjectGroups={computerProjectGroups} connectedComputers={connectedComputers} onSelectComputerProject={selectComputerProject} onOpenGit={() => selectTab("git")} />}
      {tab === "files" && <FilesView key={`files:${workspaceKey}`} project={project} chat={chat} target={fileTarget} onNavigate={navigateFile} providers={providers} projects={projects} onLinkFileLine={linkFileLineToChat} onBackToChat={() => selectTab("chat")} />}
      {tab === "instructions" && <InstructionsView key={`instructions:${workspaceKey}`} project={project} chat={chat} canManage={user?.role === "admin"} />}
      {tab === "git" && <GitView key={`git:${workspaceKey}`} project={project} user={user} chat={chat} providers={providers} refreshChats={refetchChats} onOpenProject={(next) => void openProject(next)} openNewChat={openNewChat} />}
      {tab === "schedules" && <SchedulesView key={`schedules:${workspaceKey}`} user={user} project={project} projects={projects} providers={providers} accounts={accounts} onOpenChat={(id: number) => void openChatById(id)} />}
      {tab === "tools" && <ToolsView key={`tools:${workspaceKey}`} project={project} />}
      {tab === "settings" && <SettingsView updateAvailable={Boolean(appUpdate.status?.choices?.length || appUpdate.status?.localBuilds?.version)} previewAvailable={Boolean(appUpdate.status?.preview && appUpdate.status.canInstall)} user={user} slack={slack} ntfy={ntfy} temporary={temporary} notificationPermission={notifPermission} notificationsSupported={typeof Notification !== "undefined"} onEnableNotifications={enableNotifications} onOpenCliAuth={() => setShowCliAuth(true)} onSignedOut={requireLogin} connectedComputers={allComputers} refreshConnectedComputers={refreshConnectedComputers} onProvidersChanged={loadCore} onOpenChat={(nodeId, chatId) => void openChatOnComputer(nodeId, chatId)} focusedComputer={focusedComputer} onComputerFocused={clearFocusedComputer} focusedWatch={focusedWatch} onWatchFocused={() => setFocusedWatch(null)} />}
      </ScreenErrorBoundary>
    </main>
    {tab === "computers" && allComputers.length > 0 && <main id={`${WAM_PAGE_ID}-computers`} className="main federation-view-main"><ConnectedComputersView nodes={allComputers} onOpenWorkspace={selectComputer} onOpenChat={(nodeId, chatId, messageId = null) => void openSearchResult(chatId, messageId, nodeId)} onRestoreBackup={(nodeId, id) => restoreBackup(id, nodeId, false)} focus={focusedComputer} onFocused={clearFocusedComputer} onAccess={updateAccess} /></main>}
    {securityDialog}
    <ProjectDialog key={`project-dialog:${workspaceKey}`} open={showProjectDialog} defaultPath={defaultProjectPath} defaultWorkspacePath={defaultWorkspacePath || defaultProjectPath} onClose={() => setShowProjectDialog(false)} onProject={(next) => void openProject(next)} />
    <CliAuthPanel open={showCliAuth} user={user} socket={socket} onClose={() => setShowCliAuth(false)} onRequireOpen={() => setShowCliAuth(true)} onPendingChange={setCliAuthPending} />
    <ImageLightboxHost />
    {showMobileMore && <>
      <button type="button" className="mobile-more-backdrop" aria-label={t("더보기 닫기")} onClick={() => dismissMobileMore()} />
      <section id="mobile-more-menu" className="mobile-more-sheet" role="dialog" aria-modal="true" aria-label={t("더보기")}>
        <div className="mobile-more-head"><div><strong>{t("더보기")}</strong><small>{t("관리 화면과 설정")}</small></div><button type="button" aria-label={t("더보기 닫기")} onClick={() => dismissMobileMore()}><X size={20} /></button></div>
        <div className="mobile-more-grid">{MOBILE_MORE_TABS.filter((item) => item !== "computers" || allComputers.length > 0).map((item) => <button type="button" key={item} className={`${tab === item ? "active" : ""}${item === "settings" && cliAuthPending ? " pending" : ""}`.trim()} onClick={() => dismissMobileMore(() => selectTab(item))}>{React.createElement(TAB_ICONS[item], { size: 20, "aria-hidden": true })}<span><b>{TAB_LABELS[item]}</b><small>{item === "settings" && cliAuthPending ? t("CLI 로그인 필요") : MOBILE_MORE_DESCRIPTIONS[item]}</small></span>{item === "settings" && cliAuthPending && <i aria-hidden="true" />}</button>)}</div>
      </section>
    </>}
    {showAttention && attention.count > 0 && <AttentionPanel requests={attention.requests} alerts={attention.alerts} decide={decideOn} onClose={() => dismissAttention()}
      openChat={(nodeId, chatId) => dismissAttention(() => void openChatOnComputer(nodeId, chatId))} />}
    {/* 모바일은 핵심 3개와 더보기만 고정한다. 나머지는 위 시트에서 같은 탭 상태로 이동한다. */}
    <nav className="mobile-tabbar" aria-label={t("주요 탭")}>{MOBILE_PRIMARY_TABS.map((item) => <button type="button" key={item} className={tab === item ? "active" : ""} onClick={() => showMobileMore ? dismissMobileMore(() => selectTab(item)) : selectTab(item)}>{React.createElement(TAB_ICONS[item], { size: 19, "aria-hidden": true })}<span>{TAB_LABELS[item]}</span></button>)}<button type="button" className={`mobile-more-trigger${showMobileMore || MOBILE_MORE_TABS.includes(tab) ? " active" : ""}`} title={cliAuthPending ? t("CLI 인증 필요") : t("관리 화면 더보기")} aria-expanded={showMobileMore} aria-controls="mobile-more-menu" onClick={() => showMobileMore ? dismissMobileMore() : setShowMobileMore(true)}><Menu size={20} aria-hidden="true" /><span>{t("더보기")}</span>{cliAuthPending && <i className="mobile-auth-dot" aria-hidden="true" />}</button></nav>
  </div></CanAnswerApprovals.Provider>;
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><ScreenErrorBoundary resetKey="app"><App /></ScreenErrorBoundary></React.StrictMode>);
