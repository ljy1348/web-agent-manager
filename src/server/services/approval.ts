import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import type { AuthUser, Provider } from "../../shared/types";
import type { RealtimeHub } from "./realtime";
import type { Notifier } from "./notifier";
import type { CodexStructuredApprovalDecision, CodexStructuredApprovalRequest, CodexStructuredUserInputRequest, CodexStructuredUserInputResponse } from "../providers/codex-structured-session";
import { readCliPromptSettings } from "./cli-prompt-automation";
import { writeAudit } from "../core/audit";
import { PROVIDER_LABELS } from "../core/provider-labels";
import { isWithin, realTarget } from "../core/outside-paths";
import { projectProfileLaunch } from "./project-profile-launch";
import { sessionPermissions } from "../../shared/approval-detail";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";
import { createLogger } from "../core/logger";
import type { HookCall } from "./hook-call";
import type { LateAnswerService, LateRequest, LateState } from "./late-answers";

const log = createLogger("approval");

interface ClaudeHookRequest {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  subtype?: string;
  tool_name?: string;
  tool_input?: unknown;
  permission_suggestions?: Array<Record<string, unknown>>;
}

type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";
// 기다리는 시간이 지난 것은 사용자의 결정이 아니므로 거부와 따로 둔다(#432).
type ApprovalOutcome = ApprovalDecision | "expired";
interface Reply { decision: ApprovalOutcome; answer?: string }

// 답을 듣는 곳 하나. startedAt이 null이면 시간을 두지 않고 기다린다. limit은 그곳이 더 기다리지 못하는 때다(밀리초).
interface Waiter { resolve: (reply: Reply) => void; startedAt: number | null; limit: number }
// 카드 하나를 기다리는 곳들. 연결이 모두 끊기면 비고, goneAt은 그때다.
interface Wait { waiters: Waiter[]; reminded: boolean; goneAt: number }

const CHECK_WAITS_MS = 15_000;
// 훅이 스스로 끝내기 전에 답이 없었다고 먼저 알린다. 살펴보는 간격보다 길어야 한다.
const HOOK_MARGIN_MS = 20_000;
// 연결이 끊긴 훅이 다시 물어 오기를 기다리는 시간. 지나면 카드를 닫는다.
const GONE_GRACE_MS = 60_000;
const REMIND_BEFORE_MS = 10 * 60_000;

// 답이 없어 실행하지 않았을 때 AI에게 알리는 글. 거부한 것으로 알면 다시 물을 일도 그만둔다.
const NO_ANSWER = "사용자의 답이 아직 없습니다. 거부한 것이 아니지만 허용한 것도 아니어서 실행하지 않았습니다. 다른 방법으로 우회하지 말고, 이 허락 없이 할 수 있는 일만 마친 뒤 무엇을 기다리는지 적고 턴을 끝내세요. 사용자가 돌아와 다시 묻기를 누르면 글이 옵니다.";

// 허용하지 않은 까닭을 AI에게 알릴 글로 바꾼다.
function refusal({ decision, answer }: Reply, declined = "사용자가 권한을 거부했습니다.", cancelled = "사용자가 작업을 취소했습니다."): string {
  return decision === "expired" ? NO_ANSWER : answer || (decision === "cancel" ? cancelled : declined);
}

// 질문·계획 전환도 같은 훅으로 오므로 실행 권한을 요청하는 호출만 허용한다.
export function isExecutionPermission(input: ClaudeHookRequest): boolean {
  if (input.hook_event_name && input.hook_event_name !== "PermissionRequest") return false;
  if (input.subtype && input.subtype !== "can_use_tool") return false;
  const name = input.tool_name;
  if (!name || typeof name !== "string") return false;
  const args = input.tool_input;
  if (args && typeof args === "object" && ("questions" in args || "question" in args || "choices" in args)) return false;
  if (/^mcp__.+__.+/.test(name)) return !/(ask_?user|request_?user_?(?:input|dialog)|elicitation|question|(?:enter|exit)_?plan_?mode)/i.test(name);
  // Codex의 request_permissions는 사용자가 별도 권한 범위를 정하는 요청이고 write_stdin은 응답 입력일 수 있다.
  return /^(Bash|PowerShell|Read|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob|WebFetch|WebSearch|apply_patch|exec_command|shell|shell_command)$/.test(name);
}

// 승인 요청 알림에 넣을 짧은 설명을 요청 payload에서 뽑는다.
export function approvalNotificationDetail(requestType: string, payload: unknown): string | null {
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (typeof record.summary === "string" && record.summary.trim()) return record.summary.trim().split("\n").slice(0, 8).join("\n");
    if (requestType === "permission" && typeof record.tool_name === "string") return record.tool_name;
  }
  return requestType || null;
}

// 터미널에 떠 있는 계획 검토 한 건.
export interface PlanReview { plan: string; summary: string; title: string }

// 승인 카드에 저장한 계획 본문을 꺼낸다. 형식이 다르면 null이다.
function cardPlan(payload: string): string | null {
  try {
    const plan = (JSON.parse(payload) as { plan?: unknown }).plan;
    return typeof plan === "string" ? plan : null;
  } catch {
    return null;
  }
}

// 지금 터미널에 떠 있는 요청 한 건. payload는 카드에 함께 저장할 내용이다.
export interface TerminalPrompt { requestType: string; summary: string; payload?: Record<string, unknown> }

// 카드를 만든 뒤 화면의 요청이 바뀌어 결정을 전달하지 않았다.
export class PromptChangedError extends TextError {}

const CURSOR = /^[\s│┃]*(?:[❯›●○◉◯>]\s*)*/;
// 번호 선택지 한 줄. Grok은 `1. Yes`가 아니라 `1 (●) Yes`로 그린다.
const OPTION = /^(\d+)(?:[.)]\s|\s*\(\s*[●○◉◯]\s*\)\s)/;
const FOOTER = /^\s*\d+\/\d+:select\b/;

// 맨 아래의 번호 선택지가 시작하는 줄. 고른 자리가 하나로 보이고 번호가 차례대로 이어질 때만 선택지로 본다. 아니면 명령일 수 있어 없는 것으로 본다.
function optionStart(lines: string[]): number {
  const numbers = lines.map((line) => Number(OPTION.exec(line.replace(CURSOR, ""))?.[1] ?? 0));
  const start = numbers.lastIndexOf(1);
  // y/n을 글자로 답하는 화면에는 번호 선택지가 없으므로 보이는 번호는 명령의 것이다.
  if (start < 0 || /\b(?:y\/n|yes\/no)\b/i.test(lines.filter((line) => line.trim()).at(-1) ?? "")) return lines.length;
  const listed = numbers.slice(start).filter(Boolean);
  const chosen = lines.slice(start).filter((line) => /^[\s│┃]*(?:[❯›●◉>]|\d+\s*\(\s*[●◉]\s*\)\s)/.test(line));
  return listed.length > 1 && listed.every((number, index) => number === index + 1) && chosen.length === 1 && OPTION.test(chosen[0].replace(CURSOR, "")) ? start : lines.length;
}

// 커서·체크 표시·테두리만 달라진 같은 요청인지 비교할 모양. 명령과 선택지는 줄과 빈칸까지 글자 그대로 둔다.
// `>`와 `|`는 명령에도 쓰인다. `>`는 번호 선택지에서만, `|`는 선택지 앞의 모든 줄을 막은 테두리일 때만 뗀다.
function promptText(summary: string): string {
  const lines = summary.split("\n");
  const start = optionStart(lines); const filled = lines.slice(0, start).filter((line) => line.replace(/[\s│┃]/g, ""));
  const boxed = filled.length > 0 && filled.every((line) => /^\s*\|\s.*\s\|\s*$/.test(line));
  // 커서와 테두리는 같은 너비의 빈칸으로 바꿔, 커서가 옮겨 가도 들여쓰기가 그대로 견주어지게 한다.
  const spaces = (edge: string): string => edge.replace(/\S/g, " ");
  const body = lines.slice(0, start).map((line) => (boxed ? line.replace(/^(\s*)\|/, "$1 ").replace(/\s*\|\s*$/, "") : line).replace(/^[\s│┃❯›●○◉◯]+/, spaces).replace(/[\s│┃]+$/, ""));
  // Grok은 맨 아래 안내줄의 앞 숫자로 고른 자리를 알린다.
  const options = lines.slice(start).map((line) => line.replace(FOOTER, (count) => count.replace(/\d+/, "0")).replace(CURSOR, spaces).replace(/^(\s*\d+\s*\(\s*)[●○◉◯]/, "$1○").replace(/^(\s*\d+[.)]\s+)\[.\]/, "$1[ ]").replace(/[\s│┃]+$/, ""));
  // 요청 전체가 옆으로 옮겨진 것은 달라진 것이 아니다.
  const trimmed = (block: string[]): string => {
    const indent = Math.min(...block.filter(Boolean).map((line) => line.search(/\S/)));
    return block.map((line) => line.slice(indent)).join("\n").replace(/^\n+|\n+$/g, "");
  };
  // 명령과 선택지의 경계도 견준다. 경계가 달라지면 명령에 있던 글이 선택지로 읽힌 것이다.
  return [trimmed(body), ...(options.length ? ["\0", trimmed(options)] : [])].join("\n");
}

// 카드에 저장한 설명을 비교할 모양으로 꺼낸다.
function cardText(payload: string): string {
  try { return promptText(String((JSON.parse(payload) as { summary?: unknown }).summary ?? "")); } catch { return ""; }
}

// 저장된 카드가 지금 화면의 요청과 같은지 확인한다.
function samePrompt(card: { request_type: string; request_payload: string }, prompt: TerminalPrompt): boolean {
  if (card.request_type !== prompt.requestType) return false;
  if (cardText(card.request_payload) === promptText(prompt.summary)) return true;
  // 폴더 신뢰 화면에는 명령이 없어, 번호 없이 `>`로 고르는 화면도 커서를 떼고 견준다.
  const plain = (text: string): string => text.replace(/^[\s│┃❯›>]+|\s+$/gm, "");
  try { return prompt.requestType === "trust_directory" && plain(String((JSON.parse(card.request_payload) as { summary?: unknown }).summary ?? "")) === plain(prompt.summary); } catch { return false; }
}

// 터미널 폭이 바뀌어 읽힌 범위만 달라졌는지 본다. 앞부분이 달라졌을 수 있어 같은 요청으로 보지는 않고 알림만 줄인다.
function sameEnding(card: { request_type: string; request_payload: string }, prompt: TerminalPrompt): boolean {
  const [before, now] = [cardText(card.request_payload), promptText(prompt.summary)].map((text) => text.replace(/\n/g, " "));
  return card.request_type === prompt.requestType && (before === now || Math.min(before.length, now.length) >= 80 && (before.endsWith(now) || now.endsWith(before)));
}

// 권한 요청은 관리자만 허용하거나 거부하거나 닫는다.
function assertAdmin(user: AuthUser): void {
  if (user.role !== "admin") throw new TextError("권한 요청은 관리자만 답할 수 있습니다.", {}, 403);
}

// 도구 실행 전 훅이 보낸, 작업 폴더 밖을 건드리는 호출(#268).
export interface OutsideRequest { tool_name?: string; tool_input?: unknown; cwd?: string; outside?: unknown }

// 에이전트가 요청한 채팅 이동(#267)을 묻는 카드의 이름. 턴이 끝난 뒤에 뜨므로 턴 종료로 닫지 않는다.
export const MOVE_CHAT_TOOL = phrase("채팅 작업 폴더 옮기기");
// 자리를 옮기는 요청. 허용하면 그 폴더가 새 작업 폴더가 된다.
const MOVE_TOOLS = new Set([MOVE_CHAT_TOOL, "EnterWorktree", "ExitWorktree"]);

// 작업 폴더 밖의 파일에 접근하는 요청인지 본다. 채팅을 옮기는 요청은 뺀다.
function isFolderAccess(payload: string): boolean {
  const { outside, moving } = JSON.parse(payload) as { outside?: string[]; moving?: boolean };
  return Boolean(outside?.length) && !moving;
}
const MOVE_GRACE_MS = 60_000;

// 계속 허용할 폴더를 고른다. Git 저장소 안이면 저장소 전체, 아니면 그 파일이 든 폴더다.
// 루트나 홈처럼 넓은 폴더는 계속 허용하지 않도록 null을 돌려준다.
export function rememberedFolder(target: string, home = os.homedir()): string | null {
  let folder = target;
  while (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    const parent = path.dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  const narrow = (item: string): boolean => !isWithin(item, realTarget(home)) && path.dirname(item) !== item;
  for (let current = folder; narrow(current); current = path.dirname(current)) if (fs.existsSync(path.join(current, ".git"))) return current;
  return narrow(folder) ? folder : null;
}

// 승인 요청을 기록하고 자동 승인 또는 사용자 결정을 해당 공급자에 전달한다.
export class ApprovalService {
  // id 하나에 대기자가 여럿일 수 있다 — 같은 tool 호출의 훅 요청이 재시도로 두 번 들어오면(네트워크
  // 순간 오류 등) 새 승인을 또 만들지 않고 기존 요청에 합류시키는데, 그 각각의 훅 호출이 자기 나름의
  // HTTP 응답을 기다리고 있으므로 결정 하나로 전부 응답해줘야 한다.
  private readonly waiting = new Map<string, Wait>();
  private watching?: NodeJS.Timeout;
  private lateAnswers?: LateAnswerService;
  private terminalDecisionHandler?: (chatId: number, decision: ApprovalDecision, requestType: string, answer?: string) => void;
  // 터미널 스크래핑 기반 승인(Codex, Claude confirm_yn 등)이 지금도 실제로 화면에 떠 있는지 재확인하는 콜백.
  // dismiss()가 "이미 지나간 요청"인지 판단할 때만 쓰고, 결과에 따라 실제 키 입력은 절대 보내지 않는다.
  private terminalLiveCheckHandler?: (chatId: number, requestType: string) => boolean;
  private planReviewReader?: (chatId: number) => PlanReview | null;
  private promptReader?: (chatId: number) => TerminalPrompt | null;
  private resolvedHandler?: (chatId: number) => void;
  // 방금 옮기도록 허용한 폴더. 기록을 읽어 채팅의 작업 폴더가 바뀔 때까지 다시 묻지 않는다.
  private readonly movingTo = new Map<number, { folders: string[]; until: number }>();
  private worktreeFinder?: (chatId: number, folder: string) => Promise<string | null>;
  private moveHandler?: (chatId: number, folder: string, user: AuthUser) => Promise<unknown>;

  constructor(
    private readonly config: AppConfig,
    private readonly database: AppDatabase,
    private readonly realtime: RealtimeHub,
    private readonly notifications: Notifier,
  ) {
    // 서버가 꺼지면서 답을 들을 곳을 잃은 카드. 훅이 다시 물어 오지 않으면 닫는다.
    const lost = database.prepare(`SELECT id FROM approvals WHERE status = 'pending'
      AND (request_type LIKE 'app_server_%' OR request_type = 'permission' AND CASE WHEN json_valid(request_payload) THEN json_extract(request_payload, '$.tool_name') END IS NOT NULL)`).all() as Array<{ id: string }>;
    for (const { id } of lost) this.waiting.set(id, { waiters: [], reminded: false, goneAt: Date.now() });
    this.watchWaits();
  }

  // 답이 늦은 요청을 채팅이 다시 묻게 하는 곳을 연결한다(#432).
  setLateAnswers(service: LateAnswerService): void { this.lateAnswers = service; }

  // Codex PTY 승인 결정을 전달할 콜백을 등록한다.
  setTerminalDecisionHandler(handler: (chatId: number, decision: ApprovalDecision, requestType: string, answer?: string) => void): void {
    this.terminalDecisionHandler = handler;
  }

  // 터미널 승인이 지금도 실제로 살아있는지 재확인하는 콜백을 등록한다. readPlan은 지금 떠 있는 계획을
  // 읽어, 카드의 계획과 달라졌는지 확인하는 데 쓴다(#116).
  // readPrompt는 카드와 다른 요청에 답이 가지 않게 지금 화면의 요청을 읽는 데 쓴다.
  setTerminalLiveCheckHandler(handler: (chatId: number, requestType: string) => boolean, readPlan?: (chatId: number) => PlanReview | null, readPrompt?: (chatId: number) => TerminalPrompt | null): void {
    this.terminalLiveCheckHandler = handler;
    this.promptReader = readPrompt;
    this.planReviewReader = readPlan;
  }

  // 승인이 어떻게든 끝난 뒤에 부를 곳을 잇는다. 승인이 떠 있어 미뤄 둔 글을 보내는 데 쓴다(#449).
  setResolvedHandler(handler: (chatId: number) => void): void { this.resolvedHandler = handler; }

  // 같은 저장소의 다른 worktree를 찾고, 승인하면서 채팅을 그곳으로 옮기는 콜백을 등록한다(#267).
  setWorktreeHandlers(find: (chatId: number, folder: string) => Promise<string | null>, move: (chatId: number, folder: string, user: AuthUser) => Promise<unknown>): void {
    this.worktreeFinder = find;
    this.moveHandler = move;
  }

  // 작업 폴더 밖을 건드리는 도구 호출을 자동 승인과 상관없이 사용자에게 묻는다(#268). 네 공급자의 훅이 답을 기다린다.
  async handleOutsideAccess(provider: Provider, chatId: number, input: OutsideRequest, hook: HookCall = {}): Promise<{ decision?: "allow" | "deny"; reason?: string; expired?: true }> {
    if (!readCliPromptSettings(this.database).askOutside) return {};
    const chat = this.database.prepare(`SELECT COALESCE(c.worktree_path, p.path) AS workspace, p.path AS project, p.id AS projectId, c.preset_config_json AS profile, c.allow_outside AS allowOutside FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND c.provider = ?`)
      .get(chatId, provider) as { workspace: string; project: string; projectId: number; profile: string | null; allowOutside: number } | undefined;
    if (!chat) return { decision: "deny", reason: "연결된 웹 채팅을 찾지 못했습니다." };
    // 폴더 접근을 모두 허용했어도 채팅의 작업 폴더를 옮기는 것은 따로 묻는다(#303).
    const moving = MOVE_TOOLS.has(String(input.tool_name));
    if (chat.allowOutside && !moving) return {};
    const reported = Array.isArray(input.outside) ? input.outside.filter((item): item is string => typeof item === "string" && path.isAbsolute(item)) : [];
    // 첨부 파일은 프로젝트 폴더에도 저장하므로 이 채팅의 첨부는 묻지 않는다.
    const outside = this.notAllowed(chatId, reported, [chat.workspace, path.join(chat.project, ".web-agent-manager-uploads", String(chatId)),
      ...this.grantedFolders(chatId, chat)]);
    if (!outside.length) return {};
    const folders = moving ? [null] : [...new Set(outside.map((target) => rememberedFolder(target)))];
    const worktree = moving ? null : await this.worktreeFinder?.(chatId, outside[0]).catch(() => null) ?? null;
    const payload = {
      tool_name: input.tool_name || phrase("이름 없는 도구"),
      tool_input: input.tool_input,
      outside,
      ...(moving ? { moving: true } : {}),
      // 하나라도 계속 허용할 수 없으면 버튼을 보여주지 않는다.
      folders: folders.every(Boolean) ? folders : [],
      ...(worktree ? { worktree } : {}),
      summary: `${moving ? "작업 폴더를 옮깁니다." : "작업 폴더 밖의 파일에 접근합니다."}\n${outside.join("\n")}`,
    };
    const reply = await this.awaitHookDecision(provider, chatId, payload, hook, true);
    if (reply.decision === "accept" || reply.decision === "acceptForSession") {
      if (moving) this.movingTo.set(chatId, { folders: outside, until: Date.now() + MOVE_GRACE_MS });
      return { decision: "allow" };
    }
    const declined = "사용자가 작업 폴더 밖의 접근을 거부했습니다. 다른 방법으로 우회하지 말고 작업 폴더 안에서 진행하거나 사용자에게 물어보세요.";
    return { decision: "deny", reason: refusal(reply, declined, declined), ...(reply.decision === "expired" ? { expired: true as const } : {}) };
  }

  // 이미 허락된 폴더: 공용 기억, 권한 프로필의 추가 쓰기 폴더, 토론 참가자가 검토할 원본 채팅의 작업 폴더.
  private grantedFolders(chatId: number, chat: { workspace: string; projectId: number; profile: string | null }): string[] {
    let profile: string[] = [];
    try { profile = projectProfileLaunch(chat.profile, chat.workspace)?.additionalWritePaths ?? []; } catch { /* 읽지 못한 프로필은 허락으로 치지 않는다. */ }
    const discussed = this.database.prepare(`SELECT s.worktree_path AS path FROM discussion_participants dp JOIN discussions d ON d.id = dp.discussion_id
      JOIN chats s ON s.id = d.source_chat_id WHERE dp.chat_id = ?`).all(chatId) as Array<{ path: string | null }>;
    return [path.join(this.config.dataDir, "shared-memory", String(chat.projectId)), ...profile, ...discussed.flatMap((row) => row.path ?? [])];
  }

  // 작업 폴더와 이 채팅에서 계속 허용한 폴더에 들지 않는 위치만 남긴다.
  private notAllowed(chatId: number, targets: string[], roots: string[] = []): string[] {
    const allowed = (this.database.prepare("SELECT path FROM chat_allowed_folders WHERE chat_id = ?").all(chatId) as Array<{ path: string }>).map((row) => row.path);
    const moving = this.movingTo.get(chatId);
    const folders = [...roots, ...allowed, ...(moving && moving.until > Date.now() ? moving.folders : [])].map(realTarget);
    return targets.filter((target) => !folders.some((folder) => isWithin(folder, target)));
  }

  // 카드에서 고른 폴더를 이 채팅에서 계속 허용하고, 이제 물을 필요가 없어진 다른 카드도 함께 허용한다.
  private rememberFolders(id: string, userId: number): void {
    const row = this.database.prepare("SELECT chat_id, request_payload FROM approvals WHERE id = ?").get(id) as { chat_id: number; request_payload: string };
    const save = this.database.prepare("INSERT OR IGNORE INTO chat_allowed_folders(chat_id, path) VALUES (?, ?)");
    for (const folder of (JSON.parse(row.request_payload) as { folders?: string[] }).folders ?? []) save.run(row.chat_id, folder);
    const waiting = this.database.prepare("SELECT id, request_payload FROM approvals WHERE chat_id = ? AND status = 'pending' AND id <> ?").all(row.chat_id, id) as Array<{ id: string; request_payload: string }>;
    for (const other of waiting) {
      const { outside } = JSON.parse(other.request_payload) as { outside?: string[] };
      if (outside?.length && !this.notAllowed(row.chat_id, outside).length) this.finalizeApproval(other.id, "accept", userId, undefined, true);
    }
  }

  // 터미널에서 감지한 공급자별 승인·선택 요청을 중복 없이 생성한다. notify=false면 웹·Slack에 알리지
  // 않는다 — rate_limit_options처럼 사람이 볼 새도 없이 곧바로 자동 처리되는 화면까지 "승인 필요"
  // 알림을 띄우면, 실제로는 할 일이 없는데도 알림이 와서 혼란스럽다(session-manager.ts 참고).
  createTerminalApproval(chatId: number, provider: Provider, summary: string, requestType = "terminal_approval", notify = true, extraPayload?: Record<string, unknown>): string {
    const existing = this.database.prepare("SELECT id, request_type, request_payload FROM approvals WHERE chat_id = ? AND status = 'pending'")
      .get(chatId) as { id: string; request_type: string; request_payload: string } | undefined;
    if (existing) {
      const same = requestType === "plan_sidebar_review" && existing.request_type === requestType
        ? cardPlan(existing.request_payload) === extraPayload?.plan : samePrompt(existing, { requestType, summary });
      // 훅이 답을 기다리는 요청은 화면이 아니라 훅으로 답하므로 그대로 둔다.
      if (same || this.waiting.get(existing.id)?.waiters.length) return existing.id;
      // 옛 카드가 보여준 요청은 끝났고 새 요청이 떠 있으므로, 키를 보내지 않고 옛 카드만 닫는다(#116).
      this.closeWithoutInput(existing.id, chatId, null);
    }
    const push = !existing || !sameEnding(existing, { requestType, summary });
    const id = crypto.randomUUID();
    const payload = extraPayload ? { summary, ...extraPayload } : { summary };
    this.database.prepare(`
      INSERT INTO approvals(id, chat_id, provider, request_type, request_payload)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, chatId, provider, requestType, JSON.stringify(payload));
    if (notify) this.publish(id, chatId, provider, requestType, payload, push);
    return id;
  }

  // Claude PermissionRequest 훅을 웹 승인으로 전환하고 결과를 기다린다. 같은 tool 호출이 네트워크
  // 순간 오류 등으로 재시도되면 CLI가 hook을 다시 호출하는데, 그때마다 새 승인을 만들면 사람이 볼
  // 카드가 중복으로 뜨고(실제로 겪음) 어느 쪽에 답해야 실제로 진행되는지 헷갈린다. 같은 채팅에 같은
  // tool_name+tool_input의 pending 요청이 이미 있으면 새로 만들지 않고 그 요청에 합류한다.
  async handleClaudeHook(input: ClaudeHookRequest, chatId: number, hook: HookCall = {}): Promise<Record<string, unknown>> {
    if (!this.isChatOf("claude", chatId)) return this.denyClaude("연결된 웹 채팅을 찾지 못했습니다.", false);
    const reply = await this.awaitHookDecision("claude", chatId, input, hook);
    if (reply.decision === "accept") return this.allowClaude();
    if (reply.decision === "acceptForSession") return this.allowClaudeForSession(input.permission_suggestions);
    // AskUserQuestion처럼 실제 선택·답변이 필요한 도구는 decline의 message에 그 답을 그대로 실어
    // 보내면, 터미널 조작 없이도 Claude가 자연어 피드백으로 읽고 답변받은 것처럼 이어갈 수 있다.
    return this.denyClaude(refusal(reply), reply.decision === "cancel");
  }

  // Codex PermissionRequest 훅을 웹 승인으로 전환한다(#95). Codex 출력은 allow/deny뿐이라 세션 허용도
  // 1회 허용으로 보낸다(웹 카드도 Codex에는 세션 허용 버튼을 두지 않는다). 채팅을 못 찾으면 거부하지 않고
  // 결정 없이 돌려줘 Codex 기본 승인 화면(기존 화면 감지 경로)으로 넘어가게 한다.
  async handleCodexHook(input: ClaudeHookRequest, chatId: number, hook: HookCall = {}): Promise<Record<string, unknown>> {
    if (!this.isChatOf("codex", chatId)) return {};
    const reply = await this.awaitHookDecision("codex", chatId, input, hook);
    const behavior = reply.decision === "accept" || reply.decision === "acceptForSession" ? { behavior: "allow" } : { behavior: "deny", message: refusal(reply) };
    return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: behavior } };
  }

  // app-server가 보낸 구조화 승인 요청을 기존 웹 승인 원장·결정 API에 연결한다. 훅 승인과 같이 실행할 내용을
  // 카드에 보여주고, 내용을 받지 못한 요청은 허용할 수 없게 표시한다. app-server는 답을 시간 없이 기다리고,
  // 답에 까닭을 적을 칸이 없어 시간이 지난 것과 거부를 가를 수 없으므로 시간을 두지 않는다(#432).
  async awaitCodexAppServerDecision(request: CodexStructuredApprovalRequest): Promise<CodexStructuredApprovalDecision> {
    const chat = this.database.prepare(`
      SELECT id FROM chats WHERE id = ? AND provider = 'codex' AND provider_session_id = ?
    `).get(request.chatId, request.threadId) as { id: number } | undefined;
    if (!chat) throw new TextError("Codex 구조화 승인 요청의 채팅을 찾을 수 없습니다.");
    const requestType = `app_server_${request.requestType}`;
    const payload = JSON.stringify({
      requestId: String(request.requestId),
      threadId: request.threadId,
      turnId: request.turnId,
      itemId: request.itemId,
      availableDecisions: request.availableDecisions,
      ...(request.detail ? { detail: request.detail } : { incomplete: true }),
    });
    const { id, created } = this.openCard(request.chatId, "codex", requestType, payload);
    if (created) {
      if (!request.manualOnly && request.availableDecisions.includes("accept") && (request.requestType === "command_execution" || request.requestType === "file_change")
        && readCliPromptSettings(this.database).autoApprove) {
        this.finalizeApproval(id, "accept", null, undefined, false);
        return "accept";
      }
      this.publish(id, request.chatId, "codex", requestType, { summary: request.requestType });
    }
    const { decision } = await this.waitFor(id, null);
    return decision === "expired" ? "decline" : decision;
  }

  // Codex app-server의 item/tool/requestUserInput 질문을 웹 질문 카드로 연결하고 공식 응답 형식으로 돌려준다.
  async awaitCodexUserInput(request: CodexStructuredUserInputRequest): Promise<CodexStructuredUserInputResponse> {
    const chat = this.database.prepare(`
      SELECT id FROM chats WHERE id = ? AND provider = 'codex' AND provider_session_id = ?
    `).get(request.chatId, request.threadId) as { id: number } | undefined;
    if (!chat) throw new TextError("Codex 구조화 질문 요청의 채팅을 찾을 수 없습니다.");
    const requestType = "app_server_user_input";
    const summary = request.questions.map((q) => q.header ? `[${q.header}] ${q.question}` : q.question).join("\n");
    const payloadObj = {
      requestId: String(request.requestId),
      threadId: request.threadId,
      turnId: request.turnId,
      itemId: request.itemId,
      questions: request.questions,
      summary,
    };
    const payload = JSON.stringify(payloadObj);
    const { id, created } = this.openCard(request.chatId, "codex", requestType, payload);
    if (created) this.publish(id, request.chatId, "codex", requestType, payloadObj);
    const parseAnswers = ({ decision, answer: rawAnswer }: Reply): CodexStructuredUserInputResponse => {
      if (decision !== "accept" && decision !== "acceptForSession") return { answers: {} };
      if (!rawAnswer) return { answers: {} };
      try {
        const parsed = JSON.parse(rawAnswer) as { answers?: Record<string, string[] | { answers?: string[] }> };
        if (parsed && typeof parsed === "object" && parsed.answers && typeof parsed.answers === "object") {
          const out: Record<string, { answers: string[] }> = {};
          for (const [questionId, value] of Object.entries(parsed.answers)) {
            if (Array.isArray(value)) {
              out[questionId] = { answers: value.map((item) => String(item)).filter(Boolean) };
            } else if (value && typeof value === "object" && Array.isArray(value.answers)) {
              out[questionId] = { answers: value.answers.map((item) => String(item)).filter(Boolean) };
            }
          }
          return { answers: out };
        }
      } catch {
        // 평문 답변 폴백: 첫 질문에 매핑
        if (request.questions[0]?.id) {
          return { answers: { [request.questions[0].id]: { answers: [rawAnswer] } } };
        }
      }
      return { answers: {} };
    };
    return parseAnswers(await this.waitFor(id, null));
  }

  // 훅 승인 요청을 저장·알리고 사람의 결정을 기다린다. 같은 tool 호출의 재시도는 기존 요청에 합류한다.
  private async awaitHookDecision(provider: Provider, chatId: number, input: ClaudeHookRequest, hook: HookCall, alwaysAsk = false): Promise<Reply> {
    const { id, created } = this.openCard(chatId, provider, "permission", JSON.stringify(input), hook.startedAt);
    if (created) {
      if (!alwaysAsk && isExecutionPermission(input) && readCliPromptSettings(this.database).autoApprove) {
        this.finalizeApproval(id, "accept", null, undefined, false);
        return { decision: "accept" };
      }
      this.publish(id, chatId, provider, "permission", input);
    }
    return this.waitFor(id, hook);
  }

  // 같은 요청의 카드가 떠 있으면 그 카드를, 없으면 새로 만들어 돌려준다. startedAt은 물어 온 훅이 시작한 때다.
  private openCard(chatId: number, provider: Provider, requestType: string, payload: string, startedAt?: number): { id: string; created: boolean } {
    const open = this.database.prepare(`
      SELECT id, created_at FROM approvals WHERE chat_id = ? AND provider = ? AND request_type = ? AND status = 'pending' AND request_payload = ?
    `).get(chatId, provider, requestType, payload) as { id: string; created_at: string } | undefined;
    if (open) {
      // 답을 들을 곳을 잃은 카드는 그 카드를 띄운 훅이 다시 물어 온 것일 때만 이어 쓴다. 뒤에 새로 물은 것이면 새 카드로 다시 알린다.
      const again = this.waiting.get(open.id)?.waiters.length || !startedAt || startedAt <= Date.parse(`${open.created_at.replace(" ", "T")}Z`) + 1_000;
      if (again) return { id: open.id, created: false };
      this.closeWithoutInput(open.id, chatId, null);
    }
    const id = crypto.randomUUID();
    this.database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES (?, ?, ?, ?, ?)").run(id, chatId, provider, requestType, payload);
    return { id, created: true };
  }

  // 카드의 답을 기다린다. 훅이면 정한 시간이나 훅의 한도까지만, 훅이 아니면(null) 답할 때까지 기다린다.
  private waitFor(id: string, hook: HookCall | null): Promise<Reply> {
    return new Promise((resolve) => {
      const waiter: Waiter = { resolve, startedAt: hook && (hook.startedAt ?? Date.now()), limit: (hook?.deadline ?? Infinity) - HOOK_MARGIN_MS };
      const wait = this.waiting.get(id) ?? { waiters: [], reminded: false, goneAt: 0 };
      this.waiting.set(id, wait);
      wait.waiters.push(waiter);
      // 사용자가 CLI에서 멈추거나 직접 답하면 훅이 먼저 끝난다. 그대로 두면 지나간 카드가 대기열을 막는다.
      const leave = (): void => { wait.waiters = wait.waiters.filter((item) => item !== waiter); wait.goneAt = Date.now(); };
      if (hook?.signal?.aborted) leave(); else hook?.signal?.addEventListener("abort", leave, { once: true });
      this.watchWaits();
    });
  }

  // 이 카드를 언제까지 기다리는지 계산한다. 시간을 두지 않는 카드는 Infinity다.
  private deadline(wait: Wait): number {
    const limit = readCliPromptSettings(this.database).approvalWaitMinutes * 60_000;
    return Math.min(...wait.waiters.map((item) => item.startedAt === null ? Infinity : Math.min(item.startedAt + limit, item.limit)));
  }

  // 기다리는 카드가 있는 동안 주기적으로 살펴본다. 카드마다 타이머를 두지 않아 컴퓨터가 잠들었다 깨거나 설정을 바꿔도 맞다.
  private watchWaits(): void {
    if (this.watching || !this.waiting.size) return;
    this.watching = setInterval(() => {
      // 서버가 꺼지며 DB를 닫은 뒤에는 볼 것이 없다.
      const ids = this.database.open ? [...this.waiting.keys()] : [];
      for (const id of ids) {
        try { this.checkWait(id); } catch (error) { log.warn("approval_wait_check_failed", { id, error: error instanceof Error ? error.message : String(error) }); }
      }
      if (!ids.length) { clearInterval(this.watching); this.watching = undefined; }
    }, CHECK_WAITS_MS);
    this.watching.unref();
  }

  // 시간이 다 된 카드는 답 없음으로 끝내고, 얼마 남지 않았으면 한 번 더 알린다. 들을 곳이 없어진 카드는 닫는다.
  private checkWait(id: string): void {
    const wait = this.waiting.get(id)!;
    const now = Date.now();
    if (!wait.waiters.length) {
      if (now - wait.goneAt < GONE_GRACE_MS) return;
      const card = this.database.prepare("SELECT chat_id FROM approvals WHERE id = ? AND status = 'pending'").get(id) as { chat_id: number } | undefined;
      if (card) this.closeWithoutInput(id, card.chat_id, null); else this.waiting.delete(id);
      return;
    }
    const deadline = this.deadline(wait);
    if (now >= deadline) { this.finalizeApproval(id, "expired", null, undefined, false); return; }
    const startedAt = Math.min(...wait.waiters.map((item) => item.startedAt ?? Infinity));
    if (wait.reminded || now < deadline - Math.min(REMIND_BEFORE_MS, (deadline - startedAt) / 2)) return;
    wait.reminded = true;
    const card = this.database.prepare("SELECT chat_id, provider, request_type, request_payload FROM approvals WHERE id = ? AND status = 'pending'").get(id) as { chat_id: number; provider: string; request_type: string; request_payload: string } | undefined;
    if (card) this.announce(id, card.chat_id, card.provider, card.request_type, JSON.parse(card.request_payload), Math.max(1, Math.round((deadline - now) / 60_000)));
  }

  // 카드에 함께 보여줄 것: 언제까지 기다리는지, 시간이 지난 요청이면 다시 물을 수 있는지.
  progress(card: { id: string; chat_id: number; status: string; resolved_at: string | null }): { expires_at?: string; late_state?: LateState } {
    if (card.status === "expired") return { late_state: this.lateAnswers?.state(this.lateRequest(card)) ?? "closed" };
    const wait = card.status === "pending" ? this.waiting.get(card.id) : undefined;
    const deadline = wait ? this.deadline(wait) : Infinity;
    return Number.isFinite(deadline) ? { expires_at: new Date(deadline).toISOString() } : {};
  }

  // 시간이 지나 실행하지 않은 요청을 채팅이 다시 묻게 한다(#432). 옛 요청을 허용하는 것이 아니다.
  askAgain(id: string, user: AuthUser): void {
    assertAdmin(user);
    const card = this.database.prepare("SELECT id, chat_id, request_payload, resolved_at FROM approvals WHERE id = ? AND status = 'expired'").get(id) as { id: string; chat_id: number; request_payload: string; resolved_at: string } | undefined;
    if (!card || !this.lateAnswers) throw new TextError("답을 기다리는 시간이 지난 요청이 아닙니다.");
    const tool = String((JSON.parse(card.request_payload) as { tool_name?: unknown }).tool_name ?? "").replace(/\s+/g, " ").slice(0, 80);
    this.lateAnswers.continueChat(this.lateRequest(card), `[WAM] 앞에서 사용자에게 물은 요청(${tool})은 제때 답을 받지 못해 실행하지 않았습니다. 사용자가 돌아와 다시 물어 달라고 했습니다. 이 글은 허용이 아닙니다. 그 사이 달라진 것이 없는지 먼저 보고, 아직 필요하면 같은 요청을 다시 해서 사용자의 답을 기다리세요. 필요 없어졌으면 그 까닭을 알려 주세요.`);
  }

  // 시간이 지난 카드를 늦은 답 서비스가 쓰는 모양으로 바꾼다.
  private lateRequest(card: { id: string; chat_id: number; resolved_at: string | null }): LateRequest {
    return { kind: "approval", id: card.id, chatId: card.chat_id, since: card.resolved_at! };
  }

  // 인증된 사용자의 승인 결정을 저장하고 대기 중인 공급자에 전달한다.
  decide(id: string, decision: ApprovalDecision, user: AuthUser, answer?: string): void {
    assertAdmin(user);
    this.assertHeard(id);
    if (decision === "accept" || decision === "acceptForSession") this.assertComplete(id);
    this.assertPlanUnchanged(id);
    this.assertPromptUnchanged(id);
    if (!this.finalizeApproval(id, decision, user.id, answer, true)) throw new TextError("처리 가능한 승인 요청이 아닙니다.");
    // 질문에 글로 답한 것도 사용자가 말한 것이라 멈춘 휴대폰 조작을 이어서 한다(#372).
    if (answer) this.database.prepare("UPDATE chats SET user_wrote_at = MAX(user_wrote_at, ?) WHERE id = (SELECT chat_id FROM approvals WHERE id = ?)").run(Date.now(), id);
    if (decision === "acceptForSession") this.rememberFolders(id, user.id);
  }

  // 폴더 밖 접근을 허용하면서 채팅도 그 worktree로 옮긴다(#267).
  async acceptAndMove(id: string, user: AuthUser): Promise<unknown> {
    const row = this.database.prepare("SELECT chat_id, request_payload FROM approvals WHERE id = ? AND status = 'pending'").get(id) as { chat_id: number; request_payload: string } | undefined;
    const worktree = row && (JSON.parse(row.request_payload) as { worktree?: string }).worktree;
    if (!row || !worktree || !this.moveHandler) throw new TextError("이 요청에서는 채팅을 옮길 수 없습니다.");
    this.decide(id, "acceptForSession", user);
    return this.moveHandler(row.chat_id, worktree, user);
  }

  // 카드의 접근을 허용하고, 이 채팅은 앞으로 어느 폴더든 묻지 않게 한다(#293).
  acceptAllFolders(id: string, user: AuthUser): void {
    const row = this.database.prepare("SELECT chat_id, request_payload FROM approvals WHERE id = ? AND status = 'pending'").get(id) as { chat_id: number; request_payload: string } | undefined;
    if (!row || !isFolderAccess(row.request_payload)) throw new TextError("작업 폴더 밖 접근 요청이 아닙니다.");
    this.decide(id, "accept", user);
    this.setAllowOutside(row.chat_id, true, user);
  }

  // 이 채팅의 작업 폴더 밖 접근을 모두 허용하거나 다시 묻게 한다(#293). 켜면 기다리던 카드도 함께 허용한다.
  setAllowOutside(chatId: number, enabled: boolean, user: AuthUser): { enabled: boolean } {
    assertAdmin(user);
    if (!this.database.prepare("UPDATE chats SET allow_outside = ? WHERE id = ? AND delete_requested_at IS NULL").run(enabled ? 1 : 0, chatId).changes) throw new TextError("채팅을 찾을 수 없습니다.");
    writeAudit(this.database, user.id, "chat.allow_outside", "chat", chatId, { enabled });
    const waiting = enabled ? this.database.prepare("SELECT id, request_payload FROM approvals WHERE chat_id = ? AND status = 'pending'").all(chatId) as Array<{ id: string; request_payload: string }> : [];
    for (const card of waiting) if (isFolderAccess(card.request_payload)) this.finalizeApproval(card.id, "accept", user.id, undefined, true);
    return { enabled };
  }

  // 늦은 답이나 들을 곳이 없는 답은 받지 않는다. 받으면 실행되지 않은 일을 허용한 것으로 알게 된다(#432).
  private assertHeard(id: string): void {
    if (this.database.prepare("SELECT 1 FROM approvals WHERE id = ? AND status = 'expired'").get(id)) throw new TextError("답을 기다리는 시간이 지나 실행하지 않은 요청입니다. 이어서 하려면 다시 묻기를 눌러 주세요.", {}, 409);
    if (this.waiting.get(id)?.waiters.length === 0) throw new TextError("요청을 보낸 쪽과 연결이 끊겨 답을 전할 수 없습니다. 다시 물어 오면 그때 답해 주세요.", {}, 409);
  }

  // 일부만 보여준 요청은 내용을 모르고 허용하는 셈이라 받지 않는다.
  private assertComplete(id: string): void {
    const row = this.database.prepare("SELECT request_payload FROM approvals WHERE id = ? AND status = 'pending'").get(id) as { request_payload: string } | undefined;
    if (row && (JSON.parse(row.request_payload) as { incomplete?: boolean }).incomplete) throw new TextError("요청 전체를 읽지 못해 여기서 허용할 수 없습니다. 터미널에서 내용을 확인하고 답해 주세요.");
  }

  // 카드를 만든 뒤 계획이 바뀌었으면 결정을 전달하지 않고, 새 계획 카드로 바꿔 다시 확인하게 한다(#116).
  private assertPlanUnchanged(id: string): void {
    const approval = this.database.prepare("SELECT chat_id, provider, request_payload FROM approvals WHERE id = ? AND status = 'pending' AND request_type = 'plan_sidebar_review'")
      .get(id) as { chat_id: number; provider: Provider; request_payload: string } | undefined;
    const current = approval && this.planReviewReader?.(approval.chat_id);
    if (!approval || !current || current.plan === cardPlan(approval.request_payload)) return;
    this.createTerminalApproval(approval.chat_id, approval.provider, current.summary, "plan_sidebar_review", true, { plan: current.plan, title: current.title });
    throw new TextError("계획이 바뀌어 이 카드로는 답할 수 없습니다. 새로 뜬 카드에서 바뀐 계획을 확인해 주세요.");
  }

  // 카드를 만든 뒤 화면에 다른 요청이 떴으면 그 요청에 답이 가지 않게 막고, 새 카드로 다시 확인하게 한다.
  private assertPromptUnchanged(id: string): void {
    if (this.waiting.has(id)) return;
    const approval = this.database.prepare("SELECT chat_id, provider, request_type, request_payload FROM approvals WHERE id = ? AND status = 'pending' AND request_type != 'plan_sidebar_review'")
      .get(id) as { chat_id: number; provider: Provider; request_type: string; request_payload: string } | undefined;
    const prompt = approval && this.promptReader?.(approval.chat_id);
    if (!approval || !prompt || samePrompt(approval, prompt)) return;
    this.createTerminalApproval(approval.chat_id, approval.provider, prompt.summary, prompt.requestType, true, prompt.payload);
    throw new PromptChangedError("화면의 요청이 바뀌어 이 카드로는 답할 수 없습니다. 새로 뜬 카드를 확인해 주세요.");
  }

  // 시스템 결정을 기록한다. 화면 확인 직후 이미 키를 보낸 경우에는 중복 전송하지 않는다.
  autoResolve(id: string, decision: ApprovalDecision, notifyTerminal = true): void {
    this.finalizeApproval(id, decision, null, undefined, notifyTerminal);
  }

  // "닫기": 이미 지나간 요청이면 AI 쪽을 전혀 건드리지 않고 웹 목록에서만 정리한다. 반대로 AI가 지금
  // 실제로 이 요청의 응답을 기다리는 중이면(훅이 대기 중이거나 터미널에 프롬프트가 떠 있으면) 조용히
  // 목록에서만 지우지 않고 "거부" 결정으로 전달해 즉시 풀어준다.
  // 예전에는 이 경우 에러를 던져 닫기를 막았는데, AskUserQuestion처럼 답변 전송과 닫기밖에 없는 카드에서는
  // 사용자가 답을 하지 않으려 할 때 빠져나갈 방법이 아예 없어 훅이 시간이 다 될 때까지 갇혔다(실제로 겪음).
  // "취소"(cancel)가 아니라 "거부"(decline)를 쓰는 것이 중요하다 — cancel은 훅에 interrupt=true로 나가
  // 진행 중인 턴 자체를 중단시키고 터미널에는 Esc를 보내므로, 질문 하나를 닫았을 뿐인데 작업 전체가
  // 취소돼버린다. decline은 그 요청만 거부하고 작업은 이어가게 한다.
  // 터미널 승인의 키 입력은 terminalLiveCheckHandler가 지금 화면에 그 프롬프트가 실제로 떠 있다고
  // 확인한 경우에만 나간다(이미 지나간 화면에는 아무 키도 보내지 않는다).
  dismiss(id: string, user: AuthUser): void {
    assertAdmin(user);
    const approval = this.database.prepare(`
      SELECT a.chat_id, a.provider, a.request_type, a.request_payload, a.status, c.busy,
        CASE WHEN julianday(c.updated_at) > julianday(a.created_at) THEN 1 ELSE 0 END AS chat_progressed
      FROM approvals a JOIN chats c ON c.id = a.chat_id
      WHERE a.id = ?
    `).get(id) as {
      chat_id: number;
      provider: Provider;
      request_type: string;
      request_payload: string;
      status: string;
      busy: number;
      chat_progressed: number;
    } | undefined;
    // 시간이 지난 카드는 더 전할 곳이 없으므로 목록에서만 지운다.
    if (approval?.status === "expired") { this.closeWithoutInput(id, approval.chat_id, user.id); return; }
    if (!approval || approval.status !== "pending") throw new TextError("처리 가능한 승인 요청이 아닙니다.");
    // PermissionRequest 훅(Claude·Codex)은 공급자 고유 훅 경로라 어댑터 TUI 추상화 대상이 아니다.
    // 요청 이후 기록이 갱신되고 busy까지 내려간 경우만 연결 유실 잔여 상태로 본다. 훅 생성 직후 기록
    // 동기화 전의 짧은 busy=0 구간에서는 새 요청을 실수로 닫지 않는다.
    const isHookLive = (approval.request_type === "permission" || approval.request_type.startsWith("app_server_"))
      && this.waiting.has(id) && (approval.busy === 1 || approval.chat_progressed === 0);
    const isTerminalLive = approval.request_type !== "permission" && (this.terminalLiveCheckHandler?.(approval.chat_id, approval.request_type) ?? false);
    // 같은 종류의 다른 요청이 떠 있으면 그 요청을 거부하지 않고 지나간 카드만 닫는다.
    const prompt = isTerminalLive && approval.request_type !== "plan_sidebar_review" ? this.promptReader?.(approval.chat_id) : null;
    if (isHookLive || (isTerminalLive && (!prompt || samePrompt(approval, prompt)))) {
      if (approval.request_type === "plan_sidebar_review") {
        // 플랜 사이드바 닫기는 Esc로 사이드바만 닫고 채팅 프롬프트에 불필요한 거절 문구를 입력하지 않는다.
        this.finalizeApproval(id, "cancel", user.id, undefined, true);
        return;
      }
      this.finalizeApproval(id, "decline", user.id, "사용자가 이 요청을 닫았습니다.", true);
      return;
    }
    this.closeWithoutInput(id, approval.chat_id, user.id);
  }

  // 터미널에 아무 키도 보내지 않고 카드만 닫는다. 기다리던 훅이 있으면 거부로 끝낸다.
  private closeWithoutInput(id: string, chatId: number, decidedBy: number | null): void {
    this.database.prepare(`
      UPDATE approvals SET status = 'dismissed', decision = 'dismiss', decided_by = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(decidedBy, id);
    this.release(id, { decision: "decline", answer: "이미 완료되어 닫힌 요청입니다." });
    this.realtime.broadcast("approval_resolved", { id, decision: "dismiss", chatId });
    this.resolvedHandler?.(chatId);
  }

  // Claude 턴 종료가 확인된 채팅의 남은 PermissionRequest 훅만 공급자 입력 없이 정리한다.
  closeCompletedClaudeApprovals(chatId: number, message: string): void {
    const rows = this.database.prepare(`
      SELECT id FROM approvals
      WHERE chat_id = ? AND provider = 'claude' AND request_type = 'permission' AND status = 'pending'
        AND COALESCE(json_extract(request_payload, '$.tool_name'), '') <> ?
    `).all(chatId, MOVE_CHAT_TOOL) as { id: string }[];
    for (const row of rows) this.finalizeApproval(row.id, "decline", null, message, false);
  }

  // 터미널·프로세스가 사라진 채팅에 남은 pending 승인을 전부 정리한다. 그대로 두면 대상이 없어진 요청이
  // 승인 목록에 계속 남아 사용자가 매번 지나간 요청을 걸러봐야 하는 문제가 있었다. kind를 주면 그 이름으로 시작하는 유형만 정리한다.
  closeChatApprovals(chatId: number, message: string, kind = ""): void {
    const rows = this.database.prepare("SELECT id FROM approvals WHERE chat_id = ? AND status = 'pending' AND substr(request_type, 1, length(?)) = ?").all(chatId, kind, kind) as { id: string }[];
    for (const row of rows) this.finalizeApproval(row.id, "decline", null, message, false);
  }

  // 이 카드를 기다리던 곳에 모두 답하고 대기 목록에서 뺀다. 기다리던 곳이 있었는지 돌려준다.
  private release(id: string, reply: Reply): boolean {
    const wait = this.waiting.get(id);
    this.waiting.delete(id);
    // 재시도로 합류한 대기자가 있으면 전부 같은 결정으로 응답해야, 그중 어느 훅 HTTP 호출도 응답 없이 매달려 있지 않는다.
    for (const waiter of wait?.waiters ?? []) waiter.resolve(reply);
    return Boolean(wait);
  }

  // 승인 요청을 실제로 종료 처리하는 단일 경로. decide()·기다리는 시간이 지난 것·프로세스 종료 정리가 모두 여기를
  // 거치게 해, DB 갱신·훅 대기 해제·터미널 키 입력·웹 알림이 어디서 호출되든 항상 같이 일어나게 한다.
  // notifyTerminal=false면 터미널에 실제로 키를 보내지 않는다(프로세스가 이미 사라진 경우 등).
  private finalizeApproval(id: string, decision: ApprovalOutcome, decidedBy: number | null, answer: string | undefined, notifyTerminal: boolean): boolean {
    const approval = this.database.prepare("SELECT chat_id, provider, request_type, status FROM approvals WHERE id = ?").get(id) as {
      chat_id: number;
      provider: Provider;
      request_type: string;
      status: string;
    } | undefined;
    if (!approval || approval.status !== "pending") return false;
    this.database.prepare(`
      UPDATE approvals SET status = ?, decision = ?, decided_by = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(decision === "expired" ? "expired" : decision === "accept" || decision === "acceptForSession" ? "accepted" : "declined", decision, decidedBy, id);
    if (decision === "expired") writeAudit(this.database, null, "approval.expire", "approval", id, { chatId: approval.chat_id });
    // PermissionRequest 훅(Claude·Codex)은 공급자 고유 훅 경로라 어댑터 TUI 추상화 대상이 아니다.
    // 훅 대기자가 있으면 키 입력 대신 대기 중인 훅 응답으로 결정을 돌려준다.
    if (!this.release(id, { decision, answer }) && notifyTerminal && decision !== "expired") {
      this.terminalDecisionHandler?.(approval.chat_id, decision, approval.request_type, answer);
    }
    this.realtime.broadcast("approval_resolved", { id, decision, chatId: approval.chat_id });
    this.resolvedHandler?.(approval.chat_id);
    return true;
  }

  // 훅을 보낸 것으로 확인된 채팅이 그 공급자의 채팅인지 본다. 본문의 세션 ID나 폴더로 채팅을 추측하면
  // 다른 채팅에 카드를 띄우고 그 답을 받아 갈 수 있어 쓰지 않는다.
  private isChatOf(provider: "claude" | "codex", chatId: number): boolean {
    return this.database.prepare("SELECT 1 FROM chats WHERE id = ? AND provider = ?").get(chatId, provider) !== undefined;
  }

  // 승인 요청을 웹과 등록된 알림 채널에 알린다.
  private publish(id: string, chatId: number, provider: string, requestType: string, payload: unknown, notify = true): void {
    // payload에는 도구 이름과 인자(경로 등)가 그대로 들어간다. 임시 세션은 HTTP 승인 목록도 빈
    // 배열로 받으므로 이 채널도 같이 닫는다. approval_resolved는 id·decision·chatId뿐이라 제외하지 않는다.
    this.realtime.broadcast("approval_requested", { id, chatId, provider, requestType, payload }, { skipTemporary: true });
    if (notify) this.announce(id, chatId, provider, requestType, payload);
  }

  // 답을 기다리는 요청을 알림 채널에 보낸다. minutesLeft를 주면 곧 시간이 다 된다고 한 번 더 알리는 것이다(#432).
  private announce(id: string, chatId: number, provider: string, requestType: string, payload: unknown, minutesLeft?: number): void {
    const detail = approvalNotificationDetail(requestType, payload);
    // 앱 푸시는 누르면 그 채팅으로 가도록 채팅 번호를 싣고, 작업 완료 푸시와 같은 "#번호 · 제목" 형식을 쓴다(#150).
    const chatTitle = (this.database.prepare("SELECT title FROM chats WHERE id = ?").get(chatId) as { title: string | null } | undefined)?.title;
    // 위임 자식 채팅은 채팅 목록에 없어 앱이 바로 열지 못하므로, 승인 카드가 함께 보이는 부모 채팅으로 이동시킨다.
    const delegationSource = (this.database.prepare(`SELECT source_chat_id AS sourceChatId FROM delegations
      WHERE target_chat_id = ? ORDER BY created_at DESC LIMIT 1`).get(chatId) as { sourceChatId: number } | undefined)?.sourceChatId;
    const push = {
      title: `${minutesLeft ? `권한 요청 ${minutesLeft}분 남음` : "권한 요청"} · #${chatId} · ${chatTitle || "제목 없음"}`,
      body: `${PROVIDER_LABELS[provider] ?? provider}${delegationSource ? ` · 위임(부모 #${delegationSource})` : ""} · ${detail || "승인이 필요합니다."}`,
      chatId: delegationSource ?? chatId,
    };
    void this.notifications.notify(
      `${minutesLeft ? "approval-reminder" : "approval"}:${id}`,
      minutesLeft ? "approval_reminder" : "approval_requested",
      `${minutesLeft ? `권한 요청을 ${minutesLeft}분 뒤까지만 기다립니다. 그때까지 답이 없으면 실행하지 않습니다.` : "권한 승인이 필요합니다."}\n공급자: ${provider}\n채팅 ID: ${chatId}${detail ? `\n요청: ${detail}` : ""}\n${this.config.publicUrl}/?chat=${chatId}`,
      // 전송에 실패해 다시 보낼 때, 그 사이 답한 요청은 알리지 않는다.
      { push, stillNeeded: () => this.database.prepare("SELECT 1 FROM approvals WHERE id = ? AND status = 'pending'").get(id) !== undefined },
    );
  }

  // Claude에 1회 허용 결정을 반환한다.
  private allowClaude(): Record<string, unknown> {
    return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
  }

  // Claude에 현재 세션 범위의 지속 허용 결정을 반환한다.
  private allowClaudeForSession(suggestions: Array<Record<string, unknown>> | undefined): Record<string, unknown> {
    const updatedPermissions = sessionPermissions(suggestions).apply;
    return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedPermissions } } };
  }

  // Claude에 거부 또는 취소 결정을 반환한다.
  private denyClaude(message: string, interrupt: boolean): Record<string, unknown> {
    return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message, interrupt } } };
  }
}
