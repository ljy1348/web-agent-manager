import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { phrase } from "../../shared/i18n";
import type { ApprovalHint, BackgroundTaskState, HistoryMessage, HistorySyncContext, HistorySyncDecision, HistorySession, HistoryTokenEvent, HistoryTokenUsage, ModelChoice, ModelOptions, PastTurnEnd, ProviderAdapter, ProviderLaunch, ProviderLaunchProfile, TmuxIO, QuestionStep } from "./provider";
import { endBackgroundCommand, endBackgroundTask, startBackgroundCommand, startBackgroundTask, upsertTokenEvent } from "./provider";
import type { UsageRecord, UsageWindow } from "../../shared/types";
import { extractContent, fallbackId } from "./history-utils";
import { stripAnsi } from "../core/security";
import { isExpiredResetTime } from "./usage-utils";
import { collectGrokModelOptions, collectGrokUsage } from "./grok-usage-collector";
import { readShellModeDraft } from "./shell-mode";
import { readStartupBlocker, type StartupBlocker } from "./startup-screen";
import { grokSendNowKey, readGrokCliQueue, type CliSendNowKey } from "./cli-queue";
import type { OpenElsewhere } from "../../shared/cross-session";
import { isSameProcessAlive } from "../core/process-alive";
import { answerGrokPlan, answerGrokQuestion, grokQuestionHint, readGrokPlan, readGrokQuestion, readGrokRateLimit } from "./grok-question";
import { TextError } from "../core/text-error";

// Grok은 세션 하나를 파일이 아니라 디렉터리로 저장한다(`<기록루트>/<URL인코딩 cwd>/<세션UUID>/`).
// 대화 본문은 chat_history.jsonl, 턴 종료는 events.jsonl, 턴 토큰은 updates.jsonl에 있으므로
// 셋을 같은 세션의 입구로 받아들인다(아래 parseHistoryFile 주석 참고).
const CHAT_HISTORY_FILE = "chat_history.jsonl";
const EVENTS_FILE = "events.jsonl";
const UPDATES_FILE = "updates.jsonl";

// 사용자가 실제로 친 메시지만 이 태그로 감싸여 들어온다. 같은 user 레코드로 들어오는 <user_info>,
// <git_status>, <system-reminder> 같은 자동 주입 블록을 사람 발화로 오인하지 않기 위한 구분자다.
const USER_QUERY_PATTERN = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/;

// 승인 화면 푸터에만 나오는 선택 안내("1/4:select"). 제목·선택지 문구는 도구마다 달라지지만 이 푸터는
// 공통이라, 코드·문서 출력에 섞인 비슷한 문장을 승인 요청으로 오탐하지 않는 기준으로 쓴다.
const APPROVAL_FOOTER_PATTERN = /^\s*\d+\/\d+:select\b/;

// Windows에서는 Windows Terminal이 아니면 기호를 바꿔 그려(❯→>, ◆→♦) 승인·질문 화면을 읽지 못한다(1.0.116 실측, #246).
// WAM 화면은 원래 기호를 그대로 보여줄 수 있으므로 Windows Terminal로 알린다.
const WINDOWS_TERMINAL: Record<string, string> = process.platform === "win32" ? { WT_SESSION: "00000000-0000-4000-8000-000000000000" } : {};

// Windows의 Grok은 붙여넣기를 글자 입력으로 받고 줄바꿈(LF)을 버린다(1.0.116 실측, #246). 콘솔이 알아듣는 Shift+Enter 누름·뗌으로 줄을 바꾼다.
const WINDOWS_NEWLINE = process.platform === "win32" ? { newlineKey: "\x1b[13;28;13;1;16;1_\x1b[13;28;13;0;16;1_" } : {};

// 입력창은 테두리 안에 "│ ❯ <내용>" 형태로 그려진다(Windows는 "│ > <내용>", #246). 상태줄 위쪽에서 가장 마지막 것을 본다.
function readGrokComposer(lines: string[]): string | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = lines[index].match(/^\s*[│|]\s*[❯>]\s?(.*?)\s*[│|]\s*$/);
    if (match) return match[1].trim();
  }
  return null;
}

// 입력창의 글이 사용자가 쓴 것이 아니라 Grok이 제안한 다음 말인지 본다.
function isGrokSuggestion(lines: string[]): boolean {
  return /(?:^|\s)Tab\/→:accept suggestion\b/.test(lines.at(-1) ?? "");
}

const GROK_ALLOW_ONCE = /^Yes(?:, proceed)?\s*$/i;

// 승인 화면의 라디오 선택지 한 줄(예: "┃  2 (○) Yes, allow all edits during this session").
const APPROVAL_OPTION_PATTERN = /^\s*[┃|]?\s*(\d+)\s*\(\s*[●○]\s*\)\s*(.+?)\s*$/;

// 입력창 아래 상태줄. 응답 생성 중에만 취소 안내가 함께 뜬다.
const STATUS_BAR_PATTERN = /(?:^|\s)Shift\+Tab:mode\b/;
// 1.0.116은 취소 키를 Ctrl+c로 바꿨다. Esc만 보면 작업 중인 화면을 쉬는 것으로 읽는다(#227).
const BUSY_STATUS_PATTERN = /(?:^|\s)(?:Esc|Ctrl\+c):cancel(?:\s|$)/i;

// 입력창 아래 테두리 오른쪽에 항상 붙는 "Grok 4.6 (high) · auto" 꼬리. 모델·추론강도·권한 모드를
// 한 줄에서 같이 읽는다. 시작 배너와 달리 대화가 길어져도 화면에서 사라지지 않는다.
const MODEL_TAG_PATTERN = /─\s*(Grok\s+[^()·─]+?)\s*\(([^)]+)\)\s*(?:·\s*([a-z-]+)\s*)?─/i;

// 세션 디렉터리의 summary.json을 읽는다. 제목·모델·시각의 1차 출처다.
function readSessionSummary(directory: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(directory, "summary.json"), "utf8"));
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

interface GrokTurnEnd { at: string; interrupted: boolean; failed: boolean }

// events.jsonl에서 턴의 끝을 모두, 시작은 마지막 것의 시각만 읽는다. Grok은 chat_history.jsonl에 stop_reason 같은
// 턴 종료 표시를 남기지 않아, "응답이 실제로 끝났는지"를 알 수 있는 곳은 이 이벤트뿐이다.
function readGrokTurnEvents(directory: string): { ends: GrokTurnEnd[]; lastStartedAt: string | null } {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(directory, EVENTS_FILE), "utf8");
  } catch {
    return { ends: [], lastStartedAt: null };
  }
  const ends: GrokTurnEnd[] = [];
  let lastStartedAt: string | null = null;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes("turn_")) continue;
    try {
      const record = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof record.ts !== "string") continue;
      if (record.type === "turn_ended") ends.push({ at: record.ts, interrupted: record.outcome === "cancelled" || record.outcome === "interrupted", failed: record.outcome === "error" });
      else if (record.type === "turn_started") lastStartedAt = record.ts;
    } catch {
      continue;
    }
  }
  return { ends, lastStartedAt };
}

// 지금 턴이 끝났으면 마지막 종료 시각을, 진행 중이면 null을 돌려준다. turn_started가 있으면 마지막 시작이 마지막 종료보다
// 뒤인지로 판정한다 — 대화 압축(compaction)으로 chat_history의 사람 발화가 요약에 흡수돼 줄어들면, 발화 수와 종료 수를
// 비교하는 방식은 진행 중인 턴을 끝난 것으로 오판했다(실사용: 위임 중간 문장을 완료로 가져가고 Grok을 종료). 옛 기록처럼
// turn_started가 없으면 사람 발화 수보다 종료가 적을 때 진행 중으로 보는 기존 방식을 쓴다.
function currentGrokTurn({ ends, lastStartedAt }: ReturnType<typeof readGrokTurnEvents>, userCount: number): { turnEndedAt: string | null; turnInterrupted: boolean; turnFailed: boolean } {
  const last = ends.at(-1);
  const running = !last || (lastStartedAt ? Date.parse(lastStartedAt) > Date.parse(last.at) : userCount > ends.length);
  return { turnEndedAt: running ? null : last.at, turnInterrupted: !running && last.interrupted, turnFailed: !running && last.failed };
}

// 다음 질문이 이어진 턴의 끝을 질문한 시각으로 찾는다(#400). 시각을 모르는 옛 기록에서는 짝지을 수 없어 비워 둔다.
function pastGrokTurnEnds(ends: GrokTurnEnd[], messages: HistoryMessage[]): PastTurnEnd[] {
  const questions = messages.filter((message) => message.role === "user");
  return questions.slice(0, -1).flatMap((question, index) => {
    const from = Date.parse(question.createdAt); const until = Date.parse(questions[index + 1].createdAt);
    const end = ends.filter(({ at }) => Date.parse(at) >= from && Date.parse(at) < until).at(-1);
    return end ? [{ questionId: question.id, turnEndedAt: end.at, turnInterrupted: end.interrupted, turnFailed: end.failed }] : [];
  });
}

// Grok 숫자 필드가 유한한 0 이상일 때만 채팅 공통 usage로 가져온다.
function grokUsageNumber(usage: Record<string, unknown>, key: string): number {
  const value = usage[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

// turn_completed.usage를 Claude·Codex와 같은 HistoryTokenUsage로 바꾼다.
// 실측상 inputTokens에 캐시 읽기가 포함되고 totalTokens = input + output이라 Codex처럼 부분집합으로 둔다.
function parseGrokTurnUsage(update: Record<string, unknown>): HistoryTokenUsage | undefined {
  if (update.sessionUpdate !== "turn_completed" || !update.usage || typeof update.usage !== "object") return undefined;
  const usage = update.usage as Record<string, unknown>;
  const inputTokens = grokUsageNumber(usage, "inputTokens");
  const cachedInputTokens = grokUsageNumber(usage, "cachedReadTokens");
  const cacheCreationInputTokens = grokUsageNumber(usage, "cacheCreationTokens");
  const outputTokens = grokUsageNumber(usage, "outputTokens");
  const reasoningOutputTokens = grokUsageNumber(usage, "reasoningTokens");
  const totalTokens = grokUsageNumber(usage, "totalTokens") || inputTokens + outputTokens;
  if (!totalTokens) return undefined;
  return { inputTokens, cachedInputTokens, cacheCreationInputTokens, cacheReadInputTokens: 0, outputTokens, reasoningOutputTokens, totalTokens };
}

// turn_completed의 턴 ID(prompt_id)와 실제 완료 시각으로 토큰 기록용 과금 이벤트를 만든다.
// 대화 기록에는 시각·안정 ID가 없어, 메시지 기준으로 기록하면 재동기화마다 시각이 "지금"으로 바뀌었다(#134).
function grokTokenEvent(usage: HistoryTokenUsage, update: Record<string, unknown>, record: Record<string, unknown>): HistoryTokenEvent | null {
  if (typeof update.prompt_id !== "string" || !update.prompt_id) return null;
  const params = record.params && typeof record.params === "object" ? record.params as Record<string, unknown> : null;
  const meta = params?._meta && typeof params._meta === "object" ? params._meta as Record<string, unknown> : null;
  const millis = typeof meta?.agentTimestampMs === "number" ? meta.agentTimestampMs : typeof record.timestamp === "number" ? record.timestamp * 1000 : NaN;
  if (!Number.isFinite(millis) || millis <= 0) return null;
  return { ...usage, key: `grok:${update.prompt_id}`, occurredAt: new Date(millis).toISOString() };
}

function readGrokUpdates(directory: string): string[] {
  try {
    return fs.readFileSync(path.join(directory, UPDATES_FILE), "utf8").split("\n");
  } catch {
    return [];
  }
}

// 질문마다 실제로 보낸 때를 보낸 순서대로 읽는다. 대화 본문에는 시각이 없다. 턴 중에 끼어든 글에는 번호가 없다.
function readGrokPromptTimes(updates: string[]): Array<{ index: number | null; at: number }> {
  const times: Array<{ index: number | null; at: number }> = [];
  for (const line of updates) {
    if (!line.includes("user_message_chunk")) continue;
    try {
      const { timestamp, params } = JSON.parse(line) as { timestamp?: number; params?: { update?: { sessionUpdate?: string; _meta?: { promptIndex?: unknown } }; _meta?: { agentTimestampMs?: number } } };
      const index = params?.update?._meta?.promptIndex;
      const at = Number(params?._meta?.agentTimestampMs) || Number(timestamp) * 1_000;
      if (params?.update?.sessionUpdate === "user_message_chunk" && at > 0) times.push({ index: Number.isInteger(index) ? index as number : null, at });
    } catch {
      continue;
    }
  }
  return times;
}

// 질문에는 보낸 때를, 답과 도구 결과에는 앞선 질문의 때를 적는다. 읽은 때를 적으면 옛 글도 방금 온 글로 보인다(#359).
function attachGrokTimes(messages: HistoryMessage[], times: Array<{ index: number | null; at: number }>, startedAt: string): void {
  if (!times.length) return;
  const indexOf = (message: HistoryMessage): number | null => { const index = /^prompt-(\d+)$/.exec(message.id)?.[1]; return index === undefined ? null : Number(index); };
  // 되감은 뒤 같은 번호로 다시 물으면 뒤의 것이 지금 대화의 시각이다.
  const indexes = times.map((time) => time.index);
  const latest = indexes.reduce<number>((most, index) => Math.max(most, index ?? -1), -1);
  const last = indexes.reduce<number>((previous, index) => index ?? previous, -1);
  let at = Date.parse(startedAt) || times[0].at;
  let place = -1;
  messages.forEach((message, order) => {
    if (message.role === "user") {
      let index = indexOf(message);
      // 턴 중에 대화가 압축되면 그 질문이 번호 없이 맨 앞에 남는다. 다음 질문의 바로 앞 번호다.
      if (index === null && place < 0) index = (messages.slice(order + 1).filter((item) => item.role === "user").map(indexOf).find((item) => item !== null) ?? last + 1) - 1;
      const found = index === null ? (times[place + 1]?.index === null ? place + 1 : -1) : indexes.lastIndexOf(index);
      if (found >= 0) { place = found; at = times[found].at; }
      // 방금 보내 아직 시각이 적히지 않은 질문은 지금으로 본다.
      else if (index !== null && index > latest) at = Date.now();
    }
    message.createdAt = new Date(at).toISOString();
  });
}

// updates.jsonl의 turn_completed를 기록된 순서대로 읽는다. 대화 본문에는 usage가 없다.
function readGrokTurnUsages(updates: string[]): Array<{ usage: HistoryTokenUsage; event: HistoryTokenEvent | null }> {
  const usages: Array<{ usage: HistoryTokenUsage; event: HistoryTokenEvent | null }> = [];
  for (const line of updates) {
    // updates.jsonl에는 턴 중 도구 진행·사고 조각이 계속 쌓여(실측 410줄 중 turn_completed는 4줄)
    // 모든 줄을 JSON으로 풀면 파싱 비용이 대부분 버려진다. 필요한 줄만 먼저 걸러낸다.
    if (!line.includes("turn_completed")) continue;
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      const params = record.params && typeof record.params === "object" ? record.params as Record<string, unknown> : null;
      const update = params?.update && typeof params.update === "object" ? params.update as Record<string, unknown> : null;
      const tokenUsage = update ? parseGrokTurnUsage(update) : undefined;
      if (tokenUsage && update) usages.push({ usage: tokenUsage, event: grokTokenEvent(tokenUsage, update, record) });
    } catch {
      continue;
    }
  }
  return usages;
}

// updates.jsonl에서 뒤에서 도는 서브 에이전트와 명령의 시작과 종료를 짝지어 남은 것을 추린다(#108).
function readGrokBackgroundWork(updates: string[]): BackgroundTaskState {
  const state: BackgroundTaskState = { backgroundTasks: [], backgroundEndedAt: null, backgroundCommands: [] };
  for (const line of updates) {
    if (!/"sessionUpdate":\s*"(?:subagent_spawned|subagent_finished|task_backgrounded|task_completed|background_tasks)"/.test(line)) continue;
    try {
      const record = JSON.parse(line) as { timestamp?: number; params?: { update?: Record<string, unknown> } };
      const update = record.params?.update ?? {};
      const at = new Date(Number(record.timestamp) * 1_000 || Date.now()).toISOString();
      if (update.sessionUpdate === "subagent_spawned") startBackgroundTask(state, update.subagent_id, at);
      if (update.sessionUpdate === "subagent_finished") endBackgroundTask(state, update.subagent_id, at);
      if (update.sessionUpdate === "task_backgrounded") startBackgroundCommand(state, update.task_id, String(update.command ?? ""), at);
      if (update.sessionUpdate === "task_completed") endBackgroundCommand(state, (update.task_snapshot as { task_id?: unknown } | undefined)?.task_id, at);
      // 세션을 다시 열면 남은 명령 목록을 통째로 알려준다. 비어 있으면 예전 명령은 모두 끝난 것이다.
      if (update.sessionUpdate === "background_tasks" && Array.isArray(update.tasks) && !update.tasks.length) state.backgroundCommands = [];
    } catch {
      continue;
    }
  }
  return state;
}

// 턴 단위 usage를 그 턴의 마지막 내용 있는 assistant에만 붙인다.
// N번째 turn_completed는 prompt_index N의 턴이다(실제 52개 세션에서 확인). 사람 질문 순서로 짝지으면
// 자동 프롬프트 턴이나 압축으로 잘린 앞부분 때문에 다른 턴의 사용량이 붙었다(#134).
function attachGrokTurnUsages(messages: HistoryMessage[], usages: HistoryTokenUsage[]): void {
  const userIndexes: number[] = [];
  const promptPosition = new Map<number, number>();
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role !== "user") continue;
    const promptIndex = /^prompt-(\d+)$/.exec(messages[index].id)?.[1];
    if (promptIndex !== undefined) promptPosition.set(Number(promptIndex), userIndexes.length);
    userIndexes.push(index);
  }
  for (let turn = 0; turn < usages.length; turn += 1) {
    const position = promptPosition.get(turn);
    if (position === undefined) continue;
    const start = userIndexes[position];
    const end = userIndexes[position + 1] ?? messages.length;
    for (let index = end - 1; index > start; index -= 1) {
      if (messages[index].role !== "assistant") continue;
      messages[index] = { ...messages[index], tokenUsage: usages[turn] };
      break;
    }
  }
}

// user 레코드에서 사람이 실제로 친 발화만 꺼낸다. 자동 주입 블록만 들어있으면 null이라 목록·제목에
// <system-reminder> 같은 내용이 새어나가지 않는다.
function extractUserQuery(content: string): string | null {
  const match = content.match(USER_QUERY_PATTERN);
  if (match) return match[1].trim() || null;
  // 태그가 없는 user 레코드는 전부 CLI가 만든 컨텍스트 주입이다(<user_info>, <git_status>,
  // <system-reminder>, MCP 연결 안내 등). 사람 발화로 세지 않는다.
  return null;
}

// Grok chat_history.jsonl 레코드 하나를 공통 메시지 형태로 변환한다.
function parseGrokMessage(record: Record<string, unknown>, line: string, index: number): HistoryMessage | null {
  const type = String(record.type ?? "");
  // reasoning은 모델의 내부 사고 요약이라 채팅 본문에 섞지 않는다. backend_tool_call·system도 마찬가지로
  // 사람이 읽을 대화가 아니다.
  if (!["user", "assistant", "tool_result"].includes(type)) return null;
  const rawContent = record.content;
  const content = extractContent(rawContent);
  if (type === "user") {
    const query = extractUserQuery(content);
    if (!query) return null;
    return {
      id: String(record.prompt_index !== undefined ? `prompt-${String(record.prompt_index)}` : fallbackId(`${index}:${line}`)),
      role: "user",
      kind: "text",
      content: query,
      createdAt: new Date().toISOString(),
    };
  }
  if (type === "tool_result") {
    if (!content) return null;
    return {
      id: String(record.tool_call_id ?? fallbackId(`${index}:${line}`)),
      role: "tool",
      kind: "tool_result",
      content,
      createdAt: new Date().toISOString(),
    };
  }
  // assistant 레코드는 도구를 호출하기 직전의 설명 문장으로도 남고(내용 있음), 도구만 부르고 지나가는
  // 빈 문자열로도 남는다. 빈 것은 화면에 띄울 게 없으니 버린다.
  if (!content) return null;
  return {
    id: fallbackId(`${index}:${line}`),
    role: "assistant",
    kind: "text",
    content,
    createdAt: new Date().toISOString(),
  };
}

// chat_history.jsonl 전체를 읽어 공통 세션 형태로 만든다.
function parseGrokHistory(directory: string): HistorySession | null {
  const historyFile = path.join(directory, CHAT_HISTORY_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(historyFile, "utf8");
  } catch {
    return null;
  }
  const summary = readSessionSummary(directory);
  const info = summary?.info && typeof summary.info === "object" ? summary.info as Record<string, unknown> : {};
  const cwd = typeof info.cwd === "string" ? info.cwd : "";
  if (!cwd) return null;
  const sessionId = typeof info.id === "string" ? info.id : path.basename(directory);
  const messages: HistoryMessage[] = [];
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const message = parseGrokMessage(record, line, index);
    if (message) messages.push(message);
  }
  const updates = readGrokUpdates(directory);
  const turnUsages = readGrokTurnUsages(updates);
  attachGrokTurnUsages(messages, turnUsages.map((item) => item.usage));
  const tokenEvents: HistoryTokenEvent[] = [];
  for (const item of turnUsages) if (item.event) upsertTokenEvent(tokenEvents, item.event);
  const createdAt = typeof summary?.created_at === "string" ? summary.created_at : new Date().toISOString();
  const updatedAt = typeof summary?.updated_at === "string" ? summary.updated_at : createdAt;
  const promptTimes = readGrokPromptTimes(updates);
  attachGrokTimes(messages, promptTimes, createdAt);
  const turnEvents = readGrokTurnEvents(directory);
  const firstUser = messages.find((message) => message.role === "user");
  const generatedTitle = typeof summary?.generated_title === "string" ? summary.generated_title.trim() : "";
  const sessionSummary = typeof summary?.session_summary === "string" ? summary.session_summary.trim() : "";
  return {
    provider: "grok",
    sessionId,
    cwd,
    title: (firstUser?.content ?? generatedTitle ?? "").slice(0, 80) || "Grok 세션",
    historyFile,
    createdAt,
    updatedAt,
    messages,
    model: typeof summary?.current_model_id === "string" ? summary.current_model_id : null,
    ...currentGrokTurn(turnEvents, messages.filter((message) => message.role === "user").length),
    pastTurnEnds: promptTimes.length ? pastGrokTurnEnds(turnEvents.ends, messages) : [],
    askedTimesUnknown: !promptTimes.length,
    ...readGrokBackgroundWork(updates),
    tokenEvents,
    displayTitle: generatedTitle || sessionSummary || null,
  };
}

// 사람이 실제로 친 발화가 한 번이라도 있는 기록인지 확인한다. 사용량 조회 전용 PTY도 grok 세션
// 디렉터리를 만들지만 슬래시 명령만 보내서 <user_query>가 하나도 남지 않는다.
function hasGrokUserQuery(chatHistoryFile: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(chatHistoryFile, "utf8");
  } catch {
    return false;
  }
  for (const line of raw.split("\n")) {
    if (!line.includes("<user_query>")) continue;
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record.type !== "user") continue;
      if (extractUserQuery(extractContent(record.content))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

// 화면에서 ANSI를 걷어내고 끝의 빈 줄을 없앤 줄 배열을 만든다. tmux는 pane 높이만큼 캡처해서 실제
// 내용 아래에 빈 줄이 잔뜩 붙는데, 그대로 "마지막 N줄"을 보면 내용을 통째로 놓친다.
function grokScreenLines(output: string): string[] {
  return stripAnsi(output).replace(/\s+$/, "").split("\n");
}

// 승인 화면의 선택지 목록을 번호·문구 쌍으로 읽는다.
function parseApprovalOptions(lines: string[]): Array<{ index: string; label: string }> {
  const options: Array<{ index: string; label: string }> = [];
  for (const line of lines) {
    const match = line.match(APPROVAL_OPTION_PATTERN);
    if (match) options.push({ index: match[1], label: match[2] });
  }
  return options;
}

// 승인 화면이 지금 실제로 떠 있는지 확인한다. 푸터가 화면 맨 아래쪽에 있어야 하고 선택지도 함께 보여야
// 한다 — 승인 문구가 도구 출력·문서로 지나간 화면을 승인 요청으로 오탐하지 않기 위한 조건이다.
// 작업 폴더 신뢰 확인("Do you trust the contents of this directory?" / Yes, proceed y / No, quit n)이 지금 화면 아래쪽에 떠 있으면
// "No, quit" 줄 번호를 돌려준다. git 저장소로 만든 새 프로젝트에서 처음 띄울 때 뜨며(Grok 1.0.46 실측), 감지하지 못하면
// 전송이 아무 안내 없이 실패했다. 선택지가 마지막 몇 줄 안에 있고 제목이 바로 위에 있어야 해서 대화 문구는 오탐하지 않는다.
function grokTrustPromptIndex(lines: string[]): number {
  // 선택지 아래에는 빈 줄과 맨 끝 버전 줄("Grok Build 1.0.46 [stable]")만 온다. 그 밖의 내용이 이어지면 지나간 화면이다.
  let noIndex = -1;
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 20); index -= 1) {
    if (/^\s*No, quit\s+n\s*$/i.test(lines[index])) { noIndex = index; break; }
    if (lines[index].trim() && !/^\s*Grok Build\b/i.test(lines[index])) return -1;
  }
  if (noIndex < 1 || !/^\s*Yes, proceed\s+y\s*$/i.test(lines[noIndex - 1])) return -1;
  const head = lines.slice(Math.max(0, noIndex - 10), noIndex - 1).join("\n");
  return /Do you trust the contents of this directory\?/i.test(head) ? noIndex : -1;
}

// 업데이트 질문 줄("Update now? [Y/n/d]")이 화면 마지막 줄에 떠 있으면 그 줄 번호를 돌려준다(#173).
// 1.0.3 실행 파일에만 있는 문구이고 1.0.92와 1.0.116에는 없다. 지금 버전은 뒤에서 받아 두고 시작 화면에 ctrl+u를 안내할 뿐 막지 않는다(#179).
// TODO(#179): 1.0.3을 기본 설치·npm·GitHub 릴리스와 자동 업데이트 켬·끔으로 켜 봐도 질문이 뜨지 않아 응답 키(n+Enter)는 확인하지 못했다.
// 이 문구가 있는 옛 버전을 더 지원하지 않게 되면 이 판정을 지운다.
function grokUpdatePromptIndex(lines: string[]): number {
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 6); index -= 1) {
    if (!lines[index].trim()) continue;
    return /Update now\?\s*\[Y\/n\/d\]\s*$/i.test(lines[index]) ? index : -1;
  }
  return -1;
}

// 푸터 바로 위 선택지 묶음만 읽는다. 명령이나 지나간 출력에 섞인 선택지 모양의 글을 고르지 않게 한다.
interface GrokApprovalScreen { options: Array<{ index: string; label: string }>; text: string; incomplete: boolean }
function readApprovalScreen(lines: string[]): GrokApprovalScreen | null {
  let footer = lines.length - 1;
  // 좁은 화면에서는 푸터가 다음 줄로 넘어간다. 그 밖의 글이 아래에 있으면 지나간 화면이다.
  while (footer >= Math.max(0, lines.length - 3) && !APPROVAL_FOOTER_PATTERN.test(lines[footer]) && /^\s*(?:│\s*)?(?:[^\s:│]+:[\w -]+(?:│|$)\s*)+$/.test(lines[footer])) footer -= 1;
  if (footer < 0 || !APPROVAL_FOOTER_PATTERN.test(lines[footer])) return null;
  const blank = (line: string): boolean => /^[\s┃|]*$/.test(line);
  let end = footer; while (end > 0 && blank(lines[end - 1])) end -= 1;
  let first = end; while (first > 0 && !blank(lines[first - 1])) first -= 1;
  const options = parseApprovalOptions(lines.slice(first, end));
  if (options.length < 2 || options.some((option, index) => index > 0 && Number(option.index) <= Number(options[index - 1].index))) return null;
  // 승인 상자는 왼쪽 세로줄로 이어진다. 상자의 시작이 화면 위로 밀렸으면 명령의 앞부분을 볼 수 없다.
  let start = first; while (start > 0 && /^\s*[┃|]/.test(lines[start - 1])) start -= 1;
  const text = lines.slice(start, footer + 1).join("\n").trim();
  // 상자는 "› 제목"이나 "Allow …?"로 시작한다. 긴 명령은 앞 네 줄만 두고 "… Ctrl+F to expand"로 접는다(1.0.116 실측).
  const title = lines.slice(start, first).find((line) => !blank(line)) ?? "";
  return { options, text, incomplete: start === 0 || !/^\s*[┃|]\s+(?:›|Allow\b)/.test(title) || /\(\s*\d+ more lines?\)|more lines truncated|…\s*Ctrl\+F to expand/i.test(text) };
}

// 사용량 모달은 테두리 문자(│)로 감싸여 그려진다. 파싱 전에 테두리를 걷어내고 줄 단위로 정리한다.
function grokUsageLines(text: string): string[] {
  return text.split("\n").map((line) => line.replace(/[│┃|]/g, " ").replace(/\s+$/, "").trim());
}

// 진행 막대와 퍼센트만 있는 줄("█████░░░░  16%"). 사용량 창을 찾는 앵커다.
const USAGE_BAR_PATTERN = /^[█▓▒░\s]*?(\d+(?:\.\d+)?)\s*%$/;

// 사용량 창을 제목이 아니라 막대·퍼센트 줄을 앵커로 찾는다. 제목("Weekly limit (SuperGrok)")은 플랜마다
// 다른 데다, tmux 화면 캡처가 간헐적으로 글자를 흘려("Weekly  imit") 제목을 조건으로 걸면 그 주기의
// 사용량이 통째로 파싱 실패로 떨어진다(실측). 숫자와 "Resets:" 키워드는 훨씬 안정적이라 그것으로 찾고,
// 제목은 표시용으로만 위쪽에서 주워온다.
function parseGrokWindows(text: string): UsageWindow[] {
  const lines = grokUsageLines(text);
  const windows: UsageWindow[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const percent = lines[index].match(USAGE_BAR_PATTERN);
    if (!percent) continue;
    const resets = lines.slice(index + 1, index + 4).map((line) => line.match(/^Resets:\s*(.+)$/i)).find(Boolean);
    // 막대 위쪽에서 가장 가까운 실제 텍스트 줄이 그 창의 제목이다(구분선·빈 줄은 건너뛴다).
    let label = "";
    for (let above = index - 1; above >= 0 && above >= index - 4; above -= 1) {
      const candidate = lines[above];
      if (!candidate || /^[─━=_-]+$/.test(candidate)) continue;
      label = candidate.replace(/\s+/g, " ").trim();
      break;
    }
    const usedPercent = Number(percent[1]);
    // 제목에서 "limit"이 통째로 성하지 않으면 캡처가 글자를 흘린 것으로 본다. 그대로 화면에 내보내면
    // 사용자에게는 오타로 보이므로 대표 창에 한해 표시명만 보정하고, 플랜 이름은 화면에서 읽은 값을 쓴다.
    const plan = label.match(/\(([^)]*)\)/)?.[1]?.trim();
    const displayLabel = /limit/i.test(label) ? label : `Weekly limit${plan ? ` (${plan})` : ""}`;
    windows.push({
      // 대표 창 id는 usageWindowId와 같아야 초기화 알림 등이 이어진다. 화면에 창이 하나뿐이라 첫 번째를
      // 대표로 두고, 나중에 창이 늘어나면 제목 슬러그로 구분한다.
      id: windows.length === 0 ? "weekly" : label.toLowerCase().replace(/[^a-z0-9]+/g, "_") || `window_${windows.length}`,
      label: windows.length === 0 ? displayLabel : label || "Weekly limit",
      usedPercent,
      remainingPercent: 100 - usedPercent,
      resetAt: resets ? resets[1].trim() : null,
    });
  }
  return windows;
}

// "Session usage" 블록의 토큰·호출·비용 줄을 그대로 활동 목록으로 남긴다(한도가 아니라 참고 수치라
// 퍼센트 창으로 만들지 않는다).
function parseGrokSessionUsage(text: string): string[] {
  const lines = grokUsageLines(text);
  const start = lines.findIndex((line) => /^Session usage\b/i.test(line));
  if (start < 0) return [];
  const header = lines[start];
  // 모델 호출이 아직 없으면 한 줄로만 표시된다("Session usage: no model calls yet in this session.").
  if (/no model calls/i.test(header)) return [header];
  const details: string[] = [];
  for (const line of lines.slice(start + 1, start + 8)) {
    if (!line) break;
    if (!/^(Input tokens|Output tokens|Total tokens|Model calls|Cost)\b/i.test(line)) break;
    details.push(line);
  }
  return details;
}

export class GrokAdapter implements ProviderAdapter {
  readonly id = "grok" as const;
  readonly displayLabel = "Grok";
  readonly collectUsage = collectGrokUsage;
  readonly collectModelOptions = collectGrokModelOptions;
  // /usage show가 보여주는 한도는 플랜 주간 창 하나뿐이다(예: "Weekly limit (SuperGrok)").
  readonly usageWindowId = "weekly";
  readonly usageWindowLabels = { weekly: phrase("주간") };
  readonly cliVersionCommand = { command: "grok", args: ["--version"] };
  readonly cliUpdateCommand = { command: "grok", args: ["update"] };
  readonly historyRoot = path.join(os.homedir(), ".grok", "sessions");

  // GROK_HOME을 지정하면 grok이 그 폴더 아래에 sessions/를 새로 만들어 기록을 남긴다.
  historyRootFor(configDir: string | null): string {
    return configDir ? path.join(configDir, "sessions") : this.historyRoot;
  }

  // `/usage`만 보내면 show(사용량 보기)/manage(결제 관리) 하위 선택이 뜨고 거기서 멈춘다. 인자까지
  // 붙여 보내면 자동완성이 show로 확정돼 Enter 한 번에 사용량 화면이 열린다.
  readonly usageCommands = ["/usage show"];

  // 사용량 화면은 입력창을 덮는 모달이라, 파싱 뒤 닫지 않으면 다음 주기의 조회 명령이 입력창이 아니라
  // 모달의 단축키(Tab 전환·c 세션ID 복사 등)로 먹혀버린다.
  readonly usageScreenCloseInput = "\u001b";

  // 숨김 판정 결과 캐시. 판정에 본문 파일을 읽어야 해서(내용 기반) 매 스캔마다 다시 읽지 않도록,
  // 사람 대화가 확인된 파일은 영구히 노출로 확정하고 아직 빈 기록만 mtime이 바뀔 때 다시 본다.
  private readonly hiddenHistoryVerdicts = new Map<string, { stamp: string; hidden: boolean }>();

  readonly promptQuirks = {
    // 긴 bracketed-paste를 TUI가 반영할 시간을 준 뒤 실제 제출 상태까지 확인한다(Claude와 같은 이유).
    pasteSubmitDelayMs: 160,
    verifyPromptSubmission: true,
    // `/model`은 선택 메뉴가 아니라 인자 입력 대기로 들어간다. 목록은 CLI 고정값과 화면 테두리의 현재
    // 값으로 만들 수 있으므로 명령을 보내지 않는다.
    modelOptionsWithoutMenu: true,
  };

  readonly supportsNewSessionId = true;
  readonly supportsFork = true;
  readonly supportsSessionRename = true;
  readonly rewindTuiTrigger = "slash_rewind" as const;

  // hookEnvironment는 전역 훅 브리지가 서버에 보낼 토큰이다(#96). 훅 프로세스는 Grok 환경을 물려받는다(실측).
  constructor(private readonly hookEnvironment: Record<string, string> = {}) {}

  // 새 Grok TUI 또는 저장된 세션 resume 명령을 구성한다.
  createLaunch(_cwd: string, resumeSessionId?: string, newSessionId?: string, profile?: ProviderLaunchProfile): ProviderLaunch {
    const args: string[] = [];
    if (profile) {
      if (profile.additionalWritePaths.length) throw new TextError("Grok TUI는 추가 쓰기 경로 project profile을 지원하지 않습니다.");
      args.push("--sandbox", profile.sandbox === "danger-full-access" ? "off" : profile.sandbox === "workspace-write" ? "workspace" : "read-only");
      args.push("--permission-mode", profile.sandbox === "read-only" ? "plan" : profile.approvalMode === "never" ? "dontAsk" : "default");
      if (profile.model) args.push("--model", profile.model);
      if (profile.reasoningEffort) args.push("--reasoning-effort", profile.reasoningEffort);
      for (const rule of profile.allowedTools) args.push("--allow", rule);
      for (const rule of profile.disallowedTools) args.push("--deny", rule);
    }
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    else if (newSessionId) args.push("--session-id", newSessionId);
    return { command: "grok", args, env: { ...this.hookEnvironment, ...WINDOWS_TERMINAL }, ...WINDOWS_NEWLINE };
  }

  // Grok은 `--cwd`를 줘도 대화를 처음 시작한 폴더에서 일한다(1.0.116 실측). 폴더별로 나눈 기록을 새 폴더 자리로 옮긴다(#267).
  relocateSession(session: { sessionId: string; historyFile: string }, from: string, to: string): string | null {
    const folder = path.dirname(session.historyFile);
    const root = path.dirname(path.dirname(folder));
    if (!fs.existsSync(folder)) return null;
    if (path.basename(folder) !== session.sessionId) throw new TextError("Grok 대화 기록의 위치를 확인할 수 없습니다.");
    const target = path.join(root, encodeURIComponent(to), session.sessionId);
    if (fs.existsSync(target)) throw new TextError("새 폴더에 같은 Grok 대화 기록이 이미 있습니다.");
    const summary = path.join(folder, "summary.json");
    const data = JSON.parse(fs.readFileSync(summary, "utf8")) as Record<string, any>;
    if (path.resolve(String(data.info?.cwd ?? "")) !== path.resolve(from)) throw new TextError("Grok 대화의 작업 폴더가 채팅과 다릅니다.");
    data.info.cwd = to;
    if (typeof data.git_root_dir === "string") data.git_root_dir = `${to}${path.sep}`;
    const temporary = `${summary}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data), { mode: fs.statSync(summary).mode });
    fs.renameSync(temporary, summary);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(folder, target);
    return path.join(target, path.basename(session.historyFile));
  }

  // 기존 Grok 세션을 네이티브 `--fork-session`으로 분기해 새 UUID 세션으로 연다.
  createForkLaunch(cwd: string, sourceSessionId: string, newSessionId?: string, profile?: ProviderLaunchProfile): ProviderLaunch {
    const base = this.createLaunch(cwd, sourceSessionId, undefined, profile);
    const args = [...base.args, "--fork-session"];
    if (newSessionId) args.push("--session-id", newSessionId);
    return { ...base, args };
  }

  // Grok 세션 기록을 공통 세션 형태로 변환한다.
  //
  // 입구를 chat_history.jsonl·events.jsonl·updates.jsonl로 여는 이유: 대화 본문은 chat_history.jsonl,
  // 턴 종료는 events.jsonl의 turn_ended, 턴 토큰은 updates.jsonl의 turn_completed에만 있다.
  // chat_history.jsonl의 mtime만 보면 마지막 assistant 직후 turn_ended를 놓치거나, 턴이 끝난 뒤
  // 붙는 usage를 캐시된 본문만 읽고 놓친다. 어느 쪽으로 들어와도 historyFile은 chat_history.jsonl로
  // 고정해 DB에 저장되는 경로가 갈리지 않게 한다.
  parseHistoryFile(file: string): HistorySession | null {
    const name = path.basename(file);
    if (name !== CHAT_HISTORY_FILE && name !== EVENTS_FILE && name !== UPDATES_FILE) return null;
    return parseGrokHistory(path.dirname(file));
  }

  // 지난번에 확인한, 목록에 보이는 기록을 다시 읽지 않게 기억한다(#198).
  rememberVisibleHistoryFile(file: string): void {
    this.hiddenHistoryVerdicts.set(path.join(path.dirname(file), CHAT_HISTORY_FILE), { stamp: "", hidden: false });
  }

  // 대화·턴 종료·턴 토큰과 무관한 Grok 내부 기록은 채팅 목록에 올리지 않는다(prompt_history.jsonl,
  // rewind_points.jsonl, hunk_records.jsonl 등).
  //
  // 파일 이름만으로는 부족하다. 사용량 조회 전용 PTY도 일반 세션 디렉터리를 만드는데, 거기엔 슬래시
  // 명령만 오가서 사람 발화가 한 줄도 남지 않는다 — 그대로 두면 조회가 돌 때마다(서버 재시작마다 새
  // 세션) "Grok 세션"이 채팅 목록에 쌓인다(실측 7개). Claude와 같은 방식으로 실제 사용자 대화가 있는
  // 기록만 노출한다. 사이드카로 들어와도 판정 기준은 본문 파일 하나로 통일한다.
  isHiddenHistoryFile(file: string): boolean {
    const name = path.basename(file);
    if (name !== CHAT_HISTORY_FILE && name !== EVENTS_FILE && name !== UPDATES_FILE) return true;
    const chatHistory = path.join(path.dirname(file), CHAT_HISTORY_FILE);
    const cached = this.hiddenHistoryVerdicts.get(chatHistory);
    // 한 번이라도 사람 대화가 확인된 기록은 이후 그 대화가 사라질 수 없으므로 영구히 노출로 확정한다.
    if (cached && !cached.hidden) return false;
    let stamp: string;
    try {
      const stat = fs.statSync(chatHistory);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return false;
    }
    if (cached && cached.stamp === stamp) return cached.hidden;
    const hidden = !hasGrokUserQuery(chatHistory);
    this.hiddenHistoryVerdicts.set(chatHistory, { stamp, hidden });
    return hidden;
  }

  // Grok은 도구 호출 직전에도 설명 문장을 assistant 메시지로 남겨서, "내용 있는 assistant 메시지"를
  // 완료로 보면 턴 중간마다 완료 알림이 나간다. 실제 완료는 events.jsonl의 turn_ended뿐이라 그것만
  // 완료로 인정한다.
  evaluateHistorySync(context: HistorySyncContext): HistorySyncDecision {
    const markBusy = context.newMessages.some((message) => message.role === "user")
      || context.newMessages.some((message) => message.role === "tool");
    return { markBusy: markBusy && !context.isTurnEnd, clearBusy: context.isTurnEnd, notifyCompletion: context.isTurnEnd };
  }

  // 첫 실행 화면에는 채팅 입력을 넣지 않고 승인 카드로도 만들지 않는다(#258).
  readStartupBlocker(output: string): StartupBlocker | null {
    return readStartupBlocker("grok", output);
  }

  // Grok TUI가 입력 가능한 상태인지 판정한다. 승인 화면에는 입력창이 없고, 응답 생성 중에는 상태줄에
  // 취소 안내(Esc:cancel)가 함께 뜬다.
  isReady(output: string): boolean {
    if (this.readStartupBlocker(output)) return false;
    const lines = grokScreenLines(output);
    if (readApprovalScreen(lines) || readGrokQuestion(lines) || readGrokPlan(lines)) return false;
    const tail = lines.slice(-4).join("\n");
    if (!STATUS_BAR_PATTERN.test(tail) || BUSY_STATUS_PATTERN.test(tail)) return false;
    // 입력창에 미전송 초안이 남아 있으면 "비어 있는 입력창"이 아니다(제출 확인이 이 성질에 의존한다).
    return this.readPromptDraft(output) === "";
  }

  // Grok TUI가 응답 생성 중인지 판정한다.
  isBusy(output: string): boolean {
    const tail = grokScreenLines(output).slice(-4).join("\n");
    return BUSY_STATUS_PATTERN.test(tail);
  }

  // Grok은 옅은 글씨 대신 "Tab/→:accept suggestion" 안내로 제안임을 알린다(#228).
  readPromptSuggestion(screen: string): string | null {
    const lines = grokScreenLines(screen);
    return !this.isBusy(screen) && isGrokSuggestion(lines) ? readGrokComposer(lines) || null : null;
  }

  // 1.0.116부터 Esc로는 멈추지 않는다. 쉬는 중의 Ctrl+C는 종료로 이어질 수 있어, 취소를 안내하는 화면에서만 쓴다(#227).
  interruptKey(output: string): "Escape" | "C-c" {
    return /(?:^|\s)Ctrl\+c:cancel(?:\s|$)/i.test(grokScreenLines(output).slice(-4).join("\n")) ? "C-c" : "Escape";
  }

  // 입력창에 남은 미전송 텍스트를 읽는다. 승인 화면처럼 입력창 자체가 없는 화면이면 null.
  readPromptDraft(output: string): string | null {
    if (this.readStartupBlocker(output)) return null;
    const lines = grokScreenLines(output);
    if (readApprovalScreen(lines) || readGrokQuestion(lines) || readGrokPlan(lines)) return null;
    const shellDraft = readShellModeDraft(output);
    if (shellDraft !== null) return shellDraft;
    const draft = readGrokComposer(lines);
    return draft && isGrokSuggestion(lines) ? "" : draft;
  }

  // `/usage show` 화면에서 한도 창과 이번 세션 사용량을 읽는다.
  parseUsage(output: string, now: Date = new Date()): Partial<UsageRecord> {
    const text = stripAnsi(output);
    const authRequired = /not authenticated|not logged in|로그인/i.test(text);
    const windows = parseGrokWindows(text);
    const primary = windows[0];
    const success = windows.length > 0 && !authRequired;
    const stale = success && windows.some((window) => !!window.resetAt && isExpiredResetTime(window.resetAt, now));
    return {
      provider: "grok",
      summary: success ? [...windows.map((window) => `${window.label}: ${window.usedPercent}% used`), ...parseGrokSessionUsage(text)].join("\n") : null,
      used_percent: primary?.usedPercent ?? null,
      remaining_percent: primary?.remainingPercent ?? null,
      reset_at: primary?.resetAt ?? null,
      details_json: success ? JSON.stringify({ windows, activity: parseGrokSessionUsage(text) }) : null,
      data_status: !success ? "unavailable" : stale ? "stale" : "fresh",
      error_code: authRequired ? "auth_required" : success ? null : "parse_failed",
    };
  }

  // 도구 실행 승인 화면을 감지한다. 제목("Allow Edit to ...?")과 선택지 문구는 도구마다 달라지므로,
  // 화면 맨 아래 푸터("1/4:select")와 라디오 선택지가 함께 있는 경우만 실제 승인 요청으로 본다.
  detectApproval(output: string): ApprovalHint | null {
    if (this.readStartupBlocker(output)) return null;
    const lines = grokScreenLines(output);
    const trustIndex = grokTrustPromptIndex(lines);
    if (trustIndex >= 0) return { requestType: "trust_directory", summary: lines.slice(Math.max(0, trustIndex - 8), trustIndex + 1).join("\n").trim() };
    const updateIndex = grokUpdatePromptIndex(lines);
    if (updateIndex >= 0) return { requestType: "cli_update", summary: lines.slice(Math.max(0, updateIndex - 6), updateIndex + 1).join("\n").trim() };
    const plan = readGrokPlan(lines);
    if (plan) return { requestType: "plan_sidebar_review", summary: phrase("Grok이 만든 계획"), plan: plan.plan, planSidebarFocused: plan.promptFocused };
    const question = readGrokQuestion(lines);
    if (question) return grokQuestionHint(question);
    const screen = readApprovalScreen(lines);
    if (!screen) {
      const limit = readGrokRateLimit(lines);
      return limit ? { requestType: "session_limit_notice", summary: limit } : null;
    }
    // 일반 라디오 메뉴와 구분하고 세션·영구 허용이 아닌 단독 Yes가 있는지 확인한다.
    const { options, text: summary } = screen;
    // 1.0.116은 제목에 "Allow …?"가 없고 일회 허용이 "Yes, proceed"다. 대신 이 명령을 앞으로 허용·차단하는 선택지가 있어야 한다.
    const labels = options.map(({ label }) => label);
    const titled = /Ctrl\+o:always-approve/i.test(summary.slice(summary.lastIndexOf(":select"))) && /(?:^|┃|│)\s*Allow\s+.+\?/im.test(summary) && labels.some((label) => /^Yes\s*$/i.test(label));
    const ruled = labels.some((label) => /^Yes, proceed\s*$/i.test(label)) && labels.some((label) => /^(?:Always|Never) allow\b/i.test(label) || /\(always-approve mode\)/.test(label));
    const executionPermission = (titled || ruled) && labels.some((label) => /^No\b/i.test(label));
    return { requestType: "tool_permission_prompt", summary, executionPermission, ...(screen.incomplete ? { incomplete: true } : {}) };
  }

  // Grok 승인 화면의 선택지 구성은 도구·상황에 따라 달라져 고정 번호 매핑이 성립하지 않는다. 실제 판정은
  // 전부 아래 resolveApprovalInput(화면 기반)이 하고, 여기서는 빈 문자열을 돌려줘 호출부가 아무 키도
  // 보내지 않게 한다 — 번호를 추측해 보내면 엉뚱한 선택지를 누르거나, 승인 화면이 아닌 입력창에 그 숫자가
  // 그대로 채팅 메시지로 전송돼버린다.
  approvalInput(_decision: "accept" | "acceptForSession" | "decline" | "cancel", _requestType: string): string {
    return "";
  }

  // 실제 화면의 선택지 문구를 보고 보낼 키를 정한다. 확신할 수 없으면 null을 반환해 아무 키도 보내지
  // 않게 한다(승인 화면이 아닌 곳에 숫자를 보내면 그대로 채팅 메시지가 되어버린다).
  resolveApprovalInput(decision: "accept" | "acceptForSession" | "decline" | "cancel", requestType: string, output: string): string | null {
    const lines = grokScreenLines(output);
    // 폴더 신뢰 화면은 화면에 표시된 단축키(y/n) 한 글자로 답한다. 화면이 이미 바뀌었으면 아무 키도 보내지 않는다.
    if (requestType === "trust_directory") {
      if (grokTrustPromptIndex(lines) < 0) return null;
      return decision === "decline" || decision === "cancel" ? "n" : "y";
    }
    if (requestType === "plan_sidebar_review") return null;
    const question = readGrokQuestion(lines);
    // 카드를 닫으면 Grok이 답 없이 이어가게 한다.
    if (question) return requestType === "tool_permission_prompt" && (decision === "decline" || decision === "cancel") ? (question.elicitation ? "d" : "X") : null;
    // 업데이트는 WAM이 백그라운드에서 실행하므로 화면 질문은 어떤 결정이든 이번만 건너뛴다(n).
    if (requestType === "cli_update") return grokUpdatePromptIndex(lines) < 0 ? null : "n\r";
    const options = readApprovalScreen(lines)?.options;
    if (!options) return null;
    const find = (pattern: RegExp): string | null => options.find((option) => pattern.test(option.label))?.index ?? null;
    if (decision === "decline" || decision === "cancel") return find(/^No\b/i);
    // "Yes, and don't ask again for anything"은 세션이 아니라 always-approve 모드 자체를 켜버리므로
    // acceptForSession에 매핑하지 않는다. 그 범위를 원하면 사용자가 CLI에서 직접 켜야 한다.
    if (decision === "acceptForSession") return find(/during this session/i) ?? find(GROK_ALLOW_ONCE);
    return find(GROK_ALLOW_ONCE);
  }

  answerQuestion(output: string, selected: string[], customText: string): QuestionStep[] | null {
    return answerGrokQuestion(grokScreenLines(output), selected, customText);
  }

  answerPlan(output: string, decision: "accept" | "decline" | "cancel", feedback: string): QuestionStep[] | null {
    return answerGrokPlan(grokScreenLines(output), decision, feedback);
  }

  // 화면은 계획의 앞부분만 보여주므로 세션 폴더의 plan.md를 읽는다.
  readPlanReviewDraft(historyFile: string | null | undefined): string | null {
    if (!historyFile) return null;
    try { return fs.readFileSync(path.join(path.dirname(historyFile), "plan.md"), "utf8").trim() || null; } catch { return null; }
  }

  // 무료 한도 안내는 결제 권유 카드라, 기다릴 때는 닫기만 한다.
  resolveRateLimitInput(decision: "accept" | "acceptForSession", output: string): string | null {
    const question = readGrokQuestion(grokScreenLines(output));
    if (!question?.usageLimit) return null;
    return decision === "accept" ? "X" : question.options[0]?.index ?? null;
  }

  readCliQueue({ screen }: { screen: string; historyFile: string | null }): string[] {
    return readGrokCliQueue(stripAnsi(screen));
  }

  // 켜 둔 Grok은 모두 active_sessions.json에 적힌다. 꺼진 뒤 남은 줄은 세지 않는다(#296).
  openElsewhere({ historyFile, sessionId }: { screen: string; historyFile: string | null; sessionId: string | null }): OpenElsewhere | null {
    if (!historyFile || !sessionId) return null;
    try {
      const rows = JSON.parse(fs.readFileSync(path.resolve(historyFile, "../../../../active_sessions.json"), "utf8")) as Array<{ session_id?: string; pid?: number; pid_start?: number }>;
      return rows.filter((row) => row.session_id === sessionId && isSameProcessAlive(row.pid, row.pid_start)).length > 1 ? { where: "terminal", blocked: false } : null;
    } catch { return null; }
  }

  cliSendNowKey(screen: string): CliSendNowKey | null {
    return grokSendNowKey(stripAnsi(screen));
  }

  // 입력창 테두리 오른쪽 꼬리에서 현재 모델명을 읽는다.
  detectModel(output: string): string | null {
    const match = stripAnsi(output).match(MODEL_TAG_PATTERN);
    return match ? match[1].trim() : null;
  }

  // 같은 꼬리에서 권한 모드를 읽는다. 기본(default) 모드에서는 아무 표시도 붙지 않는다.
  detectPermissionMode(output: string): string | null {
    const match = stripAnsi(output).match(MODEL_TAG_PATTERN);
    if (!match) return null;
    return match[3]?.trim() || "default";
  }

  // Grok은 모델·추론강도를 메뉴 탐색 없이 `/model <모델> [강도]` 한 줄로 바꿀 수 있다. 방향키로 메뉴를
  // 훑는 방식은 항목 순서가 바뀌면 엉뚱한 걸 고르지만 이 명령은 대상을 이름으로 지정해 그 위험이 없다.
  async applyModelSelection(io: TmuxIO, _modelIndex: number, effortId: string | null, modelId?: string | null): Promise<void> {
    if (!modelId) return;
    io.sendText(`/model ${modelId}${effortId ? ` ${effortId}` : ""}`);
    await io.wait(120);
    io.sendEnter();
  }

  // 화면 파싱 없이 CLI가 실제로 제공하는 모델·추론강도 목록을 그대로 돌려준다.
  parseModelOptions(output: string): ModelOptions {
    const currentModel = this.detectModel(output);
    const currentEffort = stripAnsi(output).match(MODEL_TAG_PATTERN)?.[2]?.trim() ?? null;
    const models: ModelChoice[] = GROK_MODELS.map((model, index) => ({
      index,
      id: model.id,
      label: model.label,
      description: model.description,
      current: !!currentModel && model.label.toLowerCase() === currentModel.toLowerCase(),
    }));
    const efforts: ModelChoice[] = GROK_EFFORTS.map((effort, index) => ({
      index,
      id: effort,
      label: effort,
      current: effort === currentEffort,
    }));
    return { provider: "grok", currentModel, currentEffort, models, efforts };
  }
}

// grok CLI가 제공하는 모델. `grok models`가 돌려주는 값과 같은 ID를 쓴다.
const GROK_MODELS: Array<{ id: string; label: string; description: string }> = [
  { id: "grok-4.6", label: "Grok 4.6", description: "SpaceXAI's latest frontier model" },
  { id: "grok-4.5", label: "Grok 4.5", description: phrase("이전 세대 모델") },
];

// `--reasoning-effort`가 받는 값(grok 1.0.5 문서 기준).
const GROK_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
