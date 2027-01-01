import type { StartupBlocker } from "./startup-screen";
import type { OpenElsewhere } from "../../shared/cross-session";
import type { CliSendNowKey } from "./cli-queue";
import type { Provider, UsageRecord } from "../../shared/types";
import type { ProviderUsageCollector } from "./usage-collector";
import type { ProviderModelOptionsCollector } from "./model-options-collector";
import { phrase } from "../../shared/i18n";

export interface ProviderLaunch {
  command: string;
  args: string[];
  env?: Record<string, string>;
  // 직접 터미널에서 붙여넣기를 받지 못하는 CLI에 줄바꿈으로 보낼 키(#246).
  newlineKey?: string;
}

// 활성 project profile에서 검증한 채팅별 실행 제약이다. 공급자 adapter는 이 값만 CLI argv로
// 변환하며 원본 JSON을 직접 해석하지 않는다. profile이 없는 기존 채팅은 undefined를 받아 기존
// 실행 계약을 유지한다.
export interface ProviderLaunchProfile {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalMode: "on-request" | "never";
  model: string | null;
  reasoningEffort: string | null;
  additionalWritePaths: string[];
  allowedTools: string[];
  disallowedTools: string[];
}

export interface HistoryTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  // 그 가운데 5분 캐시 몫(알려 줄 때만). 1시간 캐시와 단가가 다르다(#238).
  cacheCreation5mInputTokens?: number;
  cacheReadInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

// 공급자의 실제 과금 단위(API 응답·모델 호출·턴) 토큰 사용량. 화면 메시지와 단위가 달라
// 메시지에 붙인 usage로 집계하면 중복·누락이 생겨, 토큰 기록은 이 목록을 따로 쓴다(#134).
export interface HistoryTokenEvent extends HistoryTokenUsage {
  // 같은 과금 단위를 다시 읽어도 같은 값이 되는 키. 반드시 "{provider}:"로 시작한다.
  key: string;
  // 공급자가 기록한 실제 발생 시각(ISO).
  occurredAt: string;
  // 이 과금 단위의 모델. 없으면 세션 모델을 쓴다.
  model?: string | null;
}

// 과금 단위 이벤트를 키 기준으로 누적한다. 같은 키가 다시 오면 시각은 처음 값, 수치·모델은 최신 값으로 둔다.
// 같은 키는 연달아 기록되므로(Claude 응답의 분할 레코드) 전체 대신 최근 이벤트만 거슬러 찾는다.
export function upsertTokenEvent(events: HistoryTokenEvent[], event: HistoryTokenEvent): void {
  let index = -1;
  for (let cursor = events.length - 1; cursor >= Math.max(0, events.length - 50); cursor -= 1) {
    if (events[cursor].key === event.key) { index = cursor; break; }
  }
  if (index < 0) { events.push(event); return; }
  events[index] = { ...event, occurredAt: events[index].occurredAt, model: event.model ?? events[index].model };
}

export interface HistoryMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  kind: string;
  content: string;
  createdAt: string;
  // 다음 질문 뒤에도 지난 오류가 사용량 한도였는지 알 수 있게 한다.
  usageLimit?: boolean;
  tokenUsage?: HistoryTokenUsage;
  // 다른 세션이 보낸 메시지(kind: "peer_message")면 그 세션의 이름(#295).
  sender?: string | null;
  // 공급자가 턴 ID를 기록하는 경우(예: Codex rollout의 turn_id) 특정 턴 기준 네이티브 분기·되감기에 쓴다.
  turnId?: string | null;
}

// 다음 질문으로 넘어간 턴의 끝. 마지막 질문의 끝은 세션의 turnEndedAt 등에 있다(#400).
export interface PastTurnEnd {
  questionId: string;
  turnEndedAt: string;
  limitNotice?: string | null;
  turnInterrupted?: boolean;
  turnFailed?: boolean;
}

export interface HistorySession {
  provider: Provider;
  sessionId: string;
  cwd: string;
  title: string;
  historyFile: string;
  createdAt: string;
  updatedAt: string;
  messages: HistoryMessage[];
  // JSONL 자체에 기록된 실제 모델명(있다면). 터미널 배너 화면 파싱은 타이밍에 의존적이라 한 번 놓치면
  // 재시도가 없었는데, 이 값은 새 메시지가 기록될 때마다 갱신되므로 훨씬 안정적인 소스다.
  model?: string | null;
  // 가장 최근 턴이 끝난 시각(있다면). 사용량 한도 등으로 assistant 메시지 없이 턴이 끝나도 이 값은
  // 갱신되므로, "새 assistant 메시지" 유무와 무관하게 작업중 표시를 정리하는 데 쓸 수 있다.
  turnEndedAt?: string | null;
  // 증분 파싱 경계에서 task_started·turn_context만 먼저 읽힌 경우에도 다음 메시지에 새 턴 ID를 이어 붙인다.
  currentTurnId?: string | null;
  // history_base로 상속된 마지막 누적 토큰 기준선. 증분 파싱에서 동일 누적값의 반복 token_count가
  // 분기 세션의 신규 호출로 중복 집계되지 않게 별도로 유지한다.
  lastCumulativeTokens?: number | null;
  // 공급자가 자체적으로 만들어주는, 첫 메시지 그대로보다 짧고 읽기 좋은 세션 제목(있다면). Claude는
  // 대화가 진행되며 JSONL에 aiTitle로 계속 갱신해 기록한다 — 사람이 CLI에서 /rename으로 직접 바꾼
  // 것과는 다르지만, 아직 아무도 이름을 안 바꾼 채팅에 한해 이 값으로 자동 업그레이드하면 web-agent-manager
  // 자체 제목(첫 메시지 80자 절단)보다 훨씬 낫다.
  displayTitle?: string | null;
  // 공급자가 과금 단위로 뽑은 토큰 사용량. 있으면 토큰 기록은 메시지 usage 대신 이 목록을 쓴다.
  tokenEvents?: HistoryTokenEvent[];
  // Claude 기록에 일반 줄이 빠졌는지 이어서 보기 위한 상태(#217). 공급자 코드만 읽는다.
  lost?: unknown;
  // 마지막 턴이 사용량 한도로 끝났을 때 CLI가 남긴 문구(#227).
  limitNotice?: string | null;
  // 마지막 턴이 답을 마치지 못하고 사용자가 멈춰 끝났는지. 앞서 쓴 진행 글은 답이 아니다.
  turnInterrupted?: boolean;
  // 마지막 턴이 오류로 끝났지만 이유가 기록에 없는지. 이유가 있으면 메시지로 남는다(#400).
  turnFailed?: boolean;
  // 끝을 세션에만 남기는 공급자가, 다음 질문이 이어진 턴마다 남긴 끝(#400). 끝을 메시지로 남기는 Claude에는 없다.
  pastTurnEnds?: PastTurnEnd[];
  // 기록에 질문한 때가 없어 메시지에 읽은 때를 적었는지. 그러면 질문과 턴의 끝을 시각으로 견줄 수 없다(#359).
  askedTimesUnknown?: boolean;
  // 대화가 아니라 `codex exec` 같은 한 번짜리 명령으로 실행한 기록인지(#201).
  commandRun?: boolean;
  // 턴이 끝나도 뒤에서 계속 도는 서브 에이전트 가운데 종료 기록이 아직 없는 것과, 가장 최근에 하나가 끝난 시각(#108).
  // 뒤에 띄운 명령은 사용자 결정으로 완료 알림에서 세지 않고, 화면에만 보여준다(#137).
  backgroundTasks?: HistoryBackgroundTask[];
  backgroundEndedAt?: string | null;
  backgroundCommands?: HistoryBackgroundCommand[];
  backgroundEnds?: Record<string, string>;
}

export interface HistoryBackgroundCommand {
  id: string;
  label: string;
  startedAt: string;
}

export interface HistoryBackgroundTask {
  id: string;
  startedAt: string;
}

export interface BackgroundTaskState {
  backgroundTasks: HistoryBackgroundTask[];
  backgroundEndedAt: string | null;
  backgroundCommands: HistoryBackgroundCommand[];
  // 끝난 작업과 명령의 종료 시각. 시작보다 먼저 적힌 종료 기록을 기억한다(#259).
  backgroundEnds?: Record<string, string>;
}

// 빨리 끝난 작업은 CLI가 종료를 먼저 적고 시작을 나중에 적기도 한다. 이미 끝난 것의 늦은 시작 기록인지 본다(#259).
function endedAfter(state: BackgroundTaskState, id: string, startedAt: string): boolean {
  return Date.parse(state.backgroundEnds?.[id] ?? "") > Date.parse(startedAt);
}

// 뒤에서 도는 서브 에이전트의 시작을 기록한다. 같은 작업이 다시 시작 기록을 남겨도 한 번만 센다.
export function startBackgroundTask(state: BackgroundTaskState, id: unknown, startedAt: string): void {
  if (typeof id !== "string" || !id || state.backgroundTasks.some((task) => task.id === id) || endedAfter(state, id, startedAt)) return;
  state.backgroundTasks = [...state.backgroundTasks, { id, startedAt }];
}

// 뒤에 띄운 명령의 시작을 기록한다. 이름은 화면 한 줄에 맞게 줄인다(#137).
export function startBackgroundCommand(state: BackgroundTaskState, id: unknown, label: string, startedAt: string): void {
  if (typeof id !== "string" || !id || state.backgroundCommands.some((command) => command.id === id) || endedAfter(state, id, startedAt)) return;
  state.backgroundCommands = [...state.backgroundCommands, { id, label: label.replace(/\s+/g, " ").trim().slice(0, 120) || phrase("명령"), startedAt }];
}

// 뒤에 띄운 명령의 종료를 기록한다. 완료 알림과는 관계없다.
export function endBackgroundCommand(state: BackgroundTaskState, id: unknown, endedAt: string): void {
  if (typeof id === "string" && id) state.backgroundEnds = { ...state.backgroundEnds, [id]: endedAt };
  if (state.backgroundCommands.some((command) => command.id === id)) state.backgroundCommands = state.backgroundCommands.filter((command) => command.id !== id);
}

// 뒤에서 돌던 서브 에이전트의 종료를 기록한다. 시작을 본 적 없는 ID는 종료 시각만 기억한다.
export function endBackgroundTask(state: BackgroundTaskState, id: unknown, endedAt: string): void {
  if (typeof id === "string" && id) state.backgroundEnds = { ...state.backgroundEnds, [id]: endedAt };
  if (!state.backgroundTasks.some((task) => task.id === id)) return;
  state.backgroundTasks = state.backgroundTasks.filter((task) => task.id !== id);
  state.backgroundEndedAt = endedAt;
}

export interface HistorySyncContext {
  session: HistorySession;
  last?: HistoryMessage;
  newMessages: HistoryMessage[];
  isTurnEnd: boolean;
}

export interface HistorySyncDecision {
  markBusy: boolean;
  clearBusy: boolean;
  notifyCompletion: boolean;
}

export interface ApprovalHintOption {
  index: string;
  label: string;
  description?: string;
  // 복수 선택 질문에서 터미널에 이미 체크된 항목.
  checked?: boolean;
}

// 질문에 답할 때 터미널에 차례로 보낼 입력. 이름 없는 press는 그 글자 키다(#227).
export type QuestionStep = { press: string } | { paste: string };

export interface ApprovalHint {
  // 일반 질문과 구별되는 실행 권한 및 일회성 허용 선택지가 확인된 경우에만 표시한다.
  executionPermission?: boolean;
  requestType: string;
  summary: string;
  // 화면에서 요청의 시작을 찾지 못했거나 내용이 줄어 있어 일부만 읽었다. 이 요청은 카드에서 허용할 수 없다.
  incomplete?: boolean;
  // 터미널 번호 선택형 질문(예: Antigravity ask_question)의 질문 제목과 선택지 목록.
  question?: string;
  options?: ApprovalHintOption[];
  // 여러 개를 고를 수 있는 질문. 번호 키는 체크만 하고 Enter가 제출한다(agy 실측).
  multiSelect?: boolean;
  // 터미널 플랜 사이드바 검토 화면(Claude 2.1.353 auto mode 등)에서 추출한 계획 본문 및 포커스 상태.
  plan?: string;
  planSidebarFocused?: boolean;
}

export interface ModelChoice {
  index: number;
  id: string;
  label: string;
  description?: string;
  current?: boolean;
  // 공급자 picker의 논리 선택과 그 선택이 현재 가리키는 실제 모델을 분리한다. Claude처럼
  // `Opus` alias가 새 버전으로 이동하는 공급자에서 label/id를 하드코딩하지 않고 표시할 때 쓴다.
  selectionKind?: "default" | "alias" | "exact";
  resolvedModelId?: string;
  resolvedLabel?: string;
}

export interface ModelOptions {
  provider: Provider;
  currentModel?: string | null;
  currentEffort?: string | null;
  models: ModelChoice[];
  efforts: ModelChoice[];
}

export interface TmuxIO {
  tmuxName: string;
  sendText(value: string): void;
  sendEnter(): void;
  sendLeft(): void;
  sendDown(): void;
  sendRight(): void;
  wait(milliseconds: number): Promise<void>;
  snapshot(): string;
  waitForModelMenu(part: "models" | "efforts", timeoutMs: number): Promise<boolean>;
}

export interface ProviderAdapter {
  id: Provider;
  displayLabel: string;
  usageWindowId: string;
  // 같은 기간에도 사용량이 낮게 정산될 수 있으면 true. 줄어든 값을 오래된 값으로 보고 버리지 않는다(#120).
  usageSettlesDown?: boolean;
  // 초기화 알림을 보낼 사용량 창 목록. 생략하면 대표 usageWindowId 하나만 추적한다.
  usageResetWindowIds?: string[];
  // 공급자가 실제로 제공하는 창 ID를 사용자용 공통 종류 이름(예: 5시간·주간)으로 매핑한다.
  // 알림 형식은 서버가 통일하고, 공급자별 차이는 이 데이터에만 둔다.
  usageWindowLabels?: Record<string, string>;
  // 초기화 경계에서 CLI가 잠시 숨기는 창 목록. 이전 양수 기준선의 예정 시각을 지난 뒤
  // 사라지면 초기화로 확정하고, 경계 전 누락이면 기준선만 보존한다.
  // 여기에 없는 추적 창이 사라지면 공급자 정책에서 제거된 것으로 보고 예약도 삭제한다.
  transientUsageResetWindowIds?: string[];
  cliVersionCommand: ProviderLaunch;
  // 공급자 CLI 자체 업데이트 명령. 인자를 고정 배열로 두어 웹 요청이 임의 셸 명령으로 확장되지 않게 한다.
  cliUpdateCommand?: ProviderLaunch;
  // 기본 계정(CLI 기본 설정 디렉터리)의 기록 루트. historyRootFor(null)과 같은 값이다.
  historyRoot: string;
  // 계정 슬롯의 설정 디렉터리를 받아 그 계정의 기록 루트를 계산한다. null이면 CLI 기본 경로를 쓴다.
  historyRootFor(configDir: string | null): string;
  // CLI와 데스크톱 앱이 별도 기록 폴더를 쓰는 공급자(예: Antigravity)를 위해 여러 스캔 루트를 반환한다.
  historyRootsFor?(configDir: string | null): string[];
  promptQuirks?: {
    pasteSubmitDelayMs?: number;
    verifyPromptSubmission?: boolean;
    slashCommandConfirmDelayMs?: number;
    usageCommandDelayMs?: number;
    modelMenuInitialTimeoutMs?: number;
    modelMenuConfirmDelayMs?: number;
    modelOptionsReadsEffortScreen?: boolean;
    // `/model` 메뉴를 열지 않고도 모델·추론 강도 목록을 만들 수 있는 공급자는 명령 전송 자체를 건너뛴다.
    // Grok은 CLI가 제공하는 고정 목록과 화면 테두리의 현재 값만으로 충분한데, `/model`을 보내면 메뉴가
    // 아니라 인자 입력 대기 상태(`/model <model> [effort]`)로 들어가 Esc 뒤에도 입력이 남고, 다음 조회
    // 명령이 모델 이름으로 먹혀 "Unknown model: /usage show"가 된다(실측).
    modelOptionsWithoutMenu?: boolean;
  };
  // 슬래시 명령보다 먼저 보내야 하는 준비 명령이 있으면 돌려준다. applied는 준비가 끝난 화면인지 판정한다(#107).
  slashCommandPrelude?(text: string, screen: string): { command: string; applied(screen: string): boolean } | null;
  // 새 대화에 `--session-id`로 UUID를 지정할 수 있으면 true. Codex처럼 없으면 생략한다.
  supportsNewSessionId?: boolean;
  // CLI 세션 표시 이름을 `/rename <name>`으로 변경할 수 있는 공급자만 true로 선언한다.
  supportsSessionRename?: boolean;
  // 네이티브 대화 분기(새 채팅으로 포크) 지원 여부.
  supportsFork?: boolean;
  // 특정 턴 ID 기준 네이티브 분기 지원 여부(Codex thread/fork lastTurnId).
  supportsTurnFork?: boolean;
  // 특정 턴 ID 직전으로 네이티브 되감기 지원 여부(Codex thread/revert beforeTurnId).
  supportsTurnRewind?: boolean;
  // 라이브 TUI 내장 되감기 피커 트리거 방식(Claude `/rewind`, Antigravity `Esc×2`).
  rewindTuiTrigger?: "slash_rewind" | "double_escape";
  createLaunch(cwd: string, resumeSessionId?: string, newSessionId?: string, profile?: ProviderLaunchProfile): ProviderLaunch;
  // 기존 세션을 새 세션 ID로 네이티브 분기(`--fork-session` 등)해 시작하는 실행 인자를 만든다.
  createForkLaunch?(cwd: string, sourceSessionId: string, newSessionId?: string, profile?: ProviderLaunchProfile): ProviderLaunch;
  // 분기 실행 인자가 없는 공급자(Antigravity): 원래 대화를 연 화면에 command를 넣고, since 뒤에 생긴 새 세션을 find로 찾는다(#231).
  forkInTerminal?: { command: string; find(sourceSessionId: string, since: number): { sessionId: string; historyFile: string } | null };
  // 대화가 원래 폴더를 기억하는 공급자는 이어 켜기 전에 기록의 폴더를 바꾼다. 기록 파일 위치가 바뀌면 새 위치를 돌려준다(#267).
  relocateSession?(session: { sessionId: string; historyFile: string }, from: string, to: string): string | null;
  // 사용량·모델 조회 전용 CLI에 더 가벼운 실행 모드가 있으면 일반 채팅 실행과 분리해 제공한다.
  createMonitorLaunch?(cwd: string): ProviderLaunch;
  // 추가 계정의 설정 폴더에서 첫 실행 안내를 넘긴다. trustedWorkspace는 WAM 자신의 폴더를 여는 조회용 실행에만 준다(#125).
  prepareAccountConfig?(configDir: string, trustedWorkspace?: string): void;
  // 이어 읽기를 지원하는 공급자는 endByteOffset까지만 읽는다. 다른 공급자는 무시한다.
  parseHistoryFile(file: string, endByteOffset?: number): HistorySession | null;
  // 기록 파일이 아직 없어도 이어받은 대화가 있으면 돌려준다. 분기 직후의 Antigravity 대화가 그렇다(#231).
  readUnwrittenHistory?(file: string): HistorySession | null;
  // 기록과 별도로 "아직 다 쉬는 게 아님"을 실시간으로 알려주는 공급자(Antigravity)의 값. 모르면 null이다(#108).
  hasRunningBackgroundWork?(file: string): boolean | null;
  // 기록 파일이 아닌 곳에 턴의 끝을 적는 공급자(Antigravity)의 지금 상태. 끝나지 않은 기록에서 이 값이 바뀌면 다시 읽는다(#400).
  turnState?(file: string): string;
  // 지금 켜져 있는 CLI가 시작된 시각(ms). 그 전에 띄운 명령은 CLI와 함께 사라졌다고 본다. 모르면 null.
  cliStartedAt?(file: string, sessionId: string): number | null;
  // WAM 밖에서 이 대화를 켜 둔 CLI가 지금 답변을 만드는 중인지. 켜 둔 CLI를 찾지 못하면 null(#151).
  isWorkingElsewhere?(file: string, sessionId: string): boolean | null;
  // WAM이 켜 둔 대화가 다른 앱이나 터미널에도 열려 있는지. 아니면 null(#296).
  openElsewhere?(context: { screen: string; historyFile: string | null; sessionId: string | null }): OpenElsewhere | null;
  // append-only JSONL의 새 레코드만 기존 파싱 결과에 합친다. 불완전하면 undefined로 전체 재파싱을 요청한다.
  appendHistoryLines?(file: string, previous: HistorySession, lines: string[]): HistorySession | undefined;
  evaluateHistorySync(context: HistorySyncContext): HistorySyncDecision;
  isReady(output: string): boolean;
  isBusy(output: string): boolean;
  // resume·MCP 부팅처럼 composer가 먼저 보여도 아직 입력 제출을 받아들이면 안 되는 전환 화면.
  isInitializing?(output: string): boolean;
  // 화면 하단 입력창에 남아 있는 미전송 텍스트를 돌려준다. 입력창은 있지만 비어 있으면 빈 문자열,
  // 승인·선택 메뉴처럼 입력창 자체가 없는 화면이면 null이다. isReady는 "비어 있는" 입력창만 준비로
  // 인정하므로(제출 확인이 그 성질에 의존한다) 초안이 남은 입력창을 구분하려면 이 판정이 따로 필요하다.
  readPromptDraft?(output: string): string | null;
  // 승인 카드로 다루지 않는 CLI 선택 창이 화면 맨 아래에 떠 있는지 본다. 입력을 보내지 않고 바로 이유를 알릴 때 쓴다(#205).
  isMenuOpen?(output: string): boolean;
  // 작업 중 입력이 CLI 대기열에 들어갔다는 기록(sinceMs 이후·같은 내용)이 세션 기록 파일에 있는지 본다(#103).
  // 작업 중 입력은 UserPromptSubmit 훅도 user 기록도 바로 생기지 않아 제출 증거가 따로 필요하다.
  hasQueuedPrompt?(historyFile: string, expectedPrompt: string, sinceMs: number): boolean;
  // CLI가 받아 두고 아직 시작하지 않은 글 목록. WAM 대기열과는 별개다(#133).
  readCliQueue?(context: { screen: string; historyFile: string | null }): string[];
  // 하던 작업을 멈추고 CLI 대기열을 바로 보내는 키. CLI가 화면에서 안내할 때만 돌려준다.
  cliSendNowKey?(screen: string): CliSendNowKey | null;
  parseUsage(output: string, now?: Date): Partial<UsageRecord>;
  // 계정별 구조화 사용량 조회. UsageMonitor는 이 경로를 먼저 시도하고 실패할 때만 아래 TUI
  // usageCommands/parseUsage 계약으로 폴백한다.
  collectUsage?: ProviderUsageCollector;
  // 사용량을 조회할 때마다 CLI가 외부 도구까지 새로 띄워 무거우면 켠다. 쓰지 않는 동안에는 드물게 조회한다.
  costlyUsageCheck?: boolean;
  // 모델 카탈로그도 구조화 RPC/비대화형 CLI/로컬 메타데이터를 먼저 쓰고, 실패할 때만
  // parseModelOptions용 TUI를 연다.
  collectModelOptions?: ProviderModelOptionsCollector;
  detectApproval(output: string): ApprovalHint | null;
  // 로그인·약관·첫 설정처럼 대화를 시작하기 전에 사용자의 답을 기다리는 화면인지 본다(#258).
  readStartupBlocker?(output: string): StartupBlocker | null;
  // 터미널 플랜 사이드바 등 디스크 초안 파일이 있는 경우 전체 마크다운 본문을 읽는다.
  // CLI가 빈 입력창에 미리 제안한 다음 말을 읽는다. ghost는 화면에서 옅은 글씨로 확인된 글이다(#228).
  readPromptSuggestion?(screen: string, ghost: string | null): string | null;
  // 하던 작업을 멈추는 키. 없으면 Escape를 보낸다(#227).
  interruptKey?(output: string): "Escape" | "C-c";
  // 화면에 떠 있는 질문에 답할 키를 만든다. 없으면 번호 키로 답한다. null이면 아무 키도 보내지 않는다(#227).
  answerQuestion?(output: string, selected: string[], customText: string): QuestionStep[] | null;
  // 계획 확인 화면에서 승인·수정 요청·취소에 해당하는 키를 만든다(#227).
  answerPlan?(output: string, decision: "accept" | "decline" | "cancel", feedback: string): QuestionStep[] | null;
  readPlanReviewDraft?(historyFile: string | null | undefined, sessionId: string | null | undefined): string | null;
  detectModel(output: string): string | null;
  parseModelOptions?(output: string): ModelOptions;
  isModelMenu?(output: string, part: "models" | "efforts"): boolean;
  // 모델 창이 여러 단계인 CLI에서, 어느 단계든 창이 떠 있는지 본다. 없으면 isModelMenu로 본다.
  hasOpenModelMenu?(output: string): boolean;
  // 실제 모델 메뉴에서 선택값을 적용한다. modelId는 캐시 번호가 바뀌어도 대상을 다시 찾기 위한 안정 ID다.
  // modelLabel은 목록 항목의 실제 이름(resolvedLabel). 메뉴 표기가 바뀌어 ID로 못 찾을 때의 보조 단서다(#236).
  applyModelSelection?(io: TmuxIO, modelIndex: number, effortId: string | null, modelId?: string | null, modelLabel?: string | null): Promise<void>;
  // 모델 메뉴 밖에서 추론 강도를 별도 slash 명령으로 바꾸는 공급자가 쓰는 선택 훅이다.
  effortCommand?(effortId: string): string | null;
  // 하단 상태줄의 권한 모드 문구(예: "auto mode on")를 그대로 읽어온다. 지원하지 않는 공급자는 생략 가능.
  detectPermissionMode?(output: string): string | null;
  approvalInput(decision: "accept" | "acceptForSession" | "decline" | "cancel", requestType: string): string;
  // 승인 화면의 선택지 번호가 도구·상황마다 달라지는 공급자가 쓰는 훅. 지금 떠 있는 화면을 실제로 보고
  // 보낼 키를 정한다(resolveRateLimitInput과 같은 취지를 일반 승인으로 넓힌 것). 확신할 수 없으면
  // null을 반환해야 하며, 그러면 호출부가 approvalInput의 고정 매핑으로 되돌아간다.
  resolveApprovalInput?(decision: "accept" | "acceptForSession" | "decline" | "cancel", requestType: string, output: string): string | null;
  // rate_limit_options에서 "대기"/"업그레이드"가 실제로 몇 번인지(또는 애초에 선택 메뉴가 뜨긴 한 건지)
  // 화면 내용을 보고 판단한다. 확신할 수 없으면 null을 반환해 아무 키도 보내지 않아야 한다 — 고정 번호를
  // 추측해 보내면 선택 메뉴가 없는 화면에서 그 숫자가 그대로 채팅 메시지로 전송돼버릴 수 있다.
  resolveRateLimitInput?(decision: "accept" | "acceptForSession", output: string): string | null;
  usageCommands: string[];
  // 사용량 화면이 입력창을 덮는 모달로 뜨는 공급자가 파싱 뒤 닫을 때 보낼 입력. 닫지 않으면 다음 주기의
  // 조회 명령이 입력창이 아니라 모달 단축키로 먹힌다.
  usageScreenCloseInput?: string;
  // 일반 사용량보다 드물게 확인할 상세 화면의 명령과 안전한 메뉴 진입·이탈 입력을 정의한다.
  usageDetails?: { command: string; openInput: string; timeoutMs: number; isReady(screen: string): boolean; closeInput?: string };
  // 공급자 내부 작업용 기록처럼 웹 채팅 목록에 노출하지 않을 기록 파일인지 확인한다.
  isHiddenHistoryFile?(file: string): boolean;
  // 지난번에 이미 보여주기로 판정한 기록이면 다시 열어 보지 않게 알려준다(#198).
  rememberVisibleHistoryFile?(file: string): void;
}
