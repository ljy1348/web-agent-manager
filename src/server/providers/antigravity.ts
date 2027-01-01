import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { phrase } from "../../shared/i18n";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { agyForkOrigin, agyTranscriptFile, findAgyFork, agyWorkspaceUri, relocateAgyWorkspace } from "./antigravity-fork";
import { AGY_QUEUE_FOOTER, agySendNowKey, agyOpenElsewhere, readAgyCliQueue, type CliSendNowKey } from "./cli-queue";
import type { OpenElsewhere } from "../../shared/cross-session";
import type { ApprovalHint, ApprovalHintOption, BackgroundTaskState, HistoryMessage, HistorySession, HistorySyncContext, HistorySyncDecision, HistoryTokenEvent, HistoryTokenUsage, ModelOptions, PastTurnEnd, ProviderAdapter, ProviderLaunch, ProviderLaunchProfile, TmuxIO } from "./provider";
import { endBackgroundCommand, endBackgroundTask, startBackgroundCommand, startBackgroundTask, upsertTokenEvent } from "./provider";
import type { UsageRecord } from "../../shared/types";
import { extractContent, fallbackId } from "./history-utils";
import { stripAnsi } from "../core/security";
import { readStartupBlocker, type StartupBlocker } from "./startup-screen";
import { ANTIGRAVITY_PRIMARY_WINDOW, collectAntigravityModelOptions, collectAntigravityUsage } from "./antigravity-usage-collector";
import { isAntigravityUsageKeepalivePrompt } from "../../shared/usage-keepalive";
import { TextError } from "../core/text-error";

// agy는 대화마다 `<앱 데이터>/brain/<대화ID>/.system_generated/logs/transcript.jsonl`에 단계 기록을 남긴다(공식 훅 문서의
// transcriptPath와 같은 파일). 원본 `conversations/<ID>.db`는 스키마가 공개되지 않은 protobuf라 이 JSONL만 읽는다.
const TRANSCRIPT_FILE = "transcript.jsonl";
// transcript.jsonl은 약 4KB가 넘는 글의 가운데를 `<truncated N bytes>`로 자르고 truncated_fields에 표시한다. 같은 단계의
// 잘리지 않은 글은 이 파일에 있다(#101).
const FULL_TRANSCRIPT_FILE = "transcript_full.jsonl";
// 잘리면 안 되는 단계. 도구 출력은 수십 KB씩이라 잘린 채로 둔다(전체본이 10MB를 넘는 대화도 있다).
const RESTORED_STEP_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "ERROR_MESSAGE"]);
const SUMMARIES_FILE = "conversation_summaries.db";

// 사람이 친 입력만 이 태그로 감싸여 들어온다. 같은 USER_INPUT에 붙는 시각·설정 변경 안내 블록은 사람 발화가 아니다.
const USER_REQUEST_PATTERN = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;

// CLI가 스스로 끼워 넣는 안내·압축·체크포인트 단계. 사람이 읽을 대화가 아니다.
const HIDDEN_STEP_TYPES = new Set(["EPHEMERAL_MESSAGE", "SYSTEM_MESSAGE", "CONVERSATION_HISTORY", "CHECKPOINT"]);

// 입력창 위아래를 감싸는 가로줄.
const RULE_LINE_PATTERN = /^\s*─{8,}\s*$/;
// 응답 생성 중 입력창 위에 뜨는 점자 스피너 줄("⣽  Generating...").
const SPINNER_LINE_PATTERN = /^\s*[⠀-⣿]\s+\S/;
// 메뉴·승인·자동완성 화면의 조작 안내. 1.6.7부터 "↑/↓ navigate"처럼 소문자로 나와 이 파일의 조작 안내는 모두 대소문자를 가리지 않고 찾는다(#412). 이 안내가 있으면 맨 아래 "esc to cancel"은 작업 중이 아니라 메뉴 닫기다(실측).
const MENU_HINT_PATTERN = /↑\/↓ Navigate|tab Complete|enter Select|enter Confirm|esc Go Back/i;
// agy의 질문 제목("Question 2/3: …").
const QUESTION_TITLE_PATTERN = /^\s*Question \d+\/\d+:/;
// 승인 선택지 한 줄("> 1. Yes, run command" / "  4. No, cancel").
const APPROVAL_OPTION_PATTERN = /^\s*(?:>\s*)?(\d+)\.\s+(.+?)\s*$/;

interface AgySummary {
  title: string;
  cwd: string;
  status: string;
  notFullyIdle: boolean;
  parentConversationId: string;
  lastModifiedAt: string | null;
}

interface TranscriptRecord {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  content?: unknown;
  error?: unknown;
  tool_calls?: unknown;
  model?: unknown;
  input_tokens?: unknown;
  cache_read_tokens?: unknown;
  output_tokens?: unknown;
  thinking_tokens?: unknown;
  truncated_fields?: unknown;
}

// 요약 DB 시각("2026-12-17 09:54:32.569217052+00:00")을 ISO로 바꾼다. 나노초와 공백 구분은 Date.parse가 못 읽는다.
function summaryTime(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = value.trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

// workspace_uris(JSON 배열의 file:// URI)에서 첫 작업 폴더를 꺼낸다.
function summaryCwd(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const uris: unknown = JSON.parse(value);
    const first = Array.isArray(uris) ? uris.find((uri): uri is string => typeof uri === "string" && uri.startsWith("file://")) : undefined;
    return first ? fileURLToPath(first) : "";
  } catch {
    return "";
  }
}

// 앱 데이터 폴더별 요약 DB 캐시. 대화 목록 스캔마다 SQLite를 다시 열지 않도록 DB·WAL 파일 mtime이 바뀔 때만 다시 읽는다.
const summaryCache = new Map<string, { stamp: string; rows: Map<string, AgySummary> }>();

// conversation_summaries.db에서 대화별 제목·작업 폴더·실행 상태를 읽는다. agy가 쓰는 중인 WAL DB라 읽기 전용으로만 연다.
function readSummaries(appDataDir: string): Map<string, AgySummary> {
  const file = path.join(appDataDir, SUMMARIES_FILE);
  const stamp = [file, `${file}-wal`].map((target) => {
    try { const stat = fs.statSync(target); return `${stat.mtimeMs}/${stat.size}`; } catch { return "-"; }
  }).join(":");
  const cached = summaryCache.get(appDataDir);
  if (cached && cached.stamp === stamp) return cached.rows;
  const rows = new Map<string, AgySummary>();
  let database: Database.Database | null = null;
  try {
    database = new Database(file, { readonly: true, fileMustExist: true });
    const records = database.prepare(`
      SELECT conversation_id, title, workspace_uris, status, not_fully_idle, parent_conversation_id, last_modified_time
      FROM conversation_summaries
    `).all() as Array<Record<string, unknown>>;
    for (const record of records) {
      if (typeof record.conversation_id !== "string") continue;
      rows.set(record.conversation_id, {
        title: typeof record.title === "string" ? record.title.trim() : "",
        cwd: summaryCwd(record.workspace_uris),
        status: typeof record.status === "string" ? record.status : "",
        notFullyIdle: Number(record.not_fully_idle) === 1,
        parentConversationId: typeof record.parent_conversation_id === "string" ? record.parent_conversation_id : "",
        lastModifiedAt: summaryTime(record.last_modified_time),
      });
    }
  } catch {
    // 요약 DB가 없거나 잠겨 있으면 이번 스캔은 빈 결과로 넘기고 다음 mtime 변화 때 다시 읽는다.
    return cached?.rows ?? rows;
  } finally {
    database?.close();
  }
  summaryCache.set(appDataDir, { stamp, rows });
  return rows;
}

// transcript 경로에서 대화 폴더와 앱 데이터 폴더를 찾는다. 정해진 위치가 아니면 null이다.
function transcriptLocation(file: string): { conversationId: string; appDataDir: string } | null {
  if (path.basename(file) !== TRANSCRIPT_FILE) return null;
  const logs = path.dirname(file);
  const system = path.dirname(logs);
  if (path.basename(logs) !== "logs" || path.basename(system) !== ".system_generated") return null;
  const conversation = path.dirname(system);
  const brain = path.dirname(conversation);
  if (path.basename(brain) !== "brain") return null;
  return { conversationId: path.basename(conversation), appDataDir: path.dirname(brain) };
}

// transcript.jsonl의 레코드를 순서대로 읽는다. 깨진 줄은 건너뛴다(쓰는 중인 마지막 줄 포함).
function readTranscript(file: string): TranscriptRecord[] | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const records: TranscriptRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object") records.push(parsed as TranscriptRecord);
    } catch {
      continue;
    }
  }
  return records;
}

// USER_INPUT에서 사람이 친 입력만 꺼낸다. 태그가 없으면 CLI가 만든 입력이라 null이다.
function userRequest(record: TranscriptRecord): string | null {
  if (record.type !== "USER_INPUT") return null;
  const match = extractContent(record.content).match(USER_REQUEST_PATTERN);
  return match?.[1].trim() || null;
}

// 0 이상 유한한 토큰 수만 받는다.
function tokenNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

// PLANNER_RESPONSE의 토큰 수를 공통 형태로 바꾼다. 실측상 input_tokens에 캐시 읽기가 빠져 있어 Claude처럼 따로 더한다.
function plannerTokenUsage(record: TranscriptRecord): HistoryTokenUsage | undefined {
  const inputTokens = tokenNumber(record.input_tokens);
  const cacheReadInputTokens = tokenNumber(record.cache_read_tokens);
  const outputTokens = tokenNumber(record.output_tokens);
  const reasoningOutputTokens = tokenNumber(record.thinking_tokens);
  const totalTokens = inputTokens + cacheReadInputTokens + outputTokens + reasoningOutputTokens;
  if (!totalTokens) return undefined;
  return { inputTokens, cachedInputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
}

// 도구 호출이 남아 있는 PLANNER_RESPONSE인지 확인한다. 도구 없이 끝난 답변이 턴의 마지막 답변이다.
function hasToolCalls(record: TranscriptRecord): boolean {
  return Array.isArray(record.tool_calls) && record.tool_calls.length > 0;
}

// 도구 없이 마친 답변인지. 턴의 마지막 단계가 이것이면 그 턴은 끝났다.
function isFinalAnswer(record: TranscriptRecord): boolean {
  return record.type === "PLANNER_RESPONSE" && record.status === "DONE" && !hasToolCalls(record);
}

// 레코드 시각을 ISO로 받는다. 없으면 null.
function recordTime(record: TranscriptRecord | undefined): string | null {
  if (!record || typeof record.created_at !== "string") return null;
  const parsed = Date.parse(record.created_at);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

// 대화에 남길 단계(사람 입력·답변·도구·오류)인지 확인한다. 안내·체크포인트 단계는 턴 종료 판정에서도 뺀다.
function isMeaningfulStep(record: TranscriptRecord): boolean {
  const type = String(record.type ?? "");
  if (!type || HIDDEN_STEP_TYPES.has(type)) return false;
  if (type === "USER_INPUT") return userRequest(record) !== null;
  return true;
}

// 지금 턴이 끝났으면 종료 시각을, 진행 중이면 null을 돌려준다.
// 도구 없이 끝난 답변이 마지막이면 끝난 것이다. 사용자가 중간에 취소하면 그런 단계 없이 멈추고, 오류 뒤에는 CLI가 스스로 이어 가기도 하므로(실측: 잘못된 도구 호출)
// 이 둘은 요약 DB가 마지막 단계 이후에 유휴(IDLE)로 바뀌었는지를 본다. 요약에 상태가 없으면 알 수 없어 오류를 끝난 것으로 본다. 실측한 오류 기록은 모두 상태가 없던 것이라, 상태를 적는 버전의 오류는 아직 실제로 보지 못했다.
function turnEnd(records: TranscriptRecord[], summary: AgySummary | undefined): { turnEndedAt: string | null; turnInterrupted: boolean } {
  const steps = records.filter(isMeaningfulStep);
  const last = steps.at(-1);
  if (!last) return { turnEndedAt: null, turnInterrupted: false };
  const lastAt = recordTime(last);
  if (isFinalAnswer(last)) return { turnEndedAt: lastAt, turnInterrupted: false };
  const failed = last.type === "ERROR_MESSAGE";
  if (failed && !summary?.status) return { turnEndedAt: lastAt, turnInterrupted: false };
  if (summary && summary.status === "CASCADE_RUN_STATUS_IDLE" && !summary.notFullyIdle && summary.lastModifiedAt && lastAt
    && Date.parse(summary.lastModifiedAt) >= Date.parse(lastAt)) return { turnEndedAt: lastAt, turnInterrupted: !failed };
  return { turnEndedAt: null, turnInterrupted: false };
}

// 뒤에서 도는 서브 에이전트와 명령의 시작과 종료를 짝지어 남은 것을 추린다(#108·#137).
function backgroundWork(records: TranscriptRecord[]): BackgroundTaskState {
  const state: BackgroundTaskState = { backgroundTasks: [], backgroundEndedAt: null, backgroundCommands: [] };
  for (const record of records) {
    const content = extractContent(record.content);
    const at = recordTime(record) ?? new Date().toISOString();
    if ((record.type === "INVOKE_SUBAGENT" || record.type === "GENERIC") && content.includes("Created the following subagent")) {
      for (const match of content.matchAll(/"conversationId"\s*:\s*"([^"]+)"/g)) startBackgroundTask(state, match[1], at);
    } else if (record.type !== "SYSTEM_MESSAGE") {
      const id = content.match(/^Tool is running as a background task with task id: (\S+)/m)?.[1];
      if (id) startBackgroundCommand(state, id, content.match(/^Task Description: (.+)/m)?.[1] ?? "", at);
    } else {
      // 명령은 결과를, 타이머는 맡긴 문구를 보내고 끝난다. 아직 도는 중이라는 안내만 종료가 아니다.
      for (const match of content.matchAll(/ sender=(\S+\/task-\d+) priority=\S+ content=(?!Background command is still running)/g)) endBackgroundCommand(state, match[1], at);
      // 서브 에이전트가 보낸 메시지는 작업 번호 없이 그 대화 ID만 보낸 사람으로 남는다.
      endBackgroundTask(state, content.match(/\[Message\][^\n]*? sender=([^\s/]+) /)?.[1], at);
      if (content.includes("subagents and background tasks have been stopped")) {
        for (const task of state.backgroundTasks) endBackgroundTask(state, task.id, at);
        state.backgroundCommands = [];
      }
    }
  }
  return state;
}

// transcript 레코드 하나를 공통 메시지로 바꾼다.
function transcriptMessage(record: TranscriptRecord, index: number): HistoryMessage | null {
  const type = String(record.type ?? "");
  const id = typeof record.step_index === "number" ? `step-${record.step_index}` : fallbackId(`${index}:${JSON.stringify(record).slice(0, 200)}`);
  const createdAt = recordTime(record) ?? new Date().toISOString();
  if (type === "USER_INPUT") {
    const request = userRequest(record);
    return request ? { id, role: "user", kind: "text", content: request, createdAt } : null;
  }
  if (type === "PLANNER_RESPONSE") {
    // 모델의 사고(thinking)는 다른 공급자처럼 본문에 넣지 않는다. 도구만 부르고 지나간 단계는 내용이 없다.
    const content = extractContent(record.content).trim();
    if (!content) return null;
    const tokenUsage = plannerTokenUsage(record);
    return { id, role: "assistant", kind: "text", content, createdAt, ...(tokenUsage ? { tokenUsage } : {}) };
  }
  if (type === "ERROR_MESSAGE") {
    const content = extractContent(record.content).trim() || extractContent(record.error).trim();
    return content ? { id, role: "system", kind: "error", content, createdAt } : null;
  }
  if (HIDDEN_STEP_TYPES.has(type)) return null;
  // 나머지는 도구 단계(VIEW_FILE·RUN_COMMAND·CODE_ACTION·GENERIC 등)다.
  const content = extractContent(record.content).trim();
  return content ? { id, role: "tool", kind: "tool_result", content, createdAt } : null;
}

// 요약본과 전체본에서 같은 단계를 짝짓는 키.
function stepKey(record: TranscriptRecord): string {
  return [record.step_index, record.source, record.type, record.status, record.created_at].join("|");
}

// 기록 파일별로 전체본에서 찾아 둔 원문. 끝난 단계는 바뀌지 않으므로 새로 잘린 단계가 생길 때만 전체본을 다시 읽는다.
const fullContentCache = new Map<string, Map<string, unknown>>();

// 가운데가 잘린 사용자 입력·답변·오류를 전체본의 원문으로 바꾼다. 전체본에도 없으면 잘린 글을 그대로 둔다.
function restoreTruncatedContent(file: string, records: TranscriptRecord[]): TranscriptRecord[] {
  const isTruncated = (record: TranscriptRecord) => RESTORED_STEP_TYPES.has(String(record.type))
    && Array.isArray(record.truncated_fields) && record.truncated_fields.includes("content");
  const wanted = new Set(records.filter(isTruncated).map(stepKey));
  if (!wanted.size) return records;
  const found = fullContentCache.get(file) ?? new Map<string, unknown>();
  // 전체본은 요약본보다 몇 ms 늦게 써진다(실측). 방금 써진 기록이면 짧게 다시 읽어, 잘린 답이 완료 결과로 굳지 않게 한다.
  for (let attempt = 0; [...wanted].some((key) => !found.has(key)); attempt += 1) {
    if (attempt > 0) {
      let fresh = false;
      try { fresh = Date.now() - fs.statSync(file).mtimeMs < 2_000; } catch { /* 삭제된 기록은 다시 읽지 않는다. */ }
      if (!fresh || attempt > 5) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    for (const record of readTranscript(path.join(path.dirname(file), FULL_TRANSCRIPT_FILE)) ?? []) {
      const key = stepKey(record);
      if (wanted.has(key)) found.set(key, record.content);
    }
  }
  fullContentCache.set(file, found);
  return records.map((record) => isTruncated(record) && found.has(stepKey(record)) ? { ...record, content: found.get(stepKey(record)) } : record);
}

// 분기한 대화의 기록에는 분기 뒤의 단계만 남는다(실측). 원래 대화에서 분기 지점까지의 기록을 찾아 돌려준다(#231).
// 분기한 대화를 다시 분기했을 수 있어 거슬러 올라가되, 잘못된 기록에 갇히지 않게 깊이를 제한한다.
function inheritedRecords(appDataDir: string, conversationId: string, depth = 0): TranscriptRecord[] {
  const origin = depth < 20 ? agyForkOrigin(appDataDir, conversationId) : null;
  if (!origin) return [];
  const file = agyTranscriptFile(appDataDir, origin.conversationId);
  const own = restoreTruncatedContent(file, readTranscript(file) ?? []);
  const earlier = startsAtBeginning(own) ? [] : inheritedRecords(appDataDir, origin.conversationId, depth + 1);
  return [...earlier, ...own].filter((record) => typeof record.step_index === "number" && record.step_index <= origin.lastStep);
}

// 첫 단계부터 적힌 기록은 분기한 대화가 아니므로 대화 DB를 열지 않는다.
function startsAtBeginning(records: TranscriptRecord[]): boolean {
  return records.length > 0 && (typeof records[0].step_index !== "number" || records[0].step_index === 0);
}

// transcript.jsonl과 요약 DB로 공통 세션을 만든다. 작업 폴더를 모르면 채팅에 연결할 수 없어 null이다.
function parseTranscript(file: string): HistorySession | null {
  const location = transcriptLocation(file);
  if (!location) return null;
  const transcript = readTranscript(file);
  // 분기만 하고 아직 말하지 않은 대화는 기록 파일이 없다.
  const inherited = transcript && startsAtBeginning(transcript) ? [] : inheritedRecords(location.appDataDir, location.conversationId);
  if (!transcript && !inherited.length) return null;
  const summaries = readSummaries(location.appDataDir);
  const summary = summaries.get(location.conversationId);
  // 분기 직후에는 요약 행이 아직 없다. 분기한 대화의 작업 폴더는 원래 대화와 같다.
  const cwd = summary?.cwd || (inherited.length ? summaries.get(agyForkOrigin(location.appDataDir, location.conversationId)!.conversationId)?.cwd : "")
    || summaryCwd(JSON.stringify([agyWorkspaceUri(location.appDataDir, location.conversationId)]));
  if (!cwd) return null;
  const own = restoreTruncatedContent(file, transcript ?? []);
  const records = inherited.length ? [...inherited, ...own] : own;
  const messages: HistoryMessage[] = [];
  const tokenEvents: HistoryTokenEvent[] = [];
  let model: string | null = null;
  // 다음 질문이 이어진 턴은 그 앞의 마지막 단계가 답이면 끝난 것이다(#400). 중간에 멈춘 턴은 기록에 표시가 없어 알 수 없다.
  const pastTurnEnds: PastTurnEnd[] = []; let question: string | null = null; let step: TranscriptRecord | null = null;
  records.forEach((record, index) => {
    const message = transcriptMessage(record, index);
    if (message) messages.push(message);
    if (isMeaningfulStep(record)) {
      if (message?.role === "user") {
        const endedAt = step && isFinalAnswer(step) ? recordTime(step) : null;
        if (question && endedAt) pastTurnEnds.push({ questionId: question, turnEndedAt: endedAt });
        question = message.id;
      }
      step = record;
    }
    if (record.type !== "PLANNER_RESPONSE") return;
    if (typeof record.model === "string" && record.model) model = record.model;
    // 이어받은 답변의 토큰은 원래 대화에서 이미 셌다.
    if (index < inherited.length) return;
    const usage = plannerTokenUsage(record);
    const occurredAt = recordTime(record);
    // 도구만 부른 단계도 과금되므로 내용 유무와 상관없이 모델 호출마다 토큰 이벤트를 남긴다(#134 방식).
    if (usage && occurredAt && typeof record.step_index === "number") {
      upsertTokenEvent(tokenEvents, { ...usage, key: `antigravity:${location.conversationId}:${record.step_index}`, occurredAt, model: typeof record.model === "string" ? record.model : null });
    }
  });
  const firstUser = messages.find((message) => message.role === "user");
  const createdAt = recordTime(records[0]) ?? summary?.lastModifiedAt ?? new Date().toISOString();
  const updatedAt = recordTime(records.at(-1)) ?? createdAt;
  return {
    provider: "antigravity",
    sessionId: location.conversationId,
    cwd,
    title: (firstUser?.content ?? "").slice(0, 80) || summary?.title || "Antigravity 대화",
    historyFile: file,
    createdAt,
    updatedAt,
    messages,
    model,
    ...turnEnd(records, summary),
    pastTurnEnds,
    // 뒤에서 도는 작업은 원래 대화에 남으므로 이 대화의 기록만 본다.
    ...backgroundWork(own),
    tokenEvents,
    displayTitle: summary?.title || null,
  };
}

// 화면에서 ANSI와 끝의 빈 줄을 걷어낸 줄 배열을 만든다.
function screenLines(output: string): string[] {
  return withoutTaskPanel(stripAnsi(output).replace(/\s+$/, "").split("\n").map((line) => line.replace(/\s+$/, "")));
}

// 백그라운드 명령 목록의 한 줄("● [23:04:22] sleep 300 running", "↓ 5 more"). 1.6.4 실측.
const TASK_PANEL_ROW = /^\s*(?:[^\s>]\s+\[\d{1,2}:\d{2}:\d{2}\]\s|[↑↓] \d+ more\s*$)/;

// 백그라운드 명령이 돌 때 입력창과 상태줄 사이에 끼는 목록과 가로줄을 빼서, 목록이 없을 때와 같은 화면으로 읽게 한다.
function withoutTaskPanel(lines: string[]): string[] {
  // 상태줄 바로 위의 줄을 찾는다. tmux 화면에는 사이에 빈 줄이 있을 수 있다.
  let bottom = lines.length - 2;
  while (bottom >= 0 && !lines[bottom].trim()) bottom -= 1;
  if (bottom < 0 || !RULE_LINE_PATTERN.test(lines[bottom])) return lines;
  let top = bottom - 1;
  while (top >= 0 && TASK_PANEL_ROW.test(lines[top])) top -= 1;
  if (top === bottom - 1 || top < 0 || !RULE_LINE_PATTERN.test(lines[top])) return lines;
  return [...lines.slice(0, top + 1), ...lines.slice(bottom + 1)];
}

// 빈 입력창에 권한 모드를 알려 주는 흐린 글(1.6.4의 네 가지). 사용자가 쓰다 만 글이 아니다.
const MODE_HINTS = [
  "Accept-edits mode: file edits auto-approved",
  "Auto mode: edits & safe commands auto-approved",
  "Plan mode: research & plan only",
  "Best-of-N mode: parallel arms, /model to pick models",
].map((hint) => `${hint} (shift+tab to cycle)`);

// 폭이 좁으면 안내가 "Accept-edits mode: file edits auto..."처럼 잘린다(40칸 실측).
function isModeHint(draft: string): boolean {
  return MODE_HINTS.some((hint) => draft === hint || (/ mode: ?\S.*\.\.\.$/.test(draft) && hint.startsWith(draft.slice(0, -3))));
}

// 마지막으로 내용이 있는 줄.
function lastLine(lines: string[]): string {
  for (let index = lines.length - 1; index >= 0; index -= 1) if (lines[index].trim()) return lines[index];
  return "";
}

// 작업 폴더 신뢰 확인 화면("Do you trust the contents of this project?")이면 선택지 두 줄의 위치를 돌려준다.
function trustPrompt(lines: string[]): { yes: number; no: number } | null {
  const tail = lines.slice(-14);
  const offset = lines.length - tail.length;
  const yes = tail.findIndex((line) => /^\s*(?:>\s*)?Yes, I trust this folder\s*$/.test(line));
  const no = tail.findIndex((line) => /^\s*(?:>\s*)?No, exit\s*$/.test(line));
  if (yes < 0 || no !== yes + 1) return null;
  if (!tail.slice(0, yes).some((line) => /Do you trust the contents of this project\?/.test(line))) return null;
  if (!tail.slice(no).some((line) => /enter Confirm/i.test(line))) return null;
  return { yes: offset + yes, no: offset + no };
}

// 쿼터 한도 모달의 제목 줄("Antigravity CLI   quota limit reached" / "Quota limit reached  (Google AI Pro)")과 선택지 줄.
const QUOTA_TITLE_PATTERN = /^\s*(?:Antigravity CLI\s+)?quota limit reached\b/i;
const QUOTA_OPTION_PATTERN = /^\s*(?:>\s*)?(?:Not now|Wait until quota resets\b.*|Switch model|Upgrade to AI\b.*)\s*$/i;

// agy 1.6.1 쿼터 한도 모달을 창 구조로 감지한다. 맨 아래 키 안내 줄("Keyboard: ↑/↓ Navigate enter Select esc Close")
// 위, 입력창 가로줄 아래 영역에 제목 줄과 독립된 선택지 줄이 있어야 한다. 답변 본문에 같은 문구가 섞여 있다고
// 모달로 보면 자동 Esc가 생성 중인 답변을 끊으므로(#232) 문구 포함 여부만으로는 판정하지 않는다.
function quotaLimitPrompt(lines: string[]): { summary: string } | null {
  // 키 안내 줄 아래에는 오른쪽 정렬 상태줄이 한 줄 더 올 수 있다(Rewind 메뉴 실측과 같은 배치).
  for (let footer = lines.length - 1; footer >= Math.max(0, lines.length - 4); footer -= 1) {
    if (!/↑\/↓ Navigate/i.test(lines[footer]) || !/esc Close/i.test(lines[footer])) continue;
    let top = footer - 1;
    while (top >= Math.max(0, footer - 20) && !RULE_LINE_PATTERN.test(lines[top])) top -= 1;
    const modal = lines.slice(top + 1, footer);
    const title = modal.findIndex((line) => QUOTA_TITLE_PATTERN.test(line));
    if (title < 0 || !modal.slice(title + 1).some((line) => QUOTA_OPTION_PATTERN.test(line))) return null;
    const summary = modal.slice(title).map((line) => line.trim()).filter(Boolean).join("\n");
    return { summary };
  }
  return null;
}

// agy 1.6.4 실행 파일의 ToolConfirmationModel(copyFor·choices·View)에서 뽑은 일회성 승인 쌍이다(#225).
// 질문, 관리자 권한 상승, 권한 부여, 대화 전체 허용, Auto 전환, 영구 저장은 포함하지 않는다.
const AGY_ONCE_CHOICES = new Map([
  ["Run this command?", ["Yes, run command"]],
  ["Accept this file edit?", ["Yes, accept this change"]],
  ["Allow access to this file?", ["Yes, allow access"]],
  ["Allow creation of this file?", ["Yes, allow creation"]],
  ["Allow access to this URL?", ["Yes, allow access"]],
  ["Allow calling this tool?", ["Yes, allow once", "Yes, allow tool call"]],
]);

// 맨 아래 번호 메뉴를 읽는다. 긴 명령이 세션·영구 허용 항목에서 여러 줄로 접혀도 번호만 센다.
// 작업 폴더 밖 파일을 묻는 화면은 안내줄이 "↑/↓ Navigate"나 "↑/↓ Navigate · f full diff"뿐이다(#219).
// 질문이 여러 개면 마지막 화면만 "enter Submit All"로 끝난다(실측).
// 복수 선택은 "space Toggle · enter Submit"이다. 안내줄 문구는 상황마다 달라지므로, 아는 안내줄이 아니어도
// Yes와 No 선택지가 모두 있거나 "Question N/M:" 제목이 있으면 답을 기다리는 화면으로 본다(#225).
function approvalPrompt(lines: string[]): { footer: number; options: ApprovalHintOption[]; multiSelect: boolean; once: string | null; title: string } | null {
  for (let footer = lines.length - 1; footer >= Math.max(0, lines.length - 4); footer -= 1) {
    if (!/↑\/↓ Navigate/i.test(lines[footer])) continue;
    const knownFooter = /tab Amend|enter (?:Select|Confirm)/i.test(lines[footer]);
    const options: ApprovalHintOption[] = [];
    let multiSelect = false;
    for (let i = footer - 1; i >= Math.max(0, footer - 32); i--) {
      const match = lines[i].match(APPROVAL_OPTION_PATTERN);
      if (!match) continue;
      const box = match[2].match(/^\[([ x])\]\s+(.+)$/);
      if (box) multiSelect = true;
      options.unshift(box ? { index: match[1], label: box[2], checked: box[1] === "x" } : { index: match[1], label: match[2] });
      if (match[1] !== "1") continue;
      if (options.length < 2) return null;
      const yesNo = options.some(({ label }) => /^Yes\b/.test(label)) && options.some(({ label }) => /^No\b/.test(label));
      if (!knownFooter && !yesNo && !lines.slice(Math.max(0, i - 8), i).some((line) => QUESTION_TITLE_PATTERN.test(line))) return null;
      const title = lastLine(lines.slice(0, i)).trim();
      const onceLabels = AGY_ONCE_CHOICES.get(title) ?? [];
      const numbered = options.every((option, index) => Number(option.index) === index + 1);
      const once = numbered && options.some(({ label }) => /^No\b/.test(label))
        ? options.find(({ label }) => onceLabels.includes(label))?.index ?? null : null;
      return { footer, options, multiSelect, once, title };
    }
    return knownFooter && options.length >= 2 ? { footer, options, multiSelect, once: null, title: "" } : null;
  }
  return null;
}

// 승인 창이 시작하는 줄을 찾는다. 명령 안에 같은 제목을 적어 앞부분을 숨길 수 있으므로, 제목이 둘 이상이면 처음부터 보여주고 일부만 읽은 것으로 본다.
function approvalStart(lines: string[], approval: { footer: number; title: string; once: string | null; options: ApprovalHintOption[] }): { start: number; incomplete: boolean } {
  const above = lines.slice(0, approval.footer);
  const headings = above.flatMap((line, index) => /Requesting permission for:/.test(line) ? [index] : []);
  // 긴 명령은 앞 네 줄만 두고 "⋯ (44 lines hidden)"으로, 긴 파일은 "… 56 more lines"로 접는다(1.6.4 실측).
  const hidden = (start: number): boolean => /\(\d+ lines hidden\)|\d+ more lines(?:,| \()/.test(above.slice(start).join("\n"));
  // agy는 제목을 줄 맨 앞에, 명령은 들여 써서 그린다.
  if (headings.length) return { start: headings[0], incomplete: headings.length > 1 || !/^Requesting permission for:/.test(above[headings[0]]) || hidden(headings[0]) };
  // 일반 질문은 제목과 선택지만 있으면 답할 수 있다. 관리자 권한 상승처럼 한 번만 허용할 수 없는 권한 요청은 질문이 아니다.
  const command = approval.title === "Run this command?" || approval.options.some(({ label }) => label === "Yes, run command");
  const permission = command || /^Allow\b/.test(approval.title) || approval.options.some(({ label }) => /^Yes, (?:allow|accept|and always)\b/.test(label));
  const rule = above.length - 1 - [...above].reverse().findIndex((line) => /^─{8,}\s*$/.test(line));
  // 질문 창은 가로줄 바로 아래가 질문 제목이다. 위에 지나간 대화나 요청 내용에 같은 글이 있어도 질문으로 보지 않는다.
  const question = approval.once === null && /^Question \d+\/\d+:/.test(above.slice(rule < above.length ? rule + 1 : 0).find((line) => line.trim()) ?? "");
  if (question || !permission) { const start = Math.max(0, approval.footer - 12); return { start, incomplete: !question && hidden(rule < above.length ? Math.max(start, rule) : start) }; }
  if (rule < above.length) return { start: Math.max(0, rule - 1), incomplete: command || hidden(Math.max(0, rule - 1)) };
  // 긴 파일은 창이 화면을 가득 채워 구분선이 밀린다. 맨 윗줄이 바꿀 파일의 경로면 요청의 시작이다.
  const first = Math.max(0, above.findIndex((line) => line.trim()));
  return { start: first, incomplete: !/^(?:[~/]|[A-Za-z]:[\\/]).*\s[+-]\d+\s*$/.test(above[first] ?? "") || hidden(first) };
}

// agy 상태줄 꼬리에 붙는 추론 강도 토큰 목록(`agy --help` 기준).
const AGY_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

// 상태줄 오른쪽 꼬리("accept-edits · Gemini 4 Neon · high", "Gemini Neon · high · ⚑ 1 needs you · alt+[ agents")에서
// 알림·에이전트 단축키 접미사를 건너뛰고 권한 모드·모델·추론 강도를 추출한다.
function statusTail(lines: string[]): { mode: string; model: string; effort: string } | null {
  const chunks = lastLine(lines).trim().split(/\s{2,}/);
  const segments = (chunks.at(-1) ?? "").split(/\s+·\s+/).map((segment) => segment.trim()).filter(Boolean);
  if (segments.length < 2) return null;
  let effortIndex = -1;
  for (let index = segments.length - 1; index >= 1; index -= 1) {
    if (AGY_EFFORTS.has(segments[index].toLowerCase())) {
      effortIndex = index;
      break;
    }
  }
  if (effortIndex < 1) return null;
  const effort = segments[effortIndex];
  const model = segments[effortIndex - 1];
  if (!model) return null;
  const mode = effortIndex >= 2 ? segments[effortIndex - 2] : "default";
  return { mode, model, effort };
}

export class AntigravityAdapter implements ProviderAdapter {
  readonly id = "antigravity" as const;
  readonly displayLabel = "Antigravity";
  readonly rewindTuiTrigger = "double_escape" as const;
  readonly supportsSessionRename = true;
  readonly supportsFork = true;
  // agy에는 분기해서 시작하는 실행 인자가 없고, `--prompt-interactive /fork`는 모델에게 보내는 말이 된다(실측).
  // 원래 대화를 연 화면에 `/fork`를 넣으면 그 자리에서 새 대화로 바뀐다(#231).
  readonly forkInTerminal = {
    command: "/fork",
    find: (sourceSessionId: string, since: number): { sessionId: string; historyFile: string } | null => {
      const appDataDir = path.dirname(this.historyRoot);
      const sessionId = findAgyFork(appDataDir, sourceSessionId, since);
      return sessionId ? { sessionId, historyFile: agyTranscriptFile(appDataDir, sessionId) } : null;
    },
  };
  readonly collectUsage = collectAntigravityUsage;
  // `agy usage`는 등록된 MCP 서버를 매번 모두 띄운다(1.5초 넘는 CPU, 실측).
  readonly costlyUsageCheck = true;
  readonly collectModelOptions = collectAntigravityModelOptions;
  readonly usageWindowId = ANTIGRAVITY_PRIMARY_WINDOW;
  // 사용 중에는 한도를 높게 잡았다가 작업이 끝나면 낮춰 정산한다(실측 99.6% → 99.1%).
  readonly usageSettlesDown = true;
  // agy는 Gemini 모델과 Claude·GPT 모델에 5시간·주간 한도를 따로 둔다(`agy usage --json` 실측).
  readonly usageResetWindowIds = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];
  readonly usageWindowLabels = { "gemini-5h": phrase("Gemini 5시간"), "gemini-weekly": phrase("Gemini 주간"), "3p-5h": phrase("Claude·GPT 5시간"), "3p-weekly": phrase("Claude·GPT 주간") };
  readonly cliVersionCommand = { command: "agy", args: ["--version"] };
  readonly cliUpdateCommand = { command: "agy", args: ["update"] };
  readonly historyRoot = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  // 구조화 조회(`agy usage --json`)가 실패해도 예외 대신 조회 불가 기록을 돌려주므로 TUI 사용량 명령은 쓰지 않는다.
  readonly usageCommands: string[] = [];
  // agy는 새 대화 ID를 미리 정할 수 없다(없는 ID를 주면 경고 뒤 새 대화를 연다, 실측). 첫 프롬프트로 기록을 연결한다.
  readonly supportsNewSessionId = false;

  readonly promptQuirks = {
    // 여러 줄 bracketed paste가 한 번에 들어가는 것은 실측으로 확인했다. 반영 시간을 준 뒤 제출 여부까지 확인한다.
    pasteSubmitDelayMs: 160,
    verifyPromptSubmission: true,
    // 모델 목록은 `agy models`로 만들고 변경은 `/model <ID>` 한 줄로 하므로 `/model` 메뉴를 열지 않는다.
    modelOptionsWithoutMenu: true,
  };

  // 숨김 판정 캐시. 사람 입력이 확인된 기록은 영구히 노출로 확정하고, 아직 빈 기록만 mtime이 바뀔 때 다시 본다.
  private readonly hiddenVerdicts = new Map<string, { stamp: string; hidden: boolean }>();

  // 기본 계정만 지원하므로 계정 설정 폴더는 쓰지 않는다. TODO(#195): agy에는 데이터 폴더 전용 환경변수가 없어
  // 추가 계정은 HOME을 바꿔야 하는데, 그러면 에이전트가 실행하는 git·ssh·gh 설정까지 바뀐다. 이 문제를 풀어
  // 계정 추가를 지원하면 configDir 기준 경로를 돌려준다.
  historyRootFor(configDir: string | null): string {
    return configDir ? path.join(configDir, ".gemini", "antigravity-cli", "brain") : this.historyRoot;
  }

  // CLI(`.gemini/antigravity-cli/brain`)와 데스크톱 앱(`.gemini/antigravity/brain`) 기록을 함께 발견한다.
  historyRootsFor(configDir: string | null): string[] {
    if (configDir) return [this.historyRootFor(configDir)];
    const home = os.homedir();
    return [
      this.historyRoot,
      path.join(home, ".gemini", "antigravity", "brain"),
    ];
  }

  // 새 채팅과 재개는 Auto로 실행하고 읽기 전용 프로필은 Plan을 유지한다.
  createLaunch(_cwd: string, resumeSessionId?: string, _newSessionId?: string, profile?: ProviderLaunchProfile): ProviderLaunch {
    const args = ["--mode", profile?.sandbox === "read-only" ? "plan" : "auto"];
    if (profile) {
      if (profile.allowedTools.length || profile.disallowedTools.length) throw new TextError("Antigravity TUI는 도구 허용·차단 project profile을 지원하지 않습니다.");
      // approvalMode가 never여도 승인을 끄지 않는다. agy의 읽기 전용(Plan)은 지시일 뿐이고 `--sandbox`는 지원하지 않는 컴퓨터에서 그냥 풀려,
      // 승인을 끄면 어떤 제한도 남지 않는다(1.6.4 실행 파일 확인).
      if (profile.model) args.push("--model", profile.model);
      if (profile.reasoningEffort) args.push("--effort", profile.reasoningEffort);
      for (const directory of profile.additionalWritePaths) args.push("--add-dir", directory);
    }
    if (resumeSessionId) args.push("--conversation", resumeSessionId);
    return { command: "agy", args };
  }

  // 기록 파일의 위치는 그대로이고 대화 파일에 적힌 폴더만 바꾼다(#267).
  relocateSession(session: { sessionId: string; historyFile: string }, from: string, to: string): string | null {
    const location = transcriptLocation(session.historyFile);
    if (!location) throw new TextError("agy 대화 기록의 위치를 확인할 수 없습니다.");
    relocateAgyWorkspace(location.appDataDir, location.conversationId, from, to);
    return null;
  }

  // transcript.jsonl만 대화 기록으로 받는다. 같은 폴더의 transcript_full.jsonl은 잘린 글을 채울 때만 읽는다.
  parseHistoryFile(file: string): HistorySession | null {
    return parseTranscript(file);
  }

  // 분기만 하고 아직 말하지 않은 대화처럼, 기록 파일이 생기기 전에도 보여줄 대화가 있으면 돌려준다(#231).
  readUnwrittenHistory(file: string): HistorySession | null {
    return parseTranscript(file);
  }

  // 서브 에이전트나 백그라운드 명령이 남아 있으면 요약 DB의 not_fully_idle이 1이다(실측).
  hasRunningBackgroundWork(file: string): boolean | null {
    const location = transcriptLocation(file);
    return location ? readSummaries(location.appDataDir).get(location.conversationId)?.notFullyIdle ?? null : null;
  }

  // 답변을 취소하면 기록에는 아무것도 남지 않고 요약 DB만 유휴로 바뀐다. 마지막 기록 뒤에 유휴가 됐으면 작업 중이 아니다(#151).
  isWorkingElsewhere(file: string): boolean | null {
    const location = transcriptLocation(file);
    const summary = location ? readSummaries(location.appDataDir).get(location.conversationId) : undefined;
    if (!summary || summary.status !== "CASCADE_RUN_STATUS_IDLE" || summary.notFullyIdle || !summary.lastModifiedAt) return null;
    // 실측상 유휴 시각이 마지막 기록보다 1초 안쪽으로 앞서기도 한다.
    try { return Date.parse(summary.lastModifiedAt) + 2_000 >= fs.statSync(file).mtimeMs ? false : null; } catch { return null; }
  }

  // 지난번에 확인한, 목록에 보이는 기록을 다시 읽지 않게 기억한다(#198).
  rememberVisibleHistoryFile(file: string): void {
    this.hiddenVerdicts.set(file, { stamp: "", hidden: false });
  }

  // 대화 transcript가 아닌 JSONL(brain 아래 작업 산출물 등), 다른 대화가 띄운 하위 에이전트 대화, 사람 입력이 없는
  // 대화는 채팅 목록에 올리지 않는다.
  isHiddenHistoryFile(file: string): boolean {
    const location = transcriptLocation(file);
    if (!location) return true;
    const cached = this.hiddenVerdicts.get(file);
    if (cached && !cached.hidden) return false;
    let stamp: string;
    try {
      const stat = fs.statSync(file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // 분기만 하고 아직 말하지 않은 대화는 기록 파일이 없을 뿐이다(#231).
      return !agyForkOrigin(location.appDataDir, location.conversationId);
    }
    if (cached && cached.stamp === stamp) return cached.hidden;
    const summary = readSummaries(location.appDataDir).get(location.conversationId);
    const firstUser = (readTranscript(file) ?? []).map((record) => userRequest(record)).find((value): value is string => value !== null) ?? null;
    const isKeepalive = Boolean(
      (summary?.cwd && /wam-agy-keepalive-/i.test(summary.cwd))
      || (firstUser !== null && isAntigravityUsageKeepalivePrompt(firstUser)),
    );
    const hidden = !!summary?.parentConversationId || firstUser === null || isKeepalive;
    this.hiddenVerdicts.set(file, { stamp, hidden });
    return hidden;
  }

  // 도구 호출 전에도 설명 답변이 남으므로 "내용 있는 답변"이 아니라 턴 종료만 완료로 인정한다(Grok과 같은 이유).
  // 요약 DB에 적힌 이 대화의 실행 상태. 쉬고 있을 때만 시각을 함께 봐서 일하는 중에는 되풀이해 읽지 않는다.
  turnState(file: string): string {
    const location = transcriptLocation(file);
    const summary = location ? readSummaries(location.appDataDir).get(location.conversationId) : undefined;
    return summary ? `${summary.status}:${summary.notFullyIdle}:${summary.status === "CASCADE_RUN_STATUS_IDLE" ? summary.lastModifiedAt : ""}` : "";
  }

  evaluateHistorySync(context: HistorySyncContext): HistorySyncDecision {
    const markBusy = context.newMessages.some((message) => message.role === "user" || message.role === "tool");
    return { markBusy: markBusy && !context.isTurnEnd, clearBusy: context.isTurnEnd, notifyCompletion: context.isTurnEnd };
  }

  // 첫 실행 화면에는 채팅 입력을 넣지 않고 승인 카드로도 만들지 않는다(#258).
  readStartupBlocker(output: string): StartupBlocker | null {
    return readStartupBlocker("antigravity", output);
  }

  // 입력 대기 상태인지 판정한다. 맨 아래 줄이 "? for shortcuts"이고 입력창이 비어 있어야 한다.
  isReady(output: string): boolean {
    if (this.readStartupBlocker(output)) return false;
    const lines = screenLines(output);
    if (trustPrompt(lines) || quotaLimitPrompt(lines) || approvalPrompt(lines)) return false;
    if (!/^\s*\?\s+for shortcuts\b/.test(lastLine(lines))) return false;
    return this.readPromptDraft(output) === "";
  }

  // 응답 생성 중인지 판정한다. 맨 아래 "esc to cancel"은 메뉴·자동완성이 떠 있을 때도 나오므로 조작 안내가 없을 때만 인정한다.
  isBusy(output: string): boolean {
    const lines = screenLines(output);
    if (trustPrompt(lines) || quotaLimitPrompt(lines) || approvalPrompt(lines)) return false;
    const tail = lines.slice(-4);
    if (tail.some((line) => MENU_HINT_PATTERN.test(line))) return false;
    if (/^\s*esc to cancel\b/.test(lastLine(lines)) || AGY_QUEUE_FOOTER.test(lastLine(lines))) return true;
    return lines.slice(-10).some((line) => SPINNER_LINE_PATTERN.test(line));
  }

  // 작업 중에 받아 둔 글 목록을 화면에서 읽는다(#226).
  readCliQueue({ screen }: { screen: string; historyFile: string | null }): string[] {
    return readAgyCliQueue(screenLines(screen).join("\n"));
  }

  // agy가 Alt+M을 안내할 때만 바로 보내기를 쓴다(#226).
  // WAM이 두 번째로 열었을 때만 안다. 먼저 연 쪽에는 CLI가 아무 흔적도 남기지 않는다(#296).
  openElsewhere({ screen }: { screen: string }): OpenElsewhere | null {
    return agyOpenElsewhere(screen) ? { where: "terminal", blocked: false } : null;
  }

  cliSendNowKey(screen: string): CliSendNowKey | null {
    return agySendNowKey(screenLines(screen).join("\n"));
  }

  // 입력창(맨 아래 두 가로줄 사이)의 미전송 텍스트를 읽는다. 메뉴·승인처럼 입력창 구조가 아니면 null이다.
  readPromptDraft(output: string): string | null {
    if (this.readStartupBlocker(output)) return null;
    const lines = screenLines(output);
    if (trustPrompt(lines) || quotaLimitPrompt(lines) || approvalPrompt(lines)) return null;
    let end = lines.length - 1;
    while (end >= 0 && !lines[end].trim()) end -= 1;
    // 아래 가로줄 밑에는 상태줄 한 줄, 또는 슬래시 자동완성 후보·안내·상태줄(최대 4줄)만 온다.
    let bottom = -1;
    for (let index = end; index >= Math.max(0, end - 4); index -= 1) {
      if (RULE_LINE_PATTERN.test(lines[index])) { bottom = index; break; }
    }
    if (bottom < 1) return null;
    let top = -1;
    for (let index = bottom - 1; index >= Math.max(0, bottom - 40); index -= 1) {
      if (RULE_LINE_PATTERN.test(lines[index])) { top = index; break; }
    }
    if (top < 0 || top === bottom - 1) return null;
    const box = lines.slice(top + 1, bottom);
    const first = box[0].match(/^\s*>\s?(.*)$/);
    if (!first) return null;
    // 둘째 줄부터는 두 칸 들여쓰기로 이어진다(여러 줄 붙여넣기 실측).
    const draft = [first[1], ...box.slice(1).map((line) => line.replace(/^ {2}/, ""))].join("\n").trim();
    return isModeHint(draft) ? "" : draft;
  }

  // 사용량은 collectUsage(`agy usage --json`)로만 조회한다. TUI 화면에서는 읽지 않는다.
  parseUsage(): Partial<UsageRecord> {
    return { provider: "antigravity", data_status: "unavailable", error_code: "parse_failed", summary: null, used_percent: null, remaining_percent: null, reset_at: null, details_json: null };
  }

  // 폴더 신뢰, 쿼터 한도 모달, 번호 메뉴를 감지하고 명시적인 실행 승인만 자동 처리 대상으로 표시한다.
  detectApproval(output: string): ApprovalHint | null {
    if (this.readStartupBlocker(output)) return null;
    const lines = screenLines(output);
    const trust = trustPrompt(lines);
    if (trust) return { requestType: "trust_directory", summary: lines.slice(Math.max(0, trust.yes - 8), trust.no + 1).join("\n").trim() };
    const quota = quotaLimitPrompt(lines);
    if (quota) return { requestType: "rate_limit_options", summary: quota.summary };
    const approval = approvalPrompt(lines);
    if (!approval) return null;
    const { start, incomplete } = approvalStart(lines, approval);
    const summary = lines.slice(start, approval.footer).join("\n").trim();
    const executionPermission = approval.once !== null;
    if (!executionPermission && approval.options.length >= 2) {
      let firstOptIdx = -1;
      for (let idx = approval.footer - 1; idx >= Math.max(0, approval.footer - 32); idx -= 1) {
        if (/^\s*(?:>\s*)?1\.\s+/.test(lines[idx])) {
          firstOptIdx = idx;
          break;
        }
      }
      const rawHeader = firstOptIdx > 0 ? lines.slice(Math.max(0, firstOptIdx - 6), firstOptIdx) : [];
      let ruleIdx = -1;
      for (let idx = rawHeader.length - 1; idx >= 0; idx -= 1) {
        if (RULE_LINE_PATTERN.test(rawHeader[idx])) {
          ruleIdx = idx;
          break;
        }
      }
      const headerSlice = ruleIdx >= 0 ? rawHeader.slice(ruleIdx + 1) : rawHeader;
      // 모르는 모양의 승인이면 무엇을 허용하는지 볼 수 있게 요청 전체를 질문으로 보여준다.
      const asked = firstOptIdx > start && /Requesting permission for:/.test(lines[start]) ? lines.slice(start, firstOptIdx) : headerSlice;
      const question = asked.map((line) => line.trim()).filter(Boolean).join("\n") || undefined;
      return {
        requestType: "tool_permission_prompt",
        // 체크하거나 커서를 옮겨도 같은 질문으로 보도록 표시를 지운다.
        summary: approval.multiSelect ? summary.replace(/^\s*(?:>\s*)?(\d+\.\s+)\[[ x]\]/gm, "  $1[ ]").replace(/^\s*>\s*(?=\d+\.\s)/gm, "  ") : summary,
        executionPermission,
        question,
        options: approval.options,
        ...(approval.multiSelect ? { multiSelect: true } : {}),
        ...(incomplete ? { incomplete: true } : {}),
      };
    }
    return { requestType: "tool_permission_prompt", summary, executionPermission, ...(incomplete ? { incomplete: true } : {}) };
  }

  // 선택지 번호가 상황마다 달라질 수 있어 고정 매핑을 두지 않는다. 실제 판정은 resolveApprovalInput이 화면을 보고 한다.
  approvalInput(): string {
    return "";
  }

  // 지금 화면의 선택지를 보고 보낼 키를 정한다. 확신할 수 없으면 null이라 아무 키도 보내지 않는다.
  resolveApprovalInput(decision: "accept" | "acceptForSession" | "decline" | "cancel", requestType: string, output: string): string | null {
    if (requestType === "rate_limit_options") {
      if (decision !== "accept" && decision !== "acceptForSession") return null;
      return this.resolveRateLimitInput(decision, output);
    }
    const lines = screenLines(output);
    if (requestType === "trust_directory") {
      const trust = trustPrompt(lines);
      if (!trust) return null;
      const yesSelected = /^\s*>/.test(lines[trust.yes]);
      const noSelected = /^\s*>/.test(lines[trust.no]);
      // 번호 없는 메뉴라 커서 위치를 보고 Enter 또는 아래 화살표+Enter를 보낸다(전송부가 tmux 키로 바꾼다).
      // 위 화살표는 전송부가 지원하지 않으므로 커서가 "No"에 가 있는데 수락하는 경우는 추측하지 않고 보내지 않는다.
      if (decision === "decline" || decision === "cancel") return noSelected ? "\r" : yesSelected ? "\u001b[B\r" : null;
      return yesSelected ? "\r" : null;
    }
    const approval = approvalPrompt(lines);
    if (!approval) return null;
    // 숫자 키 하나로 즉시 선택된다(실측). Enter를 붙이면 다음 화면에 빈 Enter가 들어가므로 붙이지 않는다.
    const find = (predicate: (label: string) => boolean): string | null => approval.options.find((option) => predicate(option.label))?.index ?? null;
    if (decision === "decline" || decision === "cancel") return find((label) => /^No\b/i.test(label));
    const once = approval.once ?? find((label) => /^Yes\b/i.test(label) && !/always/i.test(label));
    // "settings.json에 영구 저장" 선택지는 이번 대화 범위를 넘으므로 세션 승인에 매핑하지 않는다.
    if (decision === "acceptForSession") return find((label) => /always allow in this conversation/i.test(label)) ?? once;
    return once;
  }

  // Antigravity 쿼터 한도 모달이 떠 있으면 Esc로 모달을 닫아 입력 대기 상태로 복구하고 재설정까지 대기한다.
  resolveRateLimitInput(_decision: "accept" | "acceptForSession", output: string): string | null {
    return quotaLimitPrompt(screenLines(output)) ? "\u001b" : null;
  }

  // 상태줄 꼬리에서 현재 모델 이름을 읽는다(작업 중 상태줄에는 없을 수 있다).
  detectModel(output: string): string | null {
    return statusTail(screenLines(output))?.model ?? null;
  }

  // 상태줄 꼬리에서 권한 모드를 읽는다. 기본 모드는 아무 표시가 없다(accept-edits·plan·auto만 표시, 실측).
  detectPermissionMode(output: string): string | null {
    return statusTail(screenLines(output))?.mode ?? null;
  }

  // `/model <모델 ID>`로 모델을 바꾼다. 추론 강도가 ID에 포함돼 있어 강도만 따로 보내지 않는다(실측: "Model set to …").
  async applyModelSelection(io: TmuxIO, _modelIndex: number, _effortId: string | null, modelId?: string | null): Promise<void> {
    if (!modelId) return;
    io.sendText(`/model ${modelId}`);
    await io.wait(150);
    io.sendEnter();
  }

  // `agy models` 조회가 실패했을 때의 대비값. 화면의 현재 모델만 알려 준다.
  parseModelOptions(output: string): ModelOptions {
    const tail = statusTail(screenLines(output));
    return { provider: "antigravity", currentModel: tail?.model ?? null, currentEffort: tail?.effort ?? null, models: [], efforts: [] };
  }
}
