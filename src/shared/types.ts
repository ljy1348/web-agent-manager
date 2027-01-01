import type { Provider } from "./providers";
export type { Provider };

export interface ProviderMeta {
  id: Provider;
  label: string;
  usageWindowId: string;
  supportsPermissionMode: boolean;
}

export type ChatStatus =
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "resuming"
  | "external"
  | "error";

export interface AuthUser {
  id: number;
  username: string;
  role: "admin" | "user";
  access_scope?: "standard" | "test_only";
  last_project_id?: number | null;
  last_chat_id?: number | null;
  chat_view_mode?: "chat" | "terminal";
}

export interface ProjectRecord {
  id: number;
  name: string;
  path: string;
  source: "manual" | "discovered";
  active: number;
  created_at: string;
  updated_at: string;
}

// 공급자 인증 계정 슬롯. config_dir가 NULL이면 CLI 기본 설정 디렉터리를 쓰는 기본 계정이다.
export interface AgentAccountRecord {
  id: number;
  provider: Provider;
  label: string;
  slug: string;
  config_dir: string | null;
  is_default: number;
  created_at: string;
  updated_at: string;
}

// 목록 화면에서 계정마다 로그인 여부와 사용 중인 채팅 수까지 함께 보여준다.
export interface AgentAccountSummary extends AgentAccountRecord {
  authenticated: boolean;
  chatCount: number;
  // 다른 계정으로 옮긴 채팅이 이 계정에 남겨 둔 대화의 수(#435)
  savedConversations: number;
}

export type UsageMonitorScope = "default" | "all";

export interface ChatRecord {
  id: number;
  project_id: number;
  provider: Provider;
  account_id: number | null;
  provider_session_id: string | null;
  tmux_name: string;
  status: ChatStatus;
  title: string;
  history_file: string | null;
  git_branch: string | null;
  worktree_path: string | null;
  last_error: string | null;
  busy: number;
  last_user_activity_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface MessageRecord {
  id: number;
  chat_id: number;
  provider_message_id: string;
  role: "user" | "assistant" | "system" | "tool";
  kind: string;
  content: string;
  created_at: string;
}

export interface UsageWindow {
  id: string;
  label: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetAt: string | null;
}

export interface UsageRecord {
  provider: Provider;
  account_id: number;
  // 같은 공급자의 카드가 여럿일 때 구분할 계정 이름. 목록을 읽을 때만 채운다(#119).
  account_label?: string | null;
  // 다른 컴퓨터의 사용량과 같은 계정인지 비교할 해시. 알 수 없으면 null이다(#121).
  account_key?: string | null;
  // macOS에서 Claude 로그인 정보를 키체인에서 읽는지. macOS가 아니거나 Claude가 아니면 없다(#207).
  claude_keychain?: "off" | "on" | "blocked" | null;
  monitor_status: "starting" | "ready" | "refreshing" | "error" | "stopped";
  data_status: "fresh" | "stale" | "unavailable";
  error_code:
    | "auth_required"
    | "timeout"
    | "parse_failed"
    | "cli_exited"
    // 이전 배포본이 저장한 Claude usage 상세 조회 제한 코드. 새 기록에는 아래 세분 코드를 쓴다.
    | "rate_limited"
    // Claude /usage 상세 endpoint가 제한됐지만 최근 응답 헤더 값은 화면에 남아 있는 상태다.
    | "usage_seeded_headers_throttled"
    // Claude /usage 상세 endpoint가 제한돼 디스크의 마지막 값을 화면에 대신 표시한 상태다.
    | "usage_seeded_persisted_throttled"
    // 제한 응답은 아니지만 상세 갱신에 실패해 최근 응답 헤더 값을 표시한 상태다.
    | "usage_seeded_headers_refresh_failed"
    // 제한 응답은 아니지만 상세 갱신에 실패해 디스크의 마지막 값을 표시한 상태다.
    | "usage_seeded_persisted_refresh_failed"
    // 사용할 seed도 없이 Claude /usage 상세 endpoint 자체가 제한된 상태다.
    | "usage_endpoint_throttled"
    // Claude /usage가 아직 로딩 중이라 숫자의 출처가 확정되지 않은 상태다.
    | "usage_refreshing"
    | null;
  summary: string | null;
  used_percent: number | null;
  remaining_percent: number | null;
  reset_at: string | null;
  details_json: string | null;
  last_checked_at: string | null;
  last_success_at: string | null;
  keepalive_sent_at: string | null;
  keepalive_reason: "claude_session_missing" | "claude_session_zero" | "codex_reset_zero" | null;
}

export type NativeSubagentKind = "subagent" | "swarm";

export type NativeSubagentStatus = "working" | "waiting" | "completed" | "stopped" | "error" | "unknown";

export interface NativeSubagentSummary {
  id: string;
  provider: Provider;
  kind: NativeSubagentKind;
  parentSessionId: string;
  sessionId: string | null;
  role: string | null;
  title: string;
  description: string | null;
  model: string | null;
  depth: number;
  status: NativeSubagentStatus;
  startedAt: string | null;
  updatedAt: string | null;
  hasTranscript: boolean;
  memberName?: string | null;
}

export interface SwarmThreadSummary {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface SwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string | null;
}

export interface SwarmSummary {
  title: string;
  goalTitle: string | null;
  goalLine: string | null;
  tasks: Record<string, string>;
  threads: SwarmThreadSummary[];
  boardMessages: SwarmBoardMessage[];
  memberCount: number;
  workingCount: number;
}

export interface NativeSubagentMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  kind: string;
  content: string;
  createdAt: string;
}

export interface NativeSubagentDetail {
  subagent: NativeSubagentSummary;
  messages: NativeSubagentMessage[];
  finalOutput: string | null;
}

export type QueuedPromptStatus = "queued" | "sending" | "failed";

// CLI가 받아 두고 아직 시작하지 않은 글. canSendNow는 CLI가 바로 보내기 단축키를 안내하고 있는지다(#133).
export interface CliQueueState {
  items: string[];
  canSendNow: boolean;
}

export interface QueuedPromptItem {
  id: string;
  chatId: number;
  text: string;
  status: QueuedPromptStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
