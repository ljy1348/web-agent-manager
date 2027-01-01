import { plainResetText } from "../../shared/usage-reset";
import { emptyLostRecordState, recoverLostRecords, type LostRecordState } from "./claude-lost-records";
import fs from "node:fs";
import { claudeSendNowKey, readClaudeCliQueue, type CliSendNowKey } from "./cli-queue";
import { parseCrossSessionMessage, type OpenElsewhere } from "../../shared/cross-session";
import { isProcessAlive, isSameProcessAlive } from "../core/process-alive";
import { answerClaudeQuestion, readClaudeQuestion } from "./claude-question";
import { questionHint } from "./screen-question";
import os from "node:os";
import path from "node:path";
import { phrase } from "../../shared/i18n";
import type { ApprovalHint, BackgroundTaskState, HistoryMessage, HistorySyncContext, HistorySyncDecision, HistorySession, HistoryTokenEvent, HistoryTokenUsage, ModelChoice, ModelOptions, ProviderAdapter, ProviderLaunch, ProviderLaunchProfile, TmuxIO, QuestionStep } from "./provider";
import { endBackgroundCommand, endBackgroundTask, startBackgroundCommand, startBackgroundTask, upsertTokenEvent } from "./provider";
import type { UsageRecord, UsageWindow } from "../../shared/types";
import { attachTurnTokenUsage, extractContent, fallbackId, fileChangeDiff } from "./history-utils";
import { stripAnsi, stripWindowsVerbatimPrefix } from "../core/security";
import { readShellModeDraft } from "./shell-mode";
import { readStartupBlocker, type StartupBlocker } from "./startup-screen";
import { isExpiredResetTime } from "./usage-utils";
import { USAGE_KEEPALIVE_PROMPT } from "../../shared/usage-keepalive";
import { collectClaudeModelOptions, collectClaudeUsage } from "./claude-usage-collector";
import { formatClaudeModelId } from "../../shared/model-label";
import { TextError } from "../core/text-error";

// Claude API 프로토콜은 도구 실행 결과를 "user" 역할 턴으로 되돌려주므로,
// 사람이 입력한 메시지와 구분하기 위해 tool_result만 담긴 턴인지 확인한다.
function isToolResultOnly(rawContent: unknown): boolean {
  if (!Array.isArray(rawContent) || !rawContent.length) return false;
  return rawContent.every((item) => !!item && typeof item === "object" && (item as Record<string, unknown>).type === "tool_result");
}

// assistant 메시지에 실제 도구 호출 블록이 들어있는지 확인한다.
function hasToolUseBlock(rawContent: unknown): boolean {
  return Array.isArray(rawContent) && rawContent.some((item) => !!item && typeof item === "object" && (item as Record<string, unknown>).type === "tool_use");
}

// /exit, /clear 같은 로컬 슬래시 명령은 모델로 전달되지 않고 CLI가 직접 처리하지만, 그 실행 자체와
// 결과 출력도 "user" 역할 턴으로 JSONL에 남는다(웹에서 "터미널 종료" 시 보내는 /exit도 동일). 실제
// 사람의 대화 내용이 아니라 명령 실행 로그이므로 일반 채팅 말풍선으로 보이면 혼란스러워 시스템 항목으로 뺀다.
const LOCAL_COMMAND_PATTERN = /<(command-name|command-message|command-args|local-command-stdout|local-command-stderr)>|^\s*<bash-(?:stdout|stderr)>/;
// 실제 CLI의 /model 화면 effort 게이지는 Low·Medium·High·xHigh·Max 5단계이고 xHigh와 Max는 서로 다른
// 위치(Max만 별도 경고 문구 있음)라, 예전에 xHigh를 max로 합쳐 4단계로 취급하던 코드는 화살표 이동
// 칸수 계산이 실제 게이지와 어긋나 엉뚱한 단계에 저장되는 문제가 있었다(실제 CLI로 재현·확인함).
const CLAUDE_EFFORTS: ModelChoice[] = [
  { index: 1, id: "low", label: "Low" },
  { index: 2, id: "medium", label: "Medium" },
  { index: 3, id: "high", label: "High" },
  { index: 4, id: "xhigh", label: "xHigh" },
  { index: 5, id: "max", label: "Max" },
];

// Claude effort 라벨을 API에서 쓰는 안정 ID로 정규화한다.
function claudeEffortId(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value.toLowerCase().replace(/\s+/g, "");
  if (["low", "medium", "high", "xhigh", "max"].includes(normalized)) return normalized;
  return null;
}

function claudeSelectionSlug(value: string | null | undefined): string {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// Claude 화면 스크롤백에 남은 예전 effort 결과보다 가장 최근 effort 표시를 우선한다.
function lastClaudeEffortId(text: string, pattern: RegExp): string | null {
  const matches = [...text.matchAll(pattern)];
  return claudeEffortId(matches.at(-1)?.[1]);
}

function isLocalCommand(content: string): boolean {
  return LOCAL_COMMAND_PATTERN.test(content);
}

// 직접 입력한 스킬·사용자 정의 명령(`/이름 내용`)을 친 그대로 되돌린다. /exit 같은 내장 명령은 command-name이 먼저 오지만,
// 모델에 전달되는 이 형식은 command-message가 먼저 온다. 그대로 두면 사용자가 쓴 문장이 로컬 명령으로 숨는다(#106).
function typedSkillCommand(content: string): string | null {
  const match = content.match(/^\s*<command-message>[\s\S]*?<\/command-message>\s*<command-name>([\s\S]*?)<\/command-name>(?:\s*<command-args>([\s\S]*?)<\/command-args>)?\s*$/);
  return match ? `${match[1].trim()} ${match[2]?.trim() ?? ""}`.trim() : null;
}

// `! 명령`으로 실행한 셸 명령도 친 그대로 되돌린다(#195).
function typedShellCommand(content: string): string | null {
  const match = content.match(/^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/);
  return match ? `!${match[1].trimEnd()}` : null;
}

// CLI가 스스로 넣은 isMeta 턴의 종류를 정한다. 스킬 설명문은 따로 이름을 붙여 보여준다(#106).
function claudeMetaKind(content: string): string {
  if (/^\s*<local-command-caveat>/.test(content)) return "local_command";
  return /^\s*(?:Base directory for this skill:|\(Re-invocation of \/)/.test(content) ? "skill_instructions" : "cli_note";
}

// 백그라운드 서브에이전트(Task 도구)·백그라운드 명령이 끝나면 그 결과가 "user" 역할 턴으로 주입된다
// (실제 사람이 입력한 게 아니라 하네스가 비동기로 알려주는 완료 통지). 이것도 사람이 친 것처럼
// 채팅 말풍선에 뜨면 혼란스러워, local-command와 같은 방식으로 시스템 항목으로 뺀다.
const TASK_NOTIFICATION_PATTERN = /^\s*<task-notification>/;
function isTaskNotification(content: string): boolean {
  return TASK_NOTIFICATION_PATTERN.test(content);
}

// Claude assistant 레코드의 API usage를 채팅 공통 토큰 수치로 변환한다.
function parseClaudeTokenUsage(value: unknown): HistoryTokenUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  const number = (key: string): number => typeof usage[key] === "number" && Number.isFinite(usage[key]) && Number(usage[key]) >= 0 ? Number(usage[key]) : 0;
  const inputTokens = number("input_tokens");
  const cacheCreationInputTokens = number("cache_creation_input_tokens");
  const cacheReadInputTokens = number("cache_read_input_tokens");
  const outputTokens = number("output_tokens");
  const totalTokens = inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens;
  if (!totalTokens) return undefined;
  const short = (usage.cache_creation as { ephemeral_5m_input_tokens?: unknown } | null | undefined)?.ephemeral_5m_input_tokens;
  return {
    inputTokens, cachedInputTokens: 0, cacheCreationInputTokens, cacheReadInputTokens, outputTokens, reasoningOutputTokens: 0, totalTokens,
    ...(typeof short === "number" && short > 0 ? { cacheCreation5mInputTokens: short } : {}),
  };
}

// Opus 5.5부터 도구 사이의 공개 진행 설명(터미널의 "· summary" 줄)을 thinking 블록에 반환한다. 이 문자열은
// 표시용 요약이며 내부 추론은 signature에 담긴다. CLI가 이미 기록한 표시 문자열만 보존한다.
// https://platform.claude.com/docs/en/models/opus-5-5/migration-guide
// 모델 이름으로만 고르면 새 모델마다 빠지므로(#101: Opus 5.6) CLI가 남기는 표시 방식(thinkingDisplay)을 기준으로 본다.
// 모델 이름은 그 필드가 없던 이전 기록용이다. 다른 thinking 처리와 공통 파서(Codex·Grok)는 기존대로 유지한다.
function extractClaudeContent(value: unknown, model: unknown, thinkingDisplay: unknown): string {
  if ((thinkingDisplay !== "updates" && model !== "claude-opus-5-5") || !Array.isArray(value)) return extractContent(value);
  return extractContent(value.map((item) => {
    if (!item || typeof item !== "object") return item;
    const block = item as Record<string, unknown>;
    if (block.type !== "thinking") return item;
    return typeof block.thinking === "string" && block.thinking.trim()
      ? { type: "text", text: block.thinking }
      : null;
  }));
}

// 새 Claude Code(2.1.346~)가 여러 줄 입력을 감싸는 pasted_content 태그를 벗겨 보낸 원문으로 되돌린다. 원문과 달라지면
// 위임 완료 판정과 화면의 전송 확인이 짝을 못 찾는다(#100). 여닫는 태그의 id가 같은 경우만 벗긴다.
function unwrapPastedContent(text: string): string {
  if (!text.includes("<pasted_content id=")) return text;
  const unwrapped = text.replace(/<pasted_content id="([^"]+)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">/g, "$2");
  return unwrapped === text ? text : unwrapped.trim();
}

// 다른 Claude 세션이 보낸 메시지를 태그와 안내문 없이 보낸 세션의 이름과 함께 남긴다(#295).
function peerMessage(content: string, id: string, createdAt: string): HistoryMessage | null {
  const peer = parseCrossSessionMessage(content);
  return peer && { id, role: "system", kind: "peer_message", content: peer.body, createdAt, sender: peer.name };
}

// 작업 중에 사람이 보낸 입력을 담은 queued_command 첨부를 user 메시지로 바꾼다(작업 알림·서브에이전트 보고는 제외).
function parseClaudeQueuedPrompt(record: Record<string, unknown>, line: string): HistoryMessage | null {
  const attachment = record.attachment && typeof record.attachment === "object" ? record.attachment as Record<string, unknown> : null;
  if (!attachment || attachment.type !== "queued_command" || attachment.commandMode !== "prompt") return null;
  const origin = attachment.origin && typeof attachment.origin === "object" ? (attachment.origin as Record<string, unknown>).kind : undefined;
  if (origin === "peer") return peerMessage(extractContent(attachment.prompt), String(record.uuid ?? fallbackId(line)), String(attachment.timestamp ?? record.timestamp ?? new Date().toISOString()));
  if (origin !== "human") return null;
  const content = unwrapPastedContent(extractContent(attachment.prompt));
  if (!content.trim()) return null;
  return {
    id: String(record.uuid ?? fallbackId(line)),
    role: "user",
    kind: "text",
    content,
    createdAt: String(attachment.timestamp ?? record.timestamp ?? new Date().toISOString()),
  };
}

// Claude JSONL 레코드에서 대화 메시지를 공통 형태로 변환한다.
function parseClaudeMessage(record: Record<string, unknown>, line: string): HistoryMessage | null {
  const type = String(record.type ?? "");
  // 작업 중 입력은 user 레코드 없이 queue-operation과 queued_command 첨부로만 남는다. 그대로 두면 기록에서 빠지고
  // 화면의 낙관적 말풍선이 짝을 못 찾아 맨 아래에 남았다(#239). 실측상 같은 입력이 user 레코드로 중복 기록되지는 않는다.
  if (type === "attachment") return parseClaudeQueuedPrompt(record, line);
  if (!['user', 'assistant', 'system'].includes(type)) return null;
  const message = record.message && typeof record.message === "object" ? record.message as Record<string, unknown> : {};
  const rawContent = message.content ?? record.content;
  const recordedContent = type === "assistant" ? extractClaudeContent(rawContent, message.model, record.thinkingDisplay)
    : type === "user" && !isToolResultOnly(rawContent) ? unwrapPastedContent(extractContent(rawContent)) : extractContent(rawContent);
  const typedSkill = type === "user" && !isToolResultOnly(rawContent) ? typedSkillCommand(recordedContent) ?? typedShellCommand(recordedContent) : null;
  const content = typedSkill ?? (type === "user" ? claudeFileDiff(record) : null) ?? recordedContent;
  if (!content) return null;
  // 쉬는 동안 받은 세션 간 메시지. 사람이 태그를 직접 쓴 글과 섞이지 않게 CLI가 넣은 턴만 본다(#295).
  const peer = type === "user" && record.isMeta === true ? peerMessage(content, String(record.uuid ?? fallbackId(line)), String(record.timestamp ?? new Date().toISOString())) : null;
  if (peer) return peer;
  const isProgressUpdate = type === "assistant" && !extractContent(rawContent);
  const isToolResult = type === "user" && isToolResultOnly(rawContent);
  const isTaskNotif = type === "user" && !isToolResult && isTaskNotification(content);
  const isLocalCmd = type === "user" && !isToolResult && !isTaskNotif && isLocalCommand(content);
  // /compact(또는 컨텍스트 한도로 인한 자동 압축)가 실행되면 CLI가 그 요약 전체를 "user" 역할 턴으로
  // 주입한다(API 프로토콜상 다음 턴을 이어가려면 user 턴이 필요해서다) — 그래서 이 필드가 없으면 실제
  // 사람이 그 긴 요약문 전체를 직접 친 것처럼 채팅 말풍선에 보였다(실사용 보고로 확인). CLI가 정확히
  // 이런 합성 턴을 구분하려고 남기는 isCompactSummary 플래그로 걸러 시스템 항목으로 뺀다.
  const isCompactSummary = type === "user" && !isToolResult && record.isCompactSummary === true;
  // 스킬 설명문·이미지 크기 안내처럼 CLI가 넣은 턴은 isMeta로 표시된다. 사람이 쓴 글이 아니므로 시스템 항목으로 뺀다(#106).
  // 턴의 끝이 아닌데 CLI가 답처럼 넣은 글. 멈춘 턴을 이어서 답한 것으로 보지 않게 뺀다(#339).
  const isCliReply = type === "assistant" && message.model === SYNTHETIC_MODEL && record.isApiErrorMessage !== true && message.stop_reason !== "end_turn";
  const metaKind = isCliReply ? "cli_note" : type === "user" && record.isMeta === true && !isToolResult && !isTaskNotif && !isLocalCmd && !isCompactSummary ? claudeMetaKind(content) : null;
  const role = isCliReply ? "system" : type === "assistant" ? "assistant" : isToolResult ? "tool" : isTaskNotif || isLocalCmd || isCompactSummary || metaKind ? "system" : type === "user" ? "user" : "system";
  // stop_reason이 "tool_use"면 도구 호출을 위해 멈춘 중간 턴이라 실제 응답 완료가 아니다.
  // 이 구분이 없으면 도구를 여러 번 호출하는 동안 매번 "응답 완료"로 오인해 작업중 표시가 풀렸다.
  const stopReason = typeof message.stop_reason === "string" ? message.stop_reason : "";
  const hasToolUse = type === "assistant" && hasToolUseBlock(rawContent);
  const isToolCallStep = type === "assistant" && (stopReason === "tool_use" || hasToolUse);
  const isTurnEndStep = type === "assistant" && stopReason === "end_turn" && !hasToolUse && !isProgressUpdate;
  // 한도·API 오류로 끝난 턴은 CLI가 end_turn 없이 오류 안내만 남긴다. 완료는 아니지만 작업도 멈췄다(#172).
  const isTurnErrorStep = type === "assistant" && record.isApiErrorMessage === true && !hasToolUse;
  return {
    id: String(record.uuid ?? record.messageId ?? message.id ?? fallbackId(line)),
    role,
    kind: isToolResult ? "tool_result" : isTaskNotif ? "task_notification" : isLocalCmd ? "local_command" : isCompactSummary ? "compact_summary" : metaKind ? metaKind : isProgressUpdate ? "progress_update" : isTurnErrorStep ? "turn_error" : isToolCallStep ? "tool_call" : isTurnEndStep ? "turn_end" : String(record.subtype ?? "text"),
    content,
    createdAt: String(record.timestamp ?? new Date().toISOString()),
    // 분리 기록된 진행 블록은 같은 API 응답의 본문·도구 레코드와 usage를 공유하므로 중복 집계하지 않는다.
    tokenUsage: type === "assistant" && !isProgressUpdate ? parseClaudeTokenUsage(message.usage) : undefined,
  };
}

interface ClaudeHistoryState extends BackgroundTaskState {
  sessionId: string;
  cwd: string;
  model: string | null;
  aiTitle: string | null;
  messages: HistoryMessage[];
  tokenEvents: HistoryTokenEvent[];
  lost: LostRecordState;
}

// 뒤로 보낸 명령의 이름을 그 명령을 호출한 기록에서 찾는다. 설명이 없으면 명령 자체를 쓴다.
function claudeCommandLabel(messages: HistoryMessage[], record: Record<string, unknown>): string {
  const callId = String(record.sourceToolAssistantUUID ?? record.parentUuid ?? "");
  const call = messages.slice(-50).reverse().find((message) => message.id === callId)?.content ?? "";
  const field = (name: string): string => {
    const value = new RegExp(`"${name}": ("(?:[^"\\\\]|\\\\.)*")`).exec(call)?.[1];
    return value ? String(JSON.parse(value)) : "";
  };
  return field("description") || field("command");
}

interface ClaudeDiffHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }
const hunkBody = (hunks: ClaudeDiffHunk[]): string => hunks.map((hunk) => [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines].join("\n")).join("\n");

// 명령이 바꾼 파일은 명령 결과의 bashEditDiff에 따로 있다(#218). CLI가 내용을 담지 않은 나머지 파일은 이름만 보여 준다.
function claudeCommandDiff(record: Record<string, unknown>): string | null {
  const diff = (record.toolUseResult as { bashEditDiff?: { files?: unknown; changedFiles?: unknown } } | null | undefined)?.bashEditDiff;
  if (!diff || !Array.isArray(diff.files)) return null;
  const cwd = String(record.cwd ?? "");
  const files = (diff.files as Array<{ filePath?: unknown; hunks?: ClaudeDiffHunk[]; created?: boolean; deleted?: boolean }>).filter((file) => typeof file.filePath === "string");
  const whole = (file: { hunks?: ClaudeDiffHunk[] }): string => (file.hunks ?? []).flatMap((hunk) => hunk.lines.map((line) => line.slice(1))).join("\n");
  const shown = files.map((file) => fileChangeDiff(String(file.filePath), cwd, file.created ? { added: whole(file) } : file.deleted ? { deleted: whole(file) } : { body: hunkBody(file.hunks ?? []) }));
  const rest = (Array.isArray(diff.changedFiles) ? diff.changedFiles : []).filter((name): name is string => typeof name === "string" && !files.some((file) => file.filePath === name));
  return [...shown, ...rest.map((name) => fileChangeDiff(name, cwd, { body: "" }))].join("\n") || null;
}

// 파일 수정 결과에 함께 기록된 변경을 diff로 바꾼다. 변경이 없는 결과면 null이다(#138).
function claudeFileDiff(record: Record<string, unknown>): string | null {
  const result = record.toolUseResult && typeof record.toolUseResult === "object" ? record.toolUseResult as Record<string, unknown> : null;
  if (typeof result?.filePath !== "string" || !Array.isArray(result.structuredPatch)) return null;
  const cwd = String(record.cwd ?? "");
  if (result.structuredPatch.length) {
    return fileChangeDiff(result.filePath, cwd, { body: hunkBody(result.structuredPatch as ClaudeDiffHunk[]) });
  }
  return result.type === "create" && typeof result.content === "string" ? fileChangeDiff(result.filePath, cwd, { added: result.content }) : null;
}

// 뒤에서 도는 서브 에이전트의 시작과 종료 기록을 짝지어 남은 것을 추린다. 도구 출력 본문에 같은 태그가 섞일 수
// 있어, CLI가 직접 남긴 필드와 태그로 시작하는 기록만 본다.
function applyClaudeBackgroundRecord(state: ClaudeHistoryState, record: Record<string, unknown>): void {
  const at = typeof record.timestamp === "string" ? record.timestamp : new Date().toISOString();
  const result = record.toolUseResult && typeof record.toolUseResult === "object" ? record.toolUseResult as Record<string, unknown> : null;
  if (result) {
    if (result.isAsync === true) startBackgroundTask(state, result.agentId, at);
    // TaskStop으로 멈춘 서브 에이전트는 종료 알림 없이 도구 결과만 남는다.
    endBackgroundTask(state, result.task_id, at);
    endBackgroundCommand(state, result.task_id, at);
    if (typeof result.backgroundTaskId === "string") startBackgroundCommand(state, result.backgroundTaskId, claudeCommandLabel(state.messages, record), at);
  }
  const message = record.message && typeof record.message === "object" ? record.message as Record<string, unknown> : null;
  const text = typeof record.content === "string" ? record.content : typeof message?.content === "string" ? message.content : "";
  if (record.type === "system" && record.subtype === "local_command") {
    // `/code-review`처럼 사용자가 직접 띄운 백그라운드 스킬은 도구 결과 대신 이 태그로만 시작을 남긴다.
    const launch = text.match(/<forked-skill-launch>(\{.*?\})<\/forked-skill-launch>/s);
    if (launch) startBackgroundTask(state, (JSON.parse(launch[1]) as { agentId?: unknown }).agentId, at);
  }
  if ((record.type === "queue-operation" || record.type === "user") && isTaskNotification(text) && text.includes("<status>")) {
    for (const match of text.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
      endBackgroundTask(state, match[1], at);
      endBackgroundCommand(state, match[1], at);
    }
  }
}

// CLI가 API 호출 없이 만든 가짜 assistant 메시지의 모델 값. 세션·토큰 모델로 쓰지 않는다(#134).
const SYNTHETIC_MODEL = "<synthetic>";

// Claude JSONL 레코드 하나를 누적 세션 상태에 반영한다.
function applyClaudeHistoryRecord(state: ClaudeHistoryState, record: Record<string, unknown>, line: string): void {
  const { skip, records } = recoverLostRecords(state.lost, record);
  for (const recovered of records) {
    const message = parseClaudeMessage(recovered, line);
    if (message) state.messages.push(message);
  }
  applyClaudeBackgroundRecord(state, record);
  state.sessionId = String(record.sessionId ?? state.sessionId);
  state.cwd = stripWindowsVerbatimPrefix(String(record.cwd ?? state.cwd));
  const messageObject = record.message && typeof record.message === "object" ? record.message as Record<string, unknown> : null;
  const rawModelId = record.type === "assistant" && messageObject && typeof messageObject.model === "string" ? messageObject.model : null;
  const modelId = rawModelId && rawModelId !== SYNTHETIC_MODEL ? rawModelId : null;
  if (modelId) state.model = formatClaudeModelId(modelId);
  // CLI는 API 응답 하나를 블록마다 여러 줄로 나눠 같은 usage를 붙인다. 줄이 아니라 API 응답 id로 한 번만 센다(#134).
  const usage = record.type === "assistant" ? parseClaudeTokenUsage(messageObject?.usage) : undefined;
  let usageAlreadyCounted = false;
  if (usage && typeof record.timestamp === "string") {
    const responseId = typeof messageObject?.id === "string" && messageObject.id ? messageObject.id : String(record.uuid ?? fallbackId(line));
    usageAlreadyCounted = state.tokenEvents.slice(-50).some((event) => event.key === `claude:${responseId}`);
    upsertTokenEvent(state.tokenEvents, { ...usage, key: `claude:${responseId}`, occurredAt: record.timestamp, model: modelId ? formatClaudeModelId(modelId) : null });
  }
  if (typeof record.aiTitle === "string" && record.aiTitle.trim()) state.aiTitle = record.aiTitle.trim();
  const parsed = parseClaudeMessage(record, line);
  const message = skip ? null : parsed;
  if (message) state.messages.push({ ...message, tokenUsage: undefined });
  // 되살린 결과에는 변경 내용이 없으므로, 건너뛰는 줄이라도 diff는 남긴다.
  const diff = parsed?.kind === "tool_result" ? claudeCommandDiff(record) ?? (skip ? claudeFileDiff(record) : null) : null;
  if (parsed && diff) state.messages.push({ id: `${parsed.id}:diff`, role: "tool", kind: "file_change", content: diff, createdAt: parsed.createdAt });
  // 화면에는 턴 전체 사용량을 최신 답변에 표시한다. 같은 API 응답의 분할 레코드는 다시 더하지 않는다.
  if (usage && record.type === "assistant") attachTurnTokenUsage(state.messages, usageAlreadyCounted ? null : usage);
}

// Claude Code는 실행(했던) 세션마다 ~/.claude/sessions/<pid>.json에 표시 이름을 남긴다 — claude --resume
// 화면·`claude agents --json`이 보여주는 것과 같은 소스다(공식 문서화된 파일은 아니라 버전이 바뀌면
// 형식이 달라질 수 있어 실패하면 조용히 무시한다). 같은 세션이 여러 번 실행되면 프로세스마다 파일이
// 남으므로 sessionId별로 가장 최근 updatedAt만 취하고, 백그라운드 작업(kind:"bg")의 name은 세션
// 이름이 아니라 작업 설명이라 제외한다.
// nameSource:"derived"는 사람이 지은 이름이 아니라 "작업디렉터리명-무작위2자"(예: myagent-50) 형태의
// 자동 기본값이다 — 실제로 /rename을 실행하면 이 필드 자체가 사라지는 것으로 확인됐다(2026-07-11).
// 폴더명 반복 표시가 지저분하다는 피드백으로, 자동 기본값은 여기서 걸러내고 진짜 /rename된 것만 쓴다.
// JSONL 파일 위치(<configDir>/projects/<slug>/<id>.jsonl)에서 소속 Claude 설정 디렉터리를 추론한다.
export function claudeConfigDirForHistoryFile(file: string): string {
  const projectsDir = path.dirname(path.dirname(file));
  if (path.basename(projectsDir).toLowerCase() === "projects") {
    return path.dirname(projectsDir);
  }
  return process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
}

// Claude Code 2.1.353 auto mode의 우측 플랜 사이드바 초안 파일(<configDir>/plans/<sessionId>-drafts/plan-for-review.md)을
// 읽어 전체 마크다운 본문을 돌려준다. 파일이 없거나 읽을 수 없으면 null을 반환해 화면 우측 패널 추출로 폴백한다.
export function readClaudePlanSidebarDraft(historyFile: string | null | undefined, sessionId: string | null | undefined): string | null {
  if (!sessionId || !/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) return null;
  const configDir = historyFile
    ? claudeConfigDirForHistoryFile(historyFile)
    : (process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude"));
  const draftsDir = path.join(configDir, "plans", `${sessionId}-drafts`);
  const preferred = path.join(draftsDir, "plan-for-review.md");
  let targetFile: string | null = null;
  try {
    if (fs.statSync(preferred).isFile()) targetFile = preferred;
  } catch {
    // 기본 파일명이 아니면 해당 세션 drafts 폴더 안의 최신 .md 파일을 찾는다.
  }
  if (!targetFile) {
    try {
      const entries = fs.readdirSync(draftsDir)
        .filter((name) => name.endsWith(".md"))
        .map((name) => {
          const full = path.join(draftsDir, name);
          try {
            const stat = fs.statSync(full);
            return stat.isFile() ? { full, mtimeMs: stat.mtimeMs } : null;
          } catch {
            return null;
          }
        })
        .filter((item): item is { full: string; mtimeMs: number } => item !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      targetFile = entries[0]?.full ?? null;
    } catch {
      return null;
    }
  }
  if (!targetFile) return null;
  try {
    const content = fs.readFileSync(targetFile, "utf8").trim();
    return content ? content.slice(0, 64_000) : null;
  } catch {
    return null;
  }
}

// 이 세션을 켜 둔 CLI들을 CLI가 남기는 세션 목록에서 찾는다.
function claudeCliSessions(configDir: string | undefined, sessionId: string): Array<Record<string, unknown>> {
  const dir = path.join(configDir || process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude"), "sessions");
  const found: Array<Record<string, unknown>> = [];
  try {
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Record<string, unknown>;
        if (data.sessionId === sessionId) found.push(data);
      } catch {
        // 기록 중이거나 손상된 파일은 건너뛴다.
      }
    }
  } catch {
    return [];
  }
  return found;
}

// 이 세션을 켜 둔 CLI가 시작된 시각. 여러 개면 가장 최근 것이다(#137).
function readClaudeCliStartedAt(configDir: string | undefined, sessionId: string): number | null {
  const started = claudeCliSessions(configDir, sessionId).flatMap((item) => typeof item.startedAt === "number" ? [item.startedAt] : []);
  return started.length ? Math.max(...started) : null;
}


export function readClaudeSessionDisplayNames(configDir?: string): Map<string, string> {
  const base = configDir || process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  const dir = path.join(base, "sessions");
  const latest = new Map<string, number>();
  const result = new Map<string, string>();
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return result;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Record<string, unknown>;
      const sessionId = typeof data.sessionId === "string" ? data.sessionId : null;
      const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : null;
      const updatedAt = typeof data.updatedAt === "number" ? data.updatedAt : 0;
      if (!sessionId || !name || data.kind === "bg" || data.nameSource === "derived") continue;
      if (updatedAt >= (latest.get(sessionId) ?? -1)) {
        latest.set(sessionId, updatedAt);
        result.set(sessionId, name);
      }
    } catch {
      // 손상되거나 형식이 다른 파일은 건너뛴다.
    }
  }
  return result;
}

// Claude 세션 JSONL을 프로젝트 메타데이터와 메시지로 해석한다.
function parseClaudeHistory(file: string, endByteOffset?: number): HistorySession | null {
  let lines: string[];
  try {
    lines = fs.readFileSync(file).subarray(0, endByteOffset).toString("utf8").split("\n").filter(Boolean);
  } catch {
    return null;
  }
  const state: ClaudeHistoryState = {
    sessionId: path.basename(file, ".jsonl"),
    cwd: "",
    model: null,
    aiTitle: null,
    messages: [],
    tokenEvents: [],
    backgroundTasks: [],
    backgroundEndedAt: null,
    backgroundCommands: [],
    lost: emptyLostRecordState(),
  };
  for (const line of lines) {
    try {
      applyClaudeHistoryRecord(state, JSON.parse(line) as Record<string, unknown>, line);
    } catch {
      // 기록 중인 마지막 불완전 레코드는 다음 동기화에서 다시 읽는다.
    }
  }
  if (!state.sessionId || !state.cwd) return null;
  const stat = fs.statSync(file);
  const firstUser = state.messages.find((message) => message.role === "user")?.content;
  // `/code-review`처럼 명령으로 띄운 서브에이전트는 첫 지시가 내부용(isMeta)이라 사용자 메시지가 없다(#238).
  const subagentFile = path.normalize(file).split(path.sep).includes("subagents");
  if (!firstUser && !(subagentFile && state.messages.length)) return null;
  // claude --resume 화면·claude agents --json이 실제로 보여주는 이름(자동 생성 기본값이든 /rename으로
  // 직접 바꾼 값이든)을 최우선으로 쓴다 — 사람이 실제 CLI에서 보는 것과 web-agent-manager 화면을 일치시키는 게
  // 목적이라, 대화 내용 기반 요약일 뿐인 aiTitle보다 이 값을 우선한다. 이 이름이 아직 없는 세션(방금
  // 시작해 프로세스 레지스트리 파일이 없거나 유실된 경우)만 aiTitle로, 그마저 없으면 원래 제목을 쓴다.
  const displayTitle = readClaudeSessionDisplayNames(claudeConfigDirForHistoryFile(file)).get(state.sessionId) ?? state.aiTitle;
  return {
    provider: "claude",
    sessionId: state.sessionId,
    cwd: state.cwd,
    title: firstUser?.slice(0, 80) || path.basename(state.cwd),
    historyFile: file,
    createdAt: stat.birthtime.toISOString(),
    updatedAt: stat.mtime.toISOString(),
    messages: state.messages,
    model: state.model,
    displayTitle,
    tokenEvents: state.tokenEvents,
    backgroundTasks: state.backgroundTasks,
    backgroundEndedAt: state.backgroundEndedAt,
    backgroundCommands: state.backgroundCommands,
    backgroundEnds: state.backgroundEnds,
    lost: state.lost,
  };
}

// 새로 추가된 Claude JSONL 줄만 기존 세션 결과에 누적한다.
function appendClaudeHistory(file: string, previous: HistorySession, lines: string[]): HistorySession | undefined {
  const state: ClaudeHistoryState = {
    sessionId: previous.sessionId,
    cwd: previous.cwd,
    model: previous.model ?? null,
    aiTitle: null,
    messages: [...previous.messages],
    tokenEvents: [...(previous.tokenEvents ?? [])],
    backgroundTasks: previous.backgroundTasks ?? [],
    backgroundEndedAt: previous.backgroundEndedAt ?? null,
    backgroundCommands: previous.backgroundCommands ?? [],
    backgroundEnds: previous.backgroundEnds,
    lost: structuredClone((previous.lost as LostRecordState | undefined) ?? emptyLostRecordState()),
  };
  try {
    for (const line of lines) applyClaudeHistoryRecord(state, JSON.parse(line) as Record<string, unknown>, line);
  } catch {
    return undefined;
  }
  const renamedTitle = readClaudeSessionDisplayNames(claudeConfigDirForHistoryFile(file)).get(state.sessionId);
  return {
    ...previous,
    sessionId: state.sessionId,
    cwd: state.cwd,
    updatedAt: fs.statSync(file).mtime.toISOString(),
    messages: state.messages,
    model: state.model,
    displayTitle: renamedTitle ?? state.aiTitle ?? previous.displayTitle ?? null,
    tokenEvents: state.tokenEvents,
    backgroundTasks: state.backgroundTasks,
    backgroundEndedAt: state.backgroundEndedAt,
    backgroundCommands: state.backgroundCommands,
    backgroundEnds: state.backgroundEnds,
    lost: state.lost,
  };
}

// 실제 user 턴이 없거나 사용량 창 활성화 프롬프트뿐인 Claude 내부 기록은 웹 채팅 목록에서 숨긴다.
function isClaudeInternalOnlyHistory(file: string): boolean {
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    return false;
  }
  if (!lines.length) return false;
  let sawClaudeRecord = false;
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      sawClaudeRecord = sawClaudeRecord || typeof record.type === "string";
      const message = parseClaudeMessage(record, line);
      if (message?.role === "user" && message.content !== USAGE_KEEPALIVE_PROMPT) return false;
    } catch {
      return false;
    }
  }
  return sawClaudeRecord;
}

// 뒤에서부터 검사해 패턴에 맞는 마지막 줄의 인덱스를 찾는다("지금 화면에 실제로 떠 있는 최신 상태"만
// 보려면 스크롤백에 여러 번 나올 수 있는 문구 중 가장 최근 것만 봐야 한다).
function lastMatchIndex(lines: string[], pattern: RegExp): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (pattern.test(lines[index])) return index;
  }
  return -1;
}

// Claude 선택 메뉴 뒤에 실제 새 출력이 이어졌는지 판정한다.
function hasLivePromptOnlyAfter(lines: string[], anchorIndex: number): boolean {
  for (const line of lines.slice(anchorIndex + 1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/esc to interrupt/i.test(trimmed)) return false;
    if (isClaudePromptLine(trimmed)) return false;
    if (/^(?:[⏵⏴].*)?auto mode on\b/i.test(trimmed)) continue;
    if (/^[-─]+$/.test(trimmed)) continue;
    return false;
  }
  return true;
}

// 세션 리밋 배너 뒤에 새 대화 없이 Claude의 유휴 프롬프트와 상태줄만 남았는지 판정한다.
function hasOnlyIdleChromeAfter(lines: string[], anchorIndex: number): boolean {
  let sawPrompt = false;
  // 배너가 여러 줄이면(예: "You have a limit reset to use by …") 이어지는 줄은 다섯 칸 들여쓰기로 붙는다.
  let start = anchorIndex + 1;
  while (/^ {5}\S/.test(lines[start] ?? "")) start += 1;
  for (const line of lines.slice(start)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isClaudePromptLine(line)) {
      sawPrompt = true;
      continue;
    }
    if (/^Worked for\b/i.test(trimmed)) continue;
    if (/^~?\d+[kmg]?\s+(?:un)?cached\b/i.test(trimmed)) continue;
    if (/^(?:[⏵⏴⏸].*)?(?:(?:auto|manual|plan) mode on|accept edits on)\b/i.test(trimmed)) continue;
    if (/^[-─]+$/.test(trimmed)) continue;
    return false;
  }
  return sawPrompt;
}

// Claude 브라우저 도구 권한 선택 메뉴가 지금 화면 하단에 떠 있는지 판정한다.
function browserPermissionPromptIndex(lines: string[]): number {
  const option1Index = lines.findIndex((line) => /^\s*[›❯>]?\s*1[.)]\s+Install extension\b/i.test(line));
  const option2Index = lines.findIndex((line, index) => index > option1Index && /^\s*2[.)]\s+Not now\b/i.test(line));
  const option3Index = lines.findIndex((line, index) => index > option2Index && /^\s*3[.)]\s+Don'?t ask again\b/i.test(line));
  if (option1Index < 0 || option2Index < 0 || option3Index < 0) return -1;
  const footerIndex = Math.max(lastMatchIndex(lines, /Enter selection \[1-3\]/i), lastMatchIndex(lines, /Enter to confirm\s*·\s*Esc to cancel/i));
  if (footerIndex < option3Index && !/^\s*[›❯>]\s*1[.)]\s+Install extension\b/i.test(lines[option1Index])) return -1;
  const anchorIndex = footerIndex > option3Index ? footerIndex : option3Index;
  return hasLivePromptOnlyAfter(lines, anchorIndex) ? anchorIndex : -1;
}

// 터미널 열 폭을 근사 계산한다(한글·CJK·전각 기호는 2열, 일반 ASCII는 1열).
// 우측 플랜 사이드바 분할선("│")이 왼쪽 한글 본문과 섞여도 같은 터미널 열에 있는지 확인하는 데 쓴다.
function terminalColumnWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const wide = (
      (code >= 0x1100 && code <= 0x115f)
      || (code >= 0x2e80 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe10 && code <= 0xfe6f)
      || (code >= 0xff01 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6)
      || code >= 0x1f300
    );
    width += wide ? 2 : 1;
  }
  return width;
}

// 줄에서 목표 터미널 열(±4열 이내)에 가장 가까운 사이드바 세로 분할선("│")의 인덱스를 찾는다.
function findSidebarDividerIndex(line: string, targetCol: number): number {
  let bestIdx = -1;
  let bestDiff = 5;
  let pos = line.indexOf("│");
  while (pos >= 0) {
    const diff = Math.abs(terminalColumnWidth(line.slice(0, pos)) - targetCol);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = pos;
    }
    pos = line.indexOf("│", pos + 1);
  }
  return bestIdx;
}

// Claude Code 2.1.353 auto mode의 우측 플랜 사이드바를 창 구조로 감지한다.
// - 기본 대기(focused=false): "│   [ Start ]  enter to start · → to comment · esc to close"
// - 코멘트 포커스(focused=true): "│   [ Start ]  type to comment/reply · ↑/↓ to move · esc to go back"
// 답변 본문 인용 오탐을 막기 위해 하단 상태줄에 "esc to interrupt"가 없고, 유휴 프롬프트(❯) 위 영역에
// 우측 분할선("│")과 푸터가 있으며, 그 위 최소 2줄 이상 같은 터미널 열(±4열)에 "│"가 연속돼야 한다.
function planSidebarReview(lines: string[]): { plan: string; summary: string; focused: boolean } | null {
  const bottomStatus = lines.slice(-5).join("\n");
  if (/esc to interrupt/i.test(bottomStatus)) return null;

  let footerIndex = -1;
  let footerBarCol = -1;
  let focused = false;
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 14); index -= 1) {
    const line = lines[index];
    const barIdx = line.lastIndexOf("│");
    if (barIdx < 0) continue;
    const right = line.slice(barIdx + 1);
    const isUnfocused = /^\s*\[\s*Start\s*\]\s+enter to start\b.*esc to close\b/i.test(right);
    const isFocused = !isUnfocused && /^\s*\[\s*Start\s*\]\s+type to (?:comment|reply)\b.*esc to go back\b/i.test(right);
    if (!isUnfocused && !isFocused) continue;
    const col = terminalColumnWidth(line.slice(0, barIdx));
    if (col < 20) continue;
    const after = lines.slice(index + 1);
    if (!after.some((candidate) => isClaudePromptLine(candidate))) continue;
    footerIndex = index;
    footerBarCol = col;
    focused = isFocused;
    break;
  }
  if (footerIndex < 2 || footerBarCol < 20) return null;

  const rightRows: string[] = [];
  for (let index = footerIndex - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const barIdx = findSidebarDividerIndex(line, footerBarCol);
    if (barIdx < 0) break;
    rightRows.unshift(line.slice(barIdx + 1).replace(/\s+$/, ""));
  }
  if (rightRows.length < 2) return null;

  while (rightRows.length && /^\s*[✕×x]?\s*$/.test(rightRows[0])) rightRows.shift();
  while (rightRows.length && !rightRows[rightRows.length - 1].trim()) rightRows.pop();
  if (!rightRows.length) return null;

  const nonEmptyIndents = rightRows.filter((row) => row.trim()).map((row) => (row.match(/^(\s*)/)?.[1].length ?? 0));
  const minIndent = nonEmptyIndents.length ? Math.min(...nonEmptyIndents) : 0;
  const plan = rightRows.map((row) => row.slice(minIndent)).join("\n").trim();
  if (!plan) return null;
  const firstHeading = plan.split("\n").find((row) => row.trim())?.trim() ?? "계획 검토";
  return { plan, summary: firstHeading, focused };
}

// 최신 Claude 리미트 메뉴의 제목·두 선택지·공통 푸터가 한 화면 하단에 함께 있는지 판정한다.
function rateLimitPromptIndex(lines: string[]): number {
  const titleIndex = lastMatchIndex(lines, /^\s*What do you want to do\?\s*$/i);
  if (titleIndex < 0) return -1;
  const footerIndex = Math.max(
    lastMatchIndex(lines, /Enter selection \[1-2\]/i),
    lastMatchIndex(lines, /Enter to confirm\s*·\s*Esc to cancel/i),
  );
  if (footerIndex <= titleIndex || footerIndex - titleIndex > 8) return -1;
  const menuLines = lines.slice(titleIndex + 1, footerIndex);
  const waitIndex = menuLines.findIndex((line) => /^\s*[›❯>]?\s*\d+[.)]\s+Stop and wait for limit to reset\b/i.test(line));
  const upgradeIndex = menuLines.findIndex((line) => /^\s*[›❯>]?\s*\d+[.)]\s+Upgrade your plan\b/i.test(line));
  if (waitIndex < 0 || upgradeIndex < 0) return -1;
  return hasLivePromptOnlyAfter(lines, footerIndex) ? footerIndex : -1;
}

// Claude가 dim 스타일로 채운 다음 질문 제안인지 판정한다.
function isClaudeSuggestedPromptLine(line: string): boolean {
  const normalized = line.replace(/\u00a0/g, " ");
  const sgrPattern = /\u001B\[([0-9;:]*)m/g;
  for (const match of normalized.matchAll(sgrPattern)) {
    if (!match[1].split(/[;:]/).includes("2")) continue;
    const beforeSuggestion = stripAnsi(normalized.slice(0, match.index)).trim();
    const suggestion = stripAnsi(normalized.slice((match.index ?? 0) + match[0].length)).trim();
    if (/^[›❯>]\s*$/.test(beforeSuggestion) && suggestion) return true;
  }
  return false;
}

// Claude 일반 TUI와 screen-reader 모드의 입력 대기 프롬프트를 함께 판정한다.
function isClaudePromptLine(line: string): boolean {
  const normalized = stripAnsi(line).replace(/\u00a0/g, " ").trim();
  return /^\$\s*$/.test(normalized)
    || /^[›❯>]\s*$/.test(normalized)
    || /^[›❯>]\s+Try\s+"/i.test(normalized)
    || isClaudeSuggestedPromptLine(line);
}

// 권한 화면을 첫 제목부터 끝까지 읽는다. 제목이 없거나 둘 이상이면 앞부분을 놓쳤을 수 있고(cut),
// 제목 위에 다른 글이 있으면 진짜 제목이 화면 위로 밀리고 명령에 적힌 가짜 제목만 남은 경우와 구별할 수 없다(above).
function claudePermissionBlock(lines: string[]): { text: string; cut: boolean; above: boolean } {
  const titles = lines.flatMap((line, index) => /Permission Required:/i.test(line) ? [index] : []);
  const start = titles[0] ?? 0;
  return {
    text: titles.length ? lines.slice(start).join("\n").trim() : "",
    cut: titles.length !== 1 || !/^\s*Permission Required:/i.test(lines[start]),
    above: lines.slice(0, start).some((line) => line.trim() !== ""),
  };
}

// Claude 작업 폴더 신뢰 2지선다("Yes, I trust this folder")가 지금 화면 맨 아래에 떠 있으면 그 선택지 줄 번호를 돌려준다.
// 공통 푸터가 마지막 줄 근처에 있고 그 바로 위에 선택지가 있어야 해서, 대화·도구 출력에 같은 문구가 섞여도 오탐하지 않는다.
// 훅 등이 든 저장소의 폴더면 선택지 끝에 "and its repository"가 붙고, 경고가 늘어 제목이 선택지에서 멀어진다(2.1.352 실측).
function claudeWorkspaceTrustPromptIndex(lines: string[]): number {
  const footerIndex = lastMatchIndex(lines, /^\s*Enter to confirm\s*·\s*Esc to cancel\s*$/i);
  if (footerIndex < 0 || footerIndex < lines.length - 3) return -1;
  const yesIndex = lastMatchIndex(lines, /^\s*[›❯>]?\s*Yes, I trust this folder(?: and its repository)?\s*$/i);
  if (yesIndex < 0 || yesIndex > footerIndex || footerIndex - yesIndex > 4) return -1;
  const head = lines.slice(0, yesIndex).join("\n");
  return /Quick safety check|trust this folder|Accessing workspace/i.test(head) ? yesIndex : -1;
}

// 서브 에이전트가 도는 동안 상태줄 아래에 붙는 목록("● main" 아래로 "◯ 이름  하는 일", 다 못 보이면 "↓ 4 more")을 뗀다(#353, #361).
// 목록이 길면 입력창과 상태줄이 화면 끝의 몇 줄에서 밀려나, 아래에서 찾는 판정이 모두 놓친다. 화면 글에는 빈 줄이 없으므로 바로 위에 입력창의 가로줄이 있는지로 알아본다.
function withoutAgentList(output: string): string {
  const lines = output.replace(/\s+$/, "").split("\n"); const plain = (index: number): string => stripAnsi(lines[index]).trimEnd();
  let start = lines.length - 1;
  while (start > 0 && /^\s{1,3}(?:[❯›]?\s*[●◯◉○]\s+\S|[↑↓] \d+ more$)/.test(plain(start)) && !/^\s*[❯›]?\s*[●◯◉○]\s+main$/.test(plain(start))) start -= 1;
  return start > 0 && start < lines.length - 1 && /[●◯◉○]\s+main$/.test(plain(start)) && lines.slice(Math.max(0, start - 5), start).some((_, index, near) => /^\s*─{8}/.test(plain(start - near.length + index))) ? lines.slice(0, start).join("\n") : output;
}

// 화면을 판정할 줄로 나눈다. 색과 서브 에이전트 목록, 끝의 빈 줄은 뺀다.
function screenLines(output: string): string[] {
  return stripAnsi(withoutAgentList(output)).replace(/\s+$/, "").split("\n");
}

// ANSI 스타일을 보존한 채 tmux 화면 끝의 에이전트 목록과 빈 행을 제거한다.
function claudeScreenLines(output: string): string[] {
  const lines = withoutAgentList(output).replace(/\r/g, "").split("\n");
  while (lines.length && !stripAnsi(lines.at(-1) ?? "").trim()) lines.pop();
  return lines;
}

// Claude 화면의 shell 스타일 입력 프롬프트가 현재 줄에 있고 생성 중 표시가 없는지 판정한다.
// tmux pane은 항상 고정 행 수로 캡처되어 실제 내용이 짧으면 끝에 빈 줄이 남는데, promptIndex를
// 못 찾을 때(생성 중엔 입력창 자체가 안 보이는 경우가 있음) 그 빈 줄들이 "마지막 N줄"로 잡혀
// 위쪽의 실제 상태 표시를 놓쳤다(작업중인데도 안 바뀌는 문제로 실제 재현됨) — split 전에
// 끝의 공백부터 제거해야 한다(detectApproval 등 다른 판정 함수와 동일한 처리).
// 최신 TUI는 작업 중에도 입력창(❯)이 계속 떠 있고, "esc to interrupt" 상태줄이 그 위가 아니라
// "아래"(입력창 테두리 다음 줄)에 오는 레이아웃도 실제로 확인됐다. 프롬프트 줄까지만 보고 자르면
// (promptIndex + 1) 그 아래 상태줄을 놓쳐 작업중인데도 준비 상태로 오판한다 — Codex 판정처럼
// 프롬프트 위쪽 몇 줄부터 화면 끝까지 전부 봐야 한다.
function isClaudeReady(output: string): boolean {
  const lines = claudeScreenLines(output);
  let promptIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (isClaudePromptLine(lines[index])) { promptIndex = index; break; }
  }
  if (promptIndex < 0) return false;
  const activeArea = stripAnsi(lines.slice(Math.max(0, promptIndex - 3)).join("\n"));
  return !/esc to interrupt/i.test(activeArea);
}

// 선택 창 맨 아래의 조작 안내("↑/↓ to navigate · … · esc to cancel"). 실제 입력창 아래에는 나오지 않는다.
const CLAUDE_MENU_FOOTER_PATTERN = /^\s*(?:enter|space|tab|[↑↓←→]).*\bto \w+.*·\s*esc to (?:cancel|close|exit|go back)\b/i;

// CLI가 띄운 선택 창이 화면 맨 아래에 있는지 본다. 번호 없는 선택 줄("❯ How you use …")은 입력창 초안과 모양이 같아 이 안내로 구분한다(#205).
function isClaudeMenuOpen(output: string): boolean {
  return claudeScreenLines(output).slice(-3).some((line) => CLAUDE_MENU_FOOTER_PATTERN.test(stripAnsi(line)));
}

// Claude 화면 하단 입력창에 남아 있는 미전송 텍스트를 돌려준다(입력창이 비어 있으면 빈 문자열).
// 입력창이 아예 없는 화면(승인·선택 메뉴 등)이면 null을 돌려 그런 화면에 채팅 입력을 흘려보내지 않게 한다.
// 선택 메뉴의 커서 줄("❯ 1. Yes")은 입력창이 아니므로 제외하고, dim 스타일 자동 제안과 "Try ..." 안내는
// 실제로 입력된 글자가 아니라 지울 대상이 없으므로 빈 문자열로 본다.
function readClaudePromptDraft(output: string): string | null {
  const shellDraft = readShellModeDraft(withoutAgentList(output));
  if (shellDraft !== null) return shellDraft;
  if (isClaudeMenuOpen(output)) return null;
  const lines = claudeScreenLines(output);
  for (let index = lines.length - 1; index >= 0 && index >= lines.length - 6; index -= 1) {
    const line = lines[index];
    const match = stripAnsi(line).replace(/ /g, " ").trim().match(/^(?:[›❯>]|\$)\s*(.*)$/);
    if (!match) continue;
    const draft = match[1].trim();
    if (/^\d+[.)]\s/.test(draft)) return null;
    if (!draft || isClaudeSuggestedPromptLine(line) || /^Try\s+"/i.test(draft)) return "";
    return draft;
  }
  return null;
}

// 대기열 기록은 전송 직후 파일 끝에 붙으므로 끝부분만 읽는다.
const QUEUE_RECORD_TAIL_BYTES = 256 * 1024;
// 전송 시각과 CLI 기록 시각의 미세한 차이를 허용한다.
const QUEUE_RECORD_CLOCK_SKEW_MS = 2_000;

// Claude는 작업 중 입력을 JSONL에 `queue-operation enqueue` 레코드로 즉시 남긴다(실측 #1095: 전송 0.3초 뒤,
// 이후 `remove reason=absorbed_mid_turn`으로 진행 중인 턴에 흡수). 이 입력은 UserPromptSubmit 훅이 오지 않아
// 제출 확인의 증거로 쓴다(#103). 보낸 시각 이후의 레코드 중 공백을 정규화한 내용이 같은 것만 인정한다.
export function claudeQueuedPromptRecorded(historyFile: string, expectedPrompt: string, sinceMs: number): boolean {
  let text: string;
  try {
    const descriptor = fs.openSync(historyFile, "r");
    try {
      const size = fs.fstatSync(descriptor).size;
      const length = Math.min(size, QUEUE_RECORD_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(descriptor, buffer, 0, length, size - length);
      text = buffer.toString("utf8");
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    return false;
  }
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  const expected = normalize(expectedPrompt);
  for (const line of text.split("\n").reverse()) {
    if (!line.includes("\"queue-operation\"")) continue;
    try {
      const record = JSON.parse(line) as { type?: string; operation?: string; timestamp?: string; content?: unknown };
      if (record.type !== "queue-operation" || record.operation !== "enqueue" || typeof record.content !== "string") continue;
      const recordedAt = Date.parse(record.timestamp ?? "");
      if (!Number.isFinite(recordedAt) || recordedAt < sinceMs - QUEUE_RECORD_CLOCK_SKEW_MS) continue;
      if (normalize(unwrapPastedContent(record.content)) === expected) return true;
    } catch {
      // 끝부분을 자르며 생긴 첫 줄 조각 등은 건너뛴다.
    }
  }
  return false;
}

// 응답 생성 중에만 뜨는 진행 스피너 줄(예: "* Cogitating…", "✽ Synthesizing… (2m 29s · ↓ 9.7k tokens)").
// 끝난 턴의 요약 줄은 "✻ Crunched for 8m 1s · done 10:35 AM"처럼 "…"가 없어 이 패턴에 걸리지 않는다.
const CLAUDE_SPINNER_PATTERN = /^\s*[*✻✽✢✳✶✷✸✹·]\s+[A-Za-z][A-Za-z'-]*…/m;

// Claude 화면의 응답 생성 중 상태 표시를 감지한다.
// isClaudeReady와 같은 이유로 끝의 빈 줄을 먼저 제거하고, 프롬프트 줄 아래쪽 상태줄도 놓치지 않게
// 화면 끝까지 본다(위 isClaudeReady 주석 참고).
function isClaudeBusy(output: string): boolean {
  const lines = claudeScreenLines(output);
  let promptIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (isClaudePromptLine(lines[index])) { promptIndex = index; break; }
  }
  const activeArea = stripAnsi(lines.slice(Math.max(0, promptIndex >= 0 ? promptIndex - 3 : lines.length - 6)).join("\n"));
  // 상태줄("esc to interrupt")은 화면 맨 아래에 있어, 서버 화면 버퍼 행 수와 실제 tmux pane 행 수가
  // 어긋나면 tmux 상태바에 밀려 잘려나간다(실측: 버퍼 36행 · pane 31행에서 상태줄 소실, busy 오판정).
  // 스피너 줄은 프롬프트 바로 위라 그 상황에서도 남으므로 두 신호를 함께 본다.
  return /esc to interrupt/i.test(activeArea) || CLAUDE_SPINNER_PATTERN.test(activeArea);
}

export type ClaudeUsageFallbackCode = Exclude<UsageRecord["error_code"], "auth_required" | "timeout" | "parse_failed" | "cli_exited" | "rate_limited" | null>;

// Claude 2.1.251의 /usage는 endpoint 응답이 없을 때도 최근 모델 응답 헤더나 디스크 캐시의
// 퍼센트를 정상 막대와 똑같이 그린다. 숫자를 먼저 파싱하면 오래된 1%를 fresh로 오인하므로,
// 설치본이 표시하는 fallback·로딩 문구를 먼저 분류한다. 여기서 throttled는 사용자의 5시간
// quota 소진이 아니라 usage 상세 endpoint 요청 제한이라는 의미다.
export function claudeUsageFallbackCode(text: string): ClaudeUsageFallbackCode | null {
  if (/per-model breakdown unavailable/i.test(text)) return "usage_seeded_headers_throttled";
  if (/showing last-known usage[\s\S]{0,160}\(rate limited/i.test(text)) return "usage_seeded_persisted_throttled";
  if (/showing last-known usage[\s\S]{0,160}\(could not refresh\)/i.test(text)) return "usage_seeded_persisted_refresh_failed";
  if (/showing last-known usage/i.test(text)) return "usage_seeded_persisted_refresh_failed";
  if (/could not refresh usage data/i.test(text)) return "usage_seeded_headers_refresh_failed";
  if (/usage endpoint is rate limited/i.test(text)) return "usage_endpoint_throttled";
  if (/loading usage data|refreshing(?:…|\.\.\.)/i.test(text)) return "usage_refreshing";
  return null;
}

// 지정 레이블 다음 줄에서 Claude 사용률과 초기화 시각을 추출한다. Resets가 없으면 resetAt만 비운다.
function parseClaudeWindow(text: string, id: string, label: string): UsageWindow | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`${escaped}\\s*\\n[^\\n]*?(\\d+(?:\\.\\d+)?)%[^\\n]*used(?:\\s*\\n\\s*Resets\\s+([^\\n]+))?`, "i"));
  if (!match) return null;
  const usedPercent = Number(match[1]);
  return { id, label, usedPercent, remainingPercent: 100 - usedPercent, resetAt: match[2] ? plainResetText(match[2]) : null };
}

// 제목 뒤에 붙는 안내("Current session · 2x")와 줄 앞뒤 빈칸을 떼어, 행사나 안내가 붙어도 한도를 읽게 한다(#321).
function plainClaudeUsage(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/gm, "").replace(/^(Current (?:session|week \([^\n)]+\)))\s+·[^\n]*$/gim, "$1");
}

// Claude 대표 창은 session이다. 제목만 있고 Resets가 없는 0% 블록은 주간 숫자로 세션을 덮으면 안 된다.
export function isClaudeUsageSnapshotComplete(text: string, windows: UsageWindow[]): boolean {
  const session = windows.find((window) => window.id === "session");
  if (/^current session$/im.test(text)) return !!session?.resetAt;
  return false;
}

// Claude 화면의 고정 구간과 현재 모델별 주간 구간을 모두 추출한다.
function parseClaudeWindows(text: string): UsageWindow[] {
  const windows = [
    parseClaudeWindow(text, "session", "Current session"),
    parseClaudeWindow(text, "weekly_all", "Current week (all models)"),
  ].filter(Boolean) as UsageWindow[];
  const labels = [...text.matchAll(/^Current week \((?!all models\))([^\n]+)\)$/gim)].map((match) => `Current week (${match[1]})`);
  for (const label of new Set(labels)) {
    const window = parseClaudeWindow(text, `weekly_${label.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, label);
    if (window) windows.push(window);
  }
  return windows;
}

// Claude 실행·기록·승인 동작을 공급자 공통 인터페이스로 제공한다.
// 온보딩(테마 선택 등) 완료 여부가 인증과 별개인 hasCompletedOnboarding 플래그로 관리돼, OAuth
// 로그인만 끝내도(claude auth login/status는 정상 인증됨을 보여줌) 대화형으로 실행할 때마다 "Let's
// get started" 마법사가 다시 뜬다(실사용 보고로 재현·확인, Claude Code 커뮤니티에도 알려진 동작 —
// https://github.com/anthropics/claude-code/issues/4714). 실행 전에 이 플래그를 직접 채워 마법사를
// 건너뛴다. CLAUDE_CONFIG_DIR을 쓰는 추가 계정은 그 폴더의 .claude.json을 따로 읽으므로 prepareAccountConfig가 처리한다(#125).
export function ensureClaudeOnboardingComplete(homeDir: string): void {
  const filePath = path.join(homeDir, ".claude.json");
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    // 파일이 없거나 손상됐으면 새로 만든다.
  }
  if (existing.hasCompletedOnboarding === true) return;
  fs.writeFileSync(filePath, `${JSON.stringify({ ...existing, hasCompletedOnboarding: true }, null, 2)}\n`, { mode: 0o600 });
}

// 온보딩을 건너뛴 뒤에도 처음 여는 작업공간마다 "이 폴더를 신뢰합니까?" 확인이 한 번씩 더 뜬다
// (projects[경로].hasTrustDialogAccepted로 저장됨, 실측 확인). 사용자가 고르는 임의의 프로젝트
// 디렉터리(실제 채팅)는 이 보안 확인을 그대로 유지해야 하지만, 사용량 조회 전용 PTY는 앱 자신의
// 고정 설치 경로만 열기 때문에 미리 신뢰 처리해도 안전하다 — createMonitorLaunch에서만 쓴다.
export function ensureClaudeWorkspaceTrusted(homeDir: string, workspacePath: string): void {
  const filePath = path.join(homeDir, ".claude.json");
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    // 파일이 없거나 손상됐으면 새로 만든다.
  }
  const projects = { ...(existing.projects as Record<string, Record<string, unknown>> | undefined) };
  if (projects[workspacePath]?.hasTrustDialogAccepted === true) return;
  projects[workspacePath] = { ...projects[workspacePath], hasTrustDialogAccepted: true };
  fs.writeFileSync(filePath, `${JSON.stringify({ ...existing, projects }, null, 2)}\n`, { mode: 0o600 });
}

export class ClaudeAdapter implements ProviderAdapter {
  readonly id = "claude" as const;
  readonly displayLabel = "Claude";
  readonly collectUsage = collectClaudeUsage;
  readonly collectModelOptions = collectClaudeModelOptions;
  readonly usageWindowId = "session";
  readonly usageResetWindowIds = ["session", "weekly_all"];
  readonly usageWindowLabels = { session: phrase("5시간"), weekly_all: phrase("주간") };
  // Claude는 세션 초기화 뒤 첫 채팅 전까지 Current session 블록을 숨길 수 있다. 이전 양수
  // 예약 경계 뒤의 누락 자체를 새 세션 0%와 같은 초기화 증거로 처리한다.
  readonly transientUsageResetWindowIds = ["session"];
  readonly cliVersionCommand = { command: "claude", args: ["--version"] };
  readonly cliUpdateCommand = { command: "claude", args: ["update"] };
  readonly historyRoot = path.join(os.homedir(), ".claude", "projects");

  // CLAUDE_CONFIG_DIR를 지정하면 Claude가 그 폴더 아래에 projects/를 새로 만들어 기록을 남긴다.
  historyRootFor(configDir: string | null): string {
    return configDir ? path.join(configDir, "projects") : this.historyRoot;
  }
  readonly usageCommands = ["/usage"];
  // /usage 화면이 열린 채로 다음 주기에 다시 /usage를 보내면 입력이 그대로 무시돼(실측: 화면·퍼센트가
  // 전혀 안 바뀜) 최초 조회 이후 영원히 같은 스냅샷만 재파싱하게 된다. 다음 조회 전에 Esc로 닫아야
  // /usage가 새로 열리며 다시 최신값을 가져온다(grok의 usageScreenCloseInput과 같은 이유).
  readonly usageScreenCloseInput = "\u001b";
  // 긴 bracketed-paste를 TUI가 반영할 시간을 준 뒤 실제 제출 상태까지 확인한다.
  readonly promptQuirks = {
    pasteSubmitDelayMs: 160,
    verifyPromptSubmission: true,
    usageCommandDelayMs: 8_000,
    modelMenuInitialTimeoutMs: 6_000,
  };

  // 숨김 판정 결과 캐시. isHiddenHistoryFile은 파일 전체를 읽어야 해서(내용 기반 판정) 채팅 목록
  // 조회(GET /chats)마다 모든 채팅의 JSONL을 다시 읽으면 큰 세션(수십 MB) 하나에 100ms 이상씩
  // 이벤트 루프가 막혔다(실측 27MB 113ms). 실제 사용자 대화가 한 번이라도 확인된 파일은 이후에
  // 지워질 수 없으므로 영구히 false로 확정하고, 숨김 파일만 mtime이 바뀌었을 때 다시 검사한다.
  private readonly hiddenHistoryVerdicts = new Map<string, { stamp: string; hidden: boolean }>();

  readonly supportsNewSessionId = true;
  readonly supportsSessionRename = true;
  readonly supportsFork = true;
  readonly rewindTuiTrigger = "slash_rewind" as const;

  constructor(private readonly settingsFile: string, private readonly hookEnvironment: Record<string, string>) {}

  // 새 Claude TUI 또는 저장된 세션 resume 명령을 구성한다.
  createLaunch(_cwd: string, resumeSessionId?: string, newSessionId?: string, profile?: ProviderLaunchProfile): ProviderLaunch {
    ensureClaudeOnboardingComplete(os.homedir());
    const args = ["--settings", this.settingsFile];
    if (profile) {
      if (profile.sandbox === "danger-full-access") throw new TextError("Claude TUI에는 danger-full-access project profile을 적용하지 않습니다.");
      if (profile.sandbox === "read-only") args.push("--restricted");
      args.push("--permission-mode", profile.sandbox === "read-only" ? "plan" : profile.approvalMode === "never" ? "dontAsk" : "manual");
      if (profile.model) args.push("--model", profile.model);
      if (profile.reasoningEffort) args.push("--effort", profile.reasoningEffort);
      for (const directory of profile.additionalWritePaths) args.push("--add-dir", directory);
      if (profile.allowedTools.length) args.push("--allowedTools", profile.allowedTools.join(","));
      if (profile.disallowedTools.length) args.push("--disallowedTools", profile.disallowedTools.join(","));
    }
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    else if (newSessionId) args.push("--session-id", newSessionId);
    // 제안을 계속 쓰지 않으면 Claude가 스스로 제안을 끈다. WAM에서도 쓰므로 켜 두되, 사용자가 정한 값이 있으면 따른다(#228).
    const suggestion = process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION?.trim() || "1";
    return { command: "claude", args, env: { ...this.hookEnvironment, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: suggestion } };
  }

  // 기존 Claude 세션을 네이티브 `--fork-session`으로 분기해 새 UUID 세션으로 연다.
  createForkLaunch(cwd: string, sourceSessionId: string, newSessionId?: string, profile?: ProviderLaunchProfile): ProviderLaunch {
    const base = this.createLaunch(cwd, sourceSessionId, undefined, profile);
    const args = [...base.args, "--fork-session"];
    if (newSessionId) args.push("--session-id", newSessionId);
    return { ...base, args };
  }

  // 상태 조회는 인증·내장 명령만 유지하고 훅·MCP·플러그인과 장식 렌더링을 생략한다.
  createMonitorLaunch(cwd: string): ProviderLaunch {
    ensureClaudeOnboardingComplete(os.homedir());
    ensureClaudeWorkspaceTrusted(os.homedir(), cwd);
    // /usage를 열고 닫기만 해도 대화 기록이 남아, Claude 앱 목록에 제목 없는 세션이 쌓였다(#183).
    return { command: "claude", args: ["--safe-mode", "--ax-screen-reader"], env: { CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1" } };
  }

  // 추가 계정은 자기 폴더의 .claude.json을 읽으므로, 기본 계정에 하던 첫 실행 처리를 그 폴더에도 한다(#125).
  prepareAccountConfig(configDir: string, trustedWorkspace?: string): void {
    ensureClaudeOnboardingComplete(configDir);
    if (trustedWorkspace) ensureClaudeWorkspaceTrusted(configDir, trustedWorkspace);
  }

  // Claude 세션 기록 파일을 공통 세션 형태로 변환한다.
  cliStartedAt(file: string, sessionId: string): number | null {
    return readClaudeCliStartedAt(claudeConfigDirForHistoryFile(file), sessionId);
  }

  // 살아 있는 CLI가 남긴 상태로 판단한다. 비정상 종료한 CLI의 파일은 남아 있어도 보지 않는다(#151).
  isWorkingElsewhere(file: string, sessionId: string): boolean | null {
    const states = claudeCliSessions(claudeConfigDirForHistoryFile(file), sessionId).filter((item) => typeof item.status === "string" && isProcessAlive(item.pid));
    return states.length ? states.some((item) => item.status === "busy") : null;
  }

  // 켜 둔 CLI마다 파일을 하나씩 남기므로, 살아 있는 것이 둘 이상이면 WAM 말고 다른 곳에도 열린 것이다(#296).
  openElsewhere({ historyFile, sessionId }: { screen: string; historyFile: string | null; sessionId: string | null }): OpenElsewhere | null {
    if (!historyFile || !sessionId) return null;
    const open = claudeCliSessions(claudeConfigDirForHistoryFile(historyFile), sessionId).filter((item) => item.kind !== "bg" && isSameProcessAlive(item.pid, item.procStart));
    if (open.length < 2) return null;
    const entry = open.map((item) => String(item.entrypoint ?? ""));
    return { where: entry.some((name) => /desktop/.test(name)) ? "app" : entry.some((name) => /vscode|jetbrains|ide/.test(name)) ? "editor" : "terminal", blocked: false };
  }

  parseHistoryFile(file: string, endByteOffset?: number): HistorySession | null {
    return parseClaudeHistory(file, endByteOffset);
  }

  // 변경된 Claude JSONL 레코드만 캐시된 세션에 합친다.
  appendHistoryLines(file: string, previous: HistorySession, lines: string[]): HistorySession | undefined {
    return appendClaudeHistory(file, previous, lines);
  }

  // Claude JSONL의 stop_reason=end_turn assistant와, 오류로 끝난 마지막 글만 턴의 끝으로 보아 중간 조각 알림을 막는다.
  evaluateHistorySync(context: HistorySyncContext): HistorySyncDecision {
    // 다른 세션의 메시지를 받아도 일을 시작한다.
    const markBusy = context.newMessages.some((message) => (message.role === "user" && message.kind !== "tool_result") || message.kind === "peer_message")
      || context.newMessages.some((message) => message.role === "assistant" && (message.kind === "tool_call" || message.kind === "progress_update"));
    const notifyCompletion = context.newMessages.some((message, index) => message.role === "assistant" && (message.kind === "turn_end" || (message.kind === "turn_error" && index === context.newMessages.length - 1)));
    const lastTurnEnded = context.last?.role === "assistant" && ["turn_end", "turn_error"].includes(context.last.kind);
    return { markBusy, clearBusy: notifyCompletion || lastTurnEnded || context.isTurnEnd, notifyCompletion };
  }

  // 지난번에 확인한, 목록에 보이는 기록을 다시 읽지 않게 기억한다(#198).
  rememberVisibleHistoryFile(file: string): void {
    this.hiddenHistoryVerdicts.set(file, { stamp: "", hidden: false });
  }

  // 실제 사용자 대화가 없는 Claude 내부 기록인지 판정한다.
  isHiddenHistoryFile(file: string): boolean {
    const cached = this.hiddenHistoryVerdicts.get(file);
    if (cached && !cached.hidden) return false;
    let stamp: string;
    try {
      const stat = fs.statSync(file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return false;
    }
    if (cached && cached.stamp === stamp) return cached.hidden;
    const hidden = isClaudeInternalOnlyHistory(file);
    this.hiddenHistoryVerdicts.set(file, { stamp, hidden });
    return hidden;
  }

  // 첫 실행 화면에는 채팅 입력을 넣지 않고 승인 카드로도 만들지 않는다(#258).
  readStartupBlocker(output: string): StartupBlocker | null {
    return readStartupBlocker("claude", withoutAgentList(output));
  }

  // Claude TUI가 입력 가능한 상태인지 판정한다.
  isReady(output: string): boolean {
    if (this.readStartupBlocker(output)) return false;
    return isClaudeReady(output);
  }

  // Claude TUI가 응답 생성 중인지 판정한다.
  isBusy(output: string): boolean {
    return isClaudeBusy(output);
  }

  // Claude 입력창에 남은 미전송 텍스트를 읽는다(입력창이 없는 화면이면 null).
  isMenuOpen(output: string): boolean {
    return isClaudeMenuOpen(output);
  }

  readPromptDraft(output: string): string | null {
    if (this.readStartupBlocker(output)) return null;
    return readClaudePromptDraft(output);
  }

  // 작업 중 입력이 JSONL 대기열 기록으로 남았는지 본다(#103).
  hasQueuedPrompt(historyFile: string, expectedPrompt: string, sinceMs: number): boolean {
    return claudeQueuedPromptRecorded(historyFile, expectedPrompt, sinceMs);
  }

  // Claude가 기록에 남긴 대기열 변화를 재생해 아직 기다리는 글을 돌려준다(#133).
  readCliQueue({ historyFile }: { screen: string; historyFile: string | null }): string[] {
    return historyFile ? readClaudeCliQueue(historyFile, unwrapPastedContent) : [];
  }

  // Claude 화면이 안내하는 "send now" 단축키를 찾는다(#133).
  cliSendNowKey(screen: string): CliSendNowKey | null {
    return claudeSendNowKey(screen);
  }

  // Claude /usage 화면에서 사용량 상태를 구조화한다.
  parseUsage(output: string, now: Date = new Date()): Partial<UsageRecord> {
    const text = plainClaudeUsage(stripAnsi(output));
    const authRequired = /(sign in|login required|not authenticated|로그인)/i.test(text);
    const fallbackCode = claudeUsageFallbackCode(text);
    const windows = parseClaudeWindows(text);
    const snapshotComplete = isClaudeUsageSnapshotComplete(text, windows);
    const primary = windows.find((window) => window.id === "session") ?? windows[0];
    const success = snapshotComplete && !authRequired && !fallbackCode;
    const stale = success && windows.some((window) => !!window.resetAt && isExpiredResetTime(
      window.resetAt,
      now,
      // Claude의 Current session은 5시간 롤링 창이다. 날짜 없는 자정 전후 시각은 다음 날일 수 있다.
      window.id === "session" ? 5 * 60 * 60_000 : 0,
    ));
    const session = windows.find((window) => window.id === "session");
    const hasSessionTitle = /^current session$/im.test(text);
    // 숫자는 채택하지 않지만, 세션 블록 누락이나 0%·Resets 없음은 초기화 고정 재료로 남긴다.
    const keepaliveSnapshot = !authRequired && !fallbackCode && windows.length > 0 && (
      !hasSessionTitle || (!!session && session.usedPercent === 0 && !session.resetAt)
    );
    return {
      provider: "claude",
      summary: success ? windows.map((window) => `${window.label}: ${window.usedPercent}% used`).join("\n") : null,
      used_percent: success ? primary?.usedPercent ?? null : null,
      remaining_percent: success ? primary?.remainingPercent ?? null : null,
      reset_at: success ? primary?.resetAt ?? null : null,
      details_json: success || keepaliveSnapshot ? JSON.stringify({ windows, activity: [] }) : null,
      data_status: fallbackCode ? "stale" : !windows.length && !success ? "unavailable" : success ? (stale ? "stale" : "fresh") : "stale",
      error_code: authRequired ? "auth_required" : fallbackCode ?? (success || keepaliveSnapshot || hasSessionTitle ? null : "parse_failed"),
    };
  }

  // Claude 훅 밖에서 TUI가 직접 묻는 rate limit 선택 화면을 감지한다.
  // "You've hit your session limit"은 상태 배너라 화면이 넘어간 뒤에도 스크롤백에 한참 남아있어,
  // 그것만으로 판단하면 이미 지나간 화면을 오탐하게 된다. "Enter to confirm · Esc to cancel"
  // 푸터는 세션 한도 화면 말고도 디렉터리 신뢰 확인(y/n) 등 다른 여러 프롬프트에서 똑같이 뜨는
  // 공통 문구라 이것만으로는 실제로 오탐했다(디렉터리 신뢰 화면이 한도 선택으로 잘못 표시됨).
  // 한도 선택 화면에서만 뜨는 "Enter selection [1-2]"가 있을 때만 승인 요청으로 본다.
  // "Enter y/n:"은 디렉터리 신뢰 확인처럼 Claude가 y/n 하나로만 답을 요구하는 화면에서 뜨는 표시라
  // confirm_yn으로 따로 감지한다 — 안 그러면 그 화면에서 웹으로 응답할 방법이 아예 없어 세션이
  // 그대로 막힌다(원본 터미널을 직접 열어야만 y/n을 입력할 수 있었음).
  // captureSnapshot()은 tmux pane 전체 높이를 캡처하는데, 실제 프롬프트가 화면 위쪽에 있고 커서까지
  // 빈 줄이 남아있으면(예: 35줄 pane에 내용은 10줄뿐) 그 빈 줄들이 그대로 "마지막 N줄"이 되어 실제
  // 내용을 통째로 놓친다 — 줄로 자르기 전에 끝의 빈 줄부터 먼저 제거해야 한다.
  // 터미널을 껐다 켜서 세션을 재개할 때(`claude --resume`), 저장된 기록이 크면 Claude가 "Resume from
  // summary / Resume full session as-is / Don't ask me again" 3지선다를 띄우고 그대로 입력을 기다린다.
  // rate_limit_options와 같은 "Enter selection [N-N]" 푸터를 쓰지만 옵션 개수가 달라 별도
  // requestType(resume_session_prompt)으로 감지해야 웹 승인카드로 전환된다.
  // 이 화면은 Claude가 전체 화면을 지우지 않고 그 아래에 이어서 그리는 경우가 있어, 사용자가 이미
  // (원본 터미널 등에서) 답하고 응답 생성("esc to interrupt")이나 대기 상태("$")로 넘어갔는데도
  // 지나간 프롬프트 문구가 스냅샷에 같이 남아 계속 승인 요청으로 오검출됐다(닫기도 "아직 응답을
  // 기다리는 중"이라며 막힘). 그래서 "Enter selection [1-3]:" 줄이 화면에서 가장 최근 것인지, 즉
  // 그 뒤에 응답 생성/대기 표시가 없는지까지 확인해야 지금도 실제로 떠 있는 프롬프트로 본다.
  detectApproval(output: string): ApprovalHint | null {
    if (this.readStartupBlocker(output)) return null;
    const lines = screenLines(output);
    const tailText = lines.slice(-18).join("\n");
    // "Enter y/n:"만 단순히 화면에 있는지 봐서는 안 된다 — 이 문구 자체가 이 기능을 설명하는 우리
    // 코드 주석·문서·커밋 메시지에 리터럴로 들어있어서, 이 채팅 안에서 grep/cat/git show로 그 내용을
    // 출력하거나 이 기능을 설명하는 답변을 쓰기만 해도(둘 다 Bash 도구 출력·assistant 텍스트로 같은
    // tmux 화면에 그대로 찍힘) 실제 프롬프트가 아닌데도 confirm_yn으로 오탐되는 걸 실제로 겪었다.
    // resume_session_prompt·generic_permission_prompt·rate_limit_options와 같은 방식으로, 그 뒤에
    // 응답 생성("esc to interrupt")이나 대기 상태("$")로 이미 넘어갔는지까지 확인해야 지금 실제로
    // 떠 있는 프롬프트로 본다. 이 판정은 여러 후보 화면에 공통이라 한 번만 계산해 재사용한다.
    // 그런데도 실제로 또 오탐이 났다 — CODETREE.md의 표 한 줄(claude.ts 설명)이 원래 수천 자짜리라
    // 넓은 pane에서도 여러 줄로 접혀 나오는데, 그 안에 "Enter y/n:"이 포함돼 있어서 git diff/cat으로
    // 그 줄을 띄우면 staleIndex보다 뒤로 밀려 오탐이 재현됐다(실사용 중 확인, 2026-07-11). 진짜 확인
    // 화면은 "Enter y/n:"가 그 줄에 단독으로(앞뒤에 다른 문장 없이) 찍히는데(아래 테스트 fixture 참고),
    // 우리가 이 기능을 설명할 때는 항상 긴 문장 중간에 인용부호로 끼워 넣으므로 그 줄 전체가 이
    // 문구만은 아니다 — "그 줄이 이 문구 자체인지"까지 요구해 훨씬 좁힌다.
    const staleIndex = Math.max(lastMatchIndex(lines, /esc to interrupt/i), lastMatchIndex(lines, /^\s*\$\s*$/i), (() => {
      for (let index = lines.length - 1; index >= 0; index -= 1) if (isClaudePromptLine(lines[index])) return index;
      return -1;
    })());
    const confirmIndex = lastMatchIndex(lines, /^\s*Enter y\/n:\s*$/i);
    if (confirmIndex >= 0 && staleIndex < confirmIndex) {
      const { text, cut, above } = claudePermissionBlock(lines);
      // 폴더 신뢰 화면은 앞선 출력 아래에 이어서 그린다. 명령을 묻는 화면은 위에 글이 있으면 앞이 밀린 것일 수 있다.
      const partial = cut || (above && !/^\s*Permission Required:\s*Accessing workspace:/i.test(text));
      return { requestType: "confirm_yn", summary: text || tailText.trim(), ...(partial ? { incomplete: true } : {}) };
    }
    // 최신 Claude(2.1.28x)의 작업 폴더 신뢰 확인은 "Enter y/n:" 대신 번호 없는 2지선다다. 기본 커서가
    // "No, exit"라 이 화면에 메시지를 보내며 Enter를 치면 Claude가 그대로 종료됐다(실측, 오류 없이 조용히 실패).
    // Codex와 같은 trust_directory로 감지해 승인 카드를 띄운다. 선택지와 공통 푸터가 화면 맨 아래에 있을 때만 본다.
    if (claudeWorkspaceTrustPromptIndex(lines) >= 0) {
      // 어느 폴더를 왜 묻는지 카드에서 다 보이게 제목부터 담는다.
      const title = lastMatchIndex(lines, /^\s*Accessing workspace:/i);
      return { requestType: "trust_directory", summary: title < 0 ? tailText.trim() : lines.slice(title).join("\n").trim() };
    }
    const resumeFooterIndex = Math.max(lastMatchIndex(lines, /Enter selection \[1-3\]/i), lastMatchIndex(lines, /Enter to confirm\s*·\s*Esc to cancel/i));
    if (resumeFooterIndex >= 0 && staleIndex < resumeFooterIndex && /Resume from summary/i.test(tailText)) {
      return { requestType: "resume_session_prompt", summary: tailText.trim() };
    }
    // claude-in-chrome 등 브라우저 도구 권한 화면은 제목 문구가 바뀌거나 footer 없이 선택지 3줄만
    // 떠 있을 수 있다. 제목 대신 실제 선택지 구조와 화면 하단 위치를 확인해, assistant 답변·도구
    // 출력에 포함된 설명 문구를 승인 요청으로 오탐하지 않게 한다.
    const browserPermissionIndex = browserPermissionPromptIndex(lines);
    if (browserPermissionIndex >= 0 && staleIndex < browserPermissionIndex) {
      return { requestType: "browser_permission_prompt", summary: tailText.trim() };
    }
    // PermissionRequest 훅이 어떤 이유로든(계획 모드의 내장 편집 제한, 훅 호출 실패 등) 이 화면을
    // 못 가로채면, 웹 승인 카드 없이 원본 터미널에만 이 네이티브 1/2/3 프롬프트가 뜬 채로 막힌다
    // (실제로 겪음). "Enter selection [1-3], or Escape to cancel:"이 resume_session_prompt의
    // "Enter selection [1-3]:"과 겹치는 범위라, 콤마+"or Escape to cancel" 꼬리와 "Permission
    // Required:" 헤더를 같이 요구해 구분한다.
    const permissionFooterIndex = lastMatchIndex(lines, /Enter selection \[1-3\], or Escape to cancel:/i);
    if (permissionFooterIndex >= 0 && staleIndex < permissionFooterIndex && /Permission Required:/i.test(lines.join("\n"))) {
      // 실행할 내용을 처음부터 다 읽지 못했으면 허용할 수 없는 요청으로 넘긴다. 명령 안에 제목을 또 적어 앞부분을 숨길 수 있다.
      const { text, cut, above } = claudePermissionBlock(lines);
      const incomplete = cut || above;
      // 훅을 거치지 않은 권한 메뉴도 1번이 일회 허용일 때만 자동으로 선택한다.
      const executionPermission = /Permission Required:\s*(?:Bash|PowerShell|Edit|Write|Read|WebFetch|WebSearch|MCP|mcp__\S+)\b/i.test(text)
        && !/(?:AskUserQuestion|ExitPlanMode|EnterPlanMode|request_user_dialog|elicitation)/i.test(text)
        && /^\s*[›❯>]?\s*1[.)]\s+(?:Yes|Allow)(?:,? (?:just )?(?:once|this time))?\s*$/im.test(text)
        && /^\s*[›❯>]?\s*[23][.)]\s+(?:No|Deny)\b/im.test(text);
      return { requestType: "generic_permission_prompt", summary: text, executionPermission: executionPermission && !incomplete, ...(incomplete ? { incomplete: true } : {}) };
    }
    // 최신 Claude는 예전 전용 푸터 "Enter selection [1-2]"를 없애고 여러 메뉴가 공유하는
    // "Enter to confirm · Esc to cancel"만 표시한다. 공통 푸터 단독 판정은 오탐 위험이 있으므로 제목과
    // wait/upgrade 두 선택지 구조가 가까이 함께 있는지 확인하고, 이미 응답 생성·idle로 넘어간 화면도
    // staleIndex와 화면 하단 검사로 제외한다.
    const structuredRateLimitIndex = rateLimitPromptIndex(lines);
    if (structuredRateLimitIndex >= 0 && staleIndex < structuredRateLimitIndex) {
      return { requestType: "rate_limit_options", summary: tailText.trim() };
    }
    // 예전 screen-reader 형식처럼 전용 푸터만 확실히 제공하는 화면도 계속 지원한다.
    const rateLimitFooterIndex = lastMatchIndex(lines, /Enter selection \[1-2\]/i);
    if (rateLimitFooterIndex >= 0 && staleIndex < rateLimitFooterIndex) {
      return { requestType: "rate_limit_options", summary: tailText.trim() };
    }
    // 선택 메뉴 없이 "한도에 걸렸다"는 배너만 지나가듯 뜨고 곧바로 idle 프롬프트로 돌아가는 경우가
    // 있다(예: "⎿  You've hit your session limit · resets 7:10pm (Asia/Seoul)"). 이 배너는 응답을
    // 막고 있는 게 아니라서 위 프롬프트들과 달리 뒤에 idle이 있는 게 정상이다. 다만 세션을 재개하면
    // 기록 중간의 예전 배너도 현재 pane에 다시 그려질 수 있으므로, 배너 뒤에는 유휴 프롬프트·상태줄만
    // 있어야 한다. 사용자 입력·도구 결과·후속 답변이 하나라도 이어졌으면 이미 해소된 배너다. 문구도
    // 실제 배너처럼 줄 맨 앞(공백 제외)이 "⎿"로 시작하는 경우만 받아 코드·문서 출력 오탐을 막는다.
    const sessionLimitIndex = lastMatchIndex(lines, /^\s*⎿\s+You(?:'|’)ve hit your (?:[\w-]+ ){0,3}limit\b/i);
    if (sessionLimitIndex >= 0 && hasOnlyIdleChromeAfter(lines, sessionLimitIndex)) {
      return { requestType: "session_limit_notice", summary: lines[sessionLimitIndex].trim() };
    }
    const planSidebar = planSidebarReview(lines);
    if (planSidebar) {
      return {
        requestType: "plan_sidebar_review",
        summary: planSidebar.summary,
        executionPermission: false,
        plan: planSidebar.plan,
        planSidebarFocused: planSidebar.focused,
      };
    }
    const question = readClaudeQuestion(lines);
    return question ? questionHint(question) : null;
  }

  // 사용 예시("Try …")와 대기열 안내도 옅은 글씨라 제외한다.
  readPromptSuggestion(screen: string, ghost: string | null): string | null {
    return ghost && this.isReady(screen) && !/^(?:Try\s+["“]|Press up\b)/i.test(ghost) ? ghost : null;
  }

  answerQuestion(output: string, selected: string[]): QuestionStep[] | null {
    return answerClaudeQuestion(screenLines(output), selected);
  }

  readPlanReviewDraft(historyFile: string | null | undefined, sessionId: string | null | undefined): string | null {
    return readClaudePlanSidebarDraft(historyFile, sessionId);
  }

  // rate limit 선택 화면은 실제로 "1. 재설정까지 대기 / 2. 플랜 업그레이드" 두 개뿐이라 그대로 매핑하고,
  // y/n 확인 화면은 실제 문자 그대로 y/n을 보낸다(Esc는 답하지 않고 화면만 취소해 세션이 계속
  // 막힌 채로 남으므로 여기선 쓰지 않는다). 그 외 유형은 accept 계열을 1번으로 보수적으로 처리하고
  // 거부·취소는 Esc로 메뉴를 닫는다.
  // 작업 폴더 신뢰 2지선다는 번호를 받지 않고 기본 커서가 "No, exit"라, 승인은 커서를 Yes로 내린 뒤 Enter를 보낸다.
  // 커서가 이미 Yes에 있으면 Enter만 보낸다. 다른 요청은 화면과 무관한 고정 매핑(approvalInput)을 쓴다.
  resolveApprovalInput(decision: "accept" | "acceptForSession" | "decline" | "cancel", requestType: string, output: string): string | null {
    if (requestType === "plan_sidebar_review") {
      const lines = screenLines(output);
      if (!planSidebarReview(lines)) return null;
      return decision === "accept" || decision === "acceptForSession" ? "\r" : "\u001b";
    }
    if (requestType !== "trust_directory") return this.approvalInput(decision, requestType);
    if (decision === "decline" || decision === "cancel") return "\u001b";
    const lines = screenLines(output);
    const yesIndex = claudeWorkspaceTrustPromptIndex(lines);
    if (yesIndex < 0) return null;
    return /^\s*[›❯>]/.test(lines[yesIndex]) ? "\r" : "\u001b[B\r";
  }

  approvalInput(decision: "accept" | "acceptForSession" | "decline" | "cancel", requestType: string): string {
    if (requestType === "confirm_yn") return decision === "decline" || decision === "cancel" ? "n\r" : "y\r";
    // 세션 재개 3지선다는 Esc로 취소할 수 없는 화면이라, "거부"도 실제 3번(다시 안 물어봄) 선택으로 보낸다.
    if (requestType === "resume_session_prompt") {
      if (decision === "acceptForSession") return "2\r";
      if (decision === "decline" || decision === "cancel") return "3\r";
      return "1\r";
    }
    if (requestType === "browser_permission_prompt") {
      if (decision === "acceptForSession") return "3\r";
      if (decision === "decline" || decision === "cancel") return "2\r";
      return "1\r";
    }
    if (decision === "decline" || decision === "cancel") return "\u001b";
    if (requestType === "rate_limit_options") return decision === "acceptForSession" ? "2\r" : "1\r";
    return "1\r";
  }

  // rate_limit_options 자동 처리 전용. "대기"가 항상 1번이라는 보장이 없어(문구·순서가 버전마다 바뀔 수
  // 있음), 화면에 실제로 뜬 선택지 문구에서 "wait"(대기)/"upgrade"(업그레이드) 키워드로 번호를 찾는다.
  // 못 찾으면 null을 반환해 approvalInput의 고정 매핑으로 추측해 보내지 않게 한다.
  resolveRateLimitInput(decision: "accept" | "acceptForSession", output: string): string | null {
    const lines = screenLines(output).slice(-18);
    const keyword = decision === "acceptForSession" ? /upgrade/i : /wait/i;
    const line = lines.find((candidate) => /^\s*[›❯>]?\s*\d+[.)]\s+/.test(candidate) && keyword.test(candidate));
    const match = line?.match(/^\s*[›❯>]?\s*(\d+)[.)]/);
    return match ? `${match[1]}\r` : null;
  }

  // 시작 배너 "Sonnet 5 · Claude Pro · ..."에서 모델명을 읽는다. 이 배너는 세션 시작 시 한 번만
  // 그려지고 이후 상단 상태줄에 다시 나오지 않아, 대화가 길어지면 tmux capture-pane이 보는 현재
  // 화면(스크롤백 전체가 아님) 밖으로 밀려나 사라진다 — 그러면 모델을 바꿔도 배너로는 더 이상 감지가
  // 안 돼 웹에 표시되는 현재 모델이 갱신되지 않았다. /model로 모델을 바꾸면 그 직후 "Set model to
  // X ..." 확인 메시지가 방금 출력된 줄로 화면 맨 아래(항상 현재 화면 안)에 뜨므로, 배너를 못 찾을
  // 때는 이 확인 메시지에서 모델명을 읽는다. 같은 화면에 이전 변경 메시지가 여러 개 남아있을 수
  // 있어 가장 마지막(최신) 것만 쓴다.
  detectModel(output: string): string | null {
    const text = stripAnsi(output);
    const plainBanner = text.match(/(?:^|\s{2,})([A-Za-z][A-Za-z0-9 ._-]*?)\s+with\s+(?:low|medium|high|xhigh|max)\s+effort\s*·\s*Claude\b/m);
    if (plainBanner) return plainBanner[1].trim();
    const banner = text.match(/^([^\n·]+?)\s*·\s*Claude\b/m);
    // 2.1.358부터 로고와 모델 이름이 같은 줄에 있다.
    if (banner) return banner[1].replace(/^[\s\u2580-\u259f]+/, "").trim();
    const confirmations = [...text.matchAll(/Set model to (.+?)\s+(?:and saved as your default for new sessions|for this session only)\b/g)];
    return confirmations.length ? confirmations[confirmations.length - 1][1].trim() : null;
  }

  // Claude /model 화면에서 선택 가능한 모델과 현재 effort 값을 읽는다.
  parseModelOptions(output: string): ModelOptions {
    const text = stripAnsi(output);
    let currentEffort: string | null = null;
    const parsedEfforts = text.split("\n").flatMap((line): ModelChoice[] => {
      const match = line.trim().match(/^(?:[›❯>]\s*)?(?:(\d+)[.)]\s+)?(?:(?:\((?:selected|current)\)|[✓*○●◐◑◒◓])\s*)?(Low|Medium|High|xHigh|Max)\s+effort\b(.*)$/i);
      if (!match) return [];
      const id = claudeEffortId(match[2]);
      if (!id) return [];
      const selected = /\((?:selected|current)\)|[✓*○●◐◑◒◓]/i.test(line);
      if (selected) currentEffort = id;
      return [{ index: Number(match[1] ?? (CLAUDE_EFFORTS.find((effort) => effort.id === id)?.index ?? 0)), id, label: CLAUDE_EFFORTS.find((effort) => effort.id === id)?.label ?? match[2], description: match[3]?.replace(/\((?:selected|current)\)/i, "").trim(), current: selected }];
    });
    currentEffort ??= lastClaudeEffortId(text, /\bcurrent\s+effort\s*[:：]\s*(Low|Medium|High|xHigh|Max)\b/gi);
    currentEffort ??= lastClaudeEffortId(text, /\beffort\s*[:：]\s*(Low|Medium|High|xHigh|Max)\b/gi);
    currentEffort ??= lastClaudeEffortId(text, /[●○◐◑◒◓]\s*(Low|Medium|High|xHigh|Max)\s*·\s*\/effort\b/gi);
    // 지금 CLI는 목록이 아니라 "●/○ 단계 effort ←/→ to adjust" 같은 게이지 한 줄만 보여준다(번호·
    // (selected) 표시가 없어 위 매치들이 다 실패함). 이 한 줄이 현재 값 그 자체이므로 그대로 읽는다.
    currentEffort ??= lastClaudeEffortId(text, /\b(Low|Medium|High|xHigh|Max)\s+effort\b/gi);
    currentEffort ??= lastClaudeEffortId(text, /\beffort\s+level\s+to\s+(Low|Medium|High|xHigh|Max)\b/gi);
    const models = text.split("\n").flatMap((line): ModelChoice[] => {
      const trimmed = line.trim();
      const dashed = trimmed.match(/^(?:[›❯>]\s*)?(\d+)[.)]\s+(?:(\((?:selected|current)\)|[✓*])\s+)?(.+?)(?:\s+\((?:selected|current)\))?\s+—\s+(.+)$/i);
      const columns = trimmed.match(/^(?:[›❯>]\s*)?(\d+)[.)]\s+(.+?)\s{2,}(.+)$/i);
      const match = dashed ?? columns;
      if (!match) return [];
      const label = (dashed ? match[3] : match[2]).replace(/[✓✔*]/g, "").trim();
      const description = (dashed ? match[4] : match[3]).trim();
      return [{
        index: Number(match[1]),
        id: label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || String(match[1]),
        label,
        description,
        current: !!dashed?.[2] || /\((?:selected|current)\)|[✓✔*]|^\s*[›❯>]/i.test(line),
      }];
    });
    const selectedModel = models.find((model) => model.current);
    const selectedModelName = selectedModel?.description?.split("·")[0]?.trim() || selectedModel?.label || null;
    const efforts = CLAUDE_EFFORTS.map((effort) => ({ ...effort, current: effort.id === currentEffort }));
    for (const parsed of parsedEfforts) {
      const index = efforts.findIndex((effort) => effort.id === parsed.id);
      if (index >= 0) efforts[index] = { ...efforts[index], index: parsed.index || efforts[index].index, description: parsed.description, current: parsed.current || efforts[index].current };
    }
    return {
      provider: "claude",
      currentModel: this.detectModel(text) ?? selectedModelName,
      currentEffort,
      models,
      efforts,
    };
  }

  // 지금 열린 /model 창의 모델만 읽는다. 대화에 있는 번호 목록을 모델로 보지 않도록 제목 아래만 보고,
  // 창 아래의 조작 안내까지 그려져야 열린 것으로 본다(#310).
  private openModelMenu(output: string): ModelChoice[] {
    const lines = stripAnsi(output).split("\n");
    const title = lines.map((line) => /^\W*Select model\b/.test(line)).lastIndexOf(true);
    // 터미널이 낮아 제목이 잘렸으면 화면 끝의 안내로 알아보고 그 위의 목록을 읽는다.
    const menu = title < 0 ? lines.slice(-20) : lines.slice(title + 1);
    const hint = title < 0 ? /\bset as default\b/i : /\bto adjust\b|\bset as default\b|\bEsc to (?:cancel|exit)\b/i;
    const end = menu.map((line) => hint.test(line)).lastIndexOf(true);
    // 메뉴가 열려 있으면 그 아래에 입력창이 없다. 있으면 답변에 적힌 메뉴 설명이다. 고른 모델의 줄도 같은 표시로 시작하지만,
    // 그 줄은 위나 아래에 다른 모델의 줄이 붙어 있다. 입력창의 초안은 모델 줄처럼 생겨도 홀로 있거나 바로 위에 테두리가 있다(#308).
    const isModel = (line: string | undefined): boolean => this.parseModelOptions(line ?? "").models.length > 0;
    const isInput = (line: string, index: number): boolean => /^[\s│|]*[❯›>]/.test(line) && !(isModel(line) && !/^\s*[─━╭]{3}/.test(menu[index - 1] ?? "") && (isModel(menu[index - 1]) || isModel(menu[index + 1])));
    if (end < 0 || menu.some((line, index) => index > end && isInput(line, index))) return [];
    return this.parseModelOptions(menu.join("\n")).models;
  }

  // Claude /model 단일 화면의 모델 목록 또는 effort 게이지가 실제로 열렸는지 판정한다.
  isModelMenu(output: string, part: "models" | "efforts"): boolean {
    if (part === "models") return this.openModelMenu(output).length > 0;
    return /^\s*[›❯>]?\s*(?:\d+[.)]\s+)?(?:\((?:selected|current)\)|[✓*○●◐◑◒◓])?\s*(Low|Medium|High|xHigh|Max)\s+effort\b/im.test(stripAnsi(output));
  }

  // Claude 실제 /model 화면에서 안정 ID와 같은 모델을 다시 찾아 현재 번호로 선택한다. ID로 못 찾으면
  // 목록 항목의 실제 이름(modelLabel)과 정확히 같은 메뉴 항목을 고른다(#236).
  async applyModelSelection(io: TmuxIO, _modelIndex: number, _effortId: string | null, modelId?: string | null, modelLabel?: string | null): Promise<void> {
    if (!await io.waitForModelMenu("models", 2_500)) throw new TextError("Claude 모델 선택 화면을 찾지 못했습니다.");
    const models = this.openModelMenu(io.snapshot());
    let target: ModelChoice | undefined;
    if (modelId === "default") target = models.find((model) => model.id === "default" || model.id.startsWith("default-"));
    else if (modelId?.startsWith("alias:")) target = models.find((model) => model.id === claudeSelectionSlug(modelId.slice("alias:".length)));
    else if (modelId?.startsWith("exact:")) target = models.find((model) => model.id === claudeSelectionSlug(modelId.slice("exact:".length)));
    else {
      // 배포 전 클라이언트 캐시의 기존 family ID도 한 번은 안전하게 받아준다. 첫 토큰만 alias로
      // 해석하며 특정 Claude family 이름은 하드코딩하지 않는다.
      const legacy = claudeSelectionSlug(modelId).replace(/^claude-/, "").split("-")[0];
      target = models.find((model) => model.id === claudeSelectionSlug(modelId))
        ?? (legacy ? models.find((model) => model.id === legacy) : undefined);
    }
    // Claude Code 2.1.353부터 빠른 선택 항목을 짧은 이름(`Opus`) 대신 전체 이름(`Opus 5.6`)으로 보여줘
    // alias ID가 맞지 않는다. 접두어 추측은 같은 family 구버전(`Opus 5.5`)과 섞이므로 실제 이름과 정확히
    // 같은 항목만 고른다. Default는 추천 모델을 따라가는 별도 선택이라 이름으로 대신 고르지 않는다.
    if (!target && modelId !== "default" && modelLabel) {
      const labelSlug = claudeSelectionSlug(modelLabel);
      target = models.find((model) => model.id === labelSlug);
    }
    if (!target) throw new TextError("Claude 현재 모델 메뉴에서 선택 항목을 찾지 못했습니다. 메뉴에 보이는 모델: {items}", { items: models.map((model) => model.label).join(", ") });
    io.sendText(String(target.index));
    io.sendEnter();
  }

  // Claude 최신 TUI는 추론 강도를 /effort <id> slash 명령으로 직접 바꾼다.
  effortCommand(effortId: string): string | null {
    return claudeEffortId(effortId) ? `/effort ${effortId}` : null;
  }

  // 하단 상태줄 문구("auto mode on (shift+tab to cycle)", "manual mode on · ...", "accept edits on
  // (shift+tab to cycle)", "plan mode on (shift+tab to cycle)")에서 현재 권한 모드를 읽는다. 버전에
  // 따라 문구가 바뀔 수 있어 고정된 이름으로 번역하지 않고 CLI가 실제로 보여주는 문구를 그대로 쓴다.
  detectPermissionMode(output: string): string | null {
    const lines = screenLines(output);
    for (const line of lines.slice(-6).reverse()) {
      const match = line.match(/\b([a-z][a-z ]*?\b(?:mode|edits|permissions) on)\b/i);
      if (match) return match[1].trim().replace(/\s+/g, " ");
    }
    return null;
  }
}
