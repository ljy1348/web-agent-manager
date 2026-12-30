import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type {
  ChatRecord,
  NativeSubagentDetail,
  NativeSubagentMessage,
  NativeSubagentStatus,
  NativeSubagentSummary,
  Provider,
  SwarmBoardMessage,
  SwarmSummary,
  SwarmThreadSummary,
} from "../../shared/types";
import type { ProviderAdapter } from "../providers/provider";
import { currentRolloutFile, isCompressedRollout, plainRolloutPath, readRollout, readRolloutFirstLine, rolloutWrittenAt } from "../providers/codex-rollout-file";
import { canonicalPath, isInsideRoot } from "../core/security";
import { defaultCodexHome } from "./agent-accounts";
import { phrase } from "../../shared/i18n";

interface ResolvedNativeSubagent {
  summary: NativeSubagentSummary;
  transcriptFile: string | null;
  outputFile?: string | null;
  promptText?: string | null;
}

export interface ChatNativeSubagentsResult {
  subagents: NativeSubagentSummary[];
  swarm: SwarmSummary | null;
}

interface CacheEntry {
  expiresAt: number;
  resolved: ResolvedNativeSubagent[];
  swarm: SwarmSummary | null;
}

const CACHE_TTL_MS = 2_500;
const MAX_BOARD_MESSAGES = 80;
const MAX_SUBAGENT_MESSAGES = 300;
const RECENT_WORKING_WINDOW_MS = 2 * 60 * 1000;
// 끝나지 않은 기록을 작업 중으로 볼 한도. 명령 하나가 최대 10분까지 기록 없이 돌 수 있어 그보다 길게 둔다.
const UNFINISHED_WINDOW_MS = 15 * 60 * 1000;
const TAIL_BYTES = 256 * 1024;

// 부모 CLI가 켜져 있는지 확인한다. 뒤에서 도는 작업은 부모가 쉬는 동안에도 계속되므로 busy만으로 판정하지 않는다(#108).
function isChatAlive(chat: ChatRecord): boolean {
  return chat.busy === 1 || chat.status === "running";
}

function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function statIso(file: string): { birthtime: string | null; mtime: string | null; mtimeMs: number } {
  try {
    const stat = fs.statSync(file);
    const mtimeMs = rolloutWrittenAt(file);
    return {
      birthtime: stat.birthtimeMs > 0 ? new Date(stat.birthtimeMs).toISOString() : null,
      mtime: new Date(mtimeMs).toISOString(),
      mtimeMs,
    };
  } catch {
    return { birthtime: null, mtime: null, mtimeMs: 0 };
  }
}

function normalizeIsoTime(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = value.trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function safeInsideRoot(candidate: string | null | undefined, allowedRoot: string | null | undefined): string | null {
  if (!candidate || !allowedRoot) return null;
  try {
    const resolvedRoot = canonicalPath(allowedRoot);
    const resolvedCandidate = canonicalPath(candidate);
    if (!isInsideRoot(resolvedCandidate, resolvedRoot)) return null;
    if (!fs.existsSync(resolvedCandidate)) return null;
    return resolvedCandidate;
  } catch {
    return null;
  }
}

function toMessageItems(messages: Array<{ id: string; role: "user" | "assistant" | "system" | "tool"; kind: string; content: string; createdAt: string }>): NativeSubagentMessage[] {
  const sliced = messages.length > MAX_SUBAGENT_MESSAGES ? messages.slice(-MAX_SUBAGENT_MESSAGES) : messages;
  return sliced.map((message) => ({
    id: message.id,
    role: message.role,
    kind: message.kind,
    content: message.content,
    createdAt: message.createdAt,
  }));
}

// Antigravity 자식 서브에이전트·스웜 워커는 conversation_summaries.db에 cwd가 없거나 USER_INPUT에
// <USER_REQUEST> 태그가 없을 수 있어, 일반 parseHistoryFile이 비었을 때 transcript.jsonl을 직접 읽는다.
function parseAgyTranscriptFallback(file: string): NativeSubagentMessage[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const hiddenTypes = new Set(["EPHEMERAL_MESSAGE", "SYSTEM_MESSAGE", "CONVERSATION_HISTORY", "CHECKPOINT"]);
  const messages: NativeSubagentMessage[] = [];
  raw.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let record: Record<string, unknown>;
    try { record = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    const type = String(record.type ?? "");
    if (hiddenTypes.has(type)) return;
    const id = typeof record.step_index === "number" ? `step-${record.step_index}` : `line-${index}`;
    const createdAt = normalizeIsoTime(record.created_at) ?? new Date().toISOString();
    const rawContent = typeof record.content === "string" ? record.content.trim() : "";
    if (type === "USER_INPUT") {
      const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(rawContent);
      const text = (match ? match[1] : rawContent).trim();
      if (text) messages.push({ id, role: "user", kind: "text", content: text, createdAt });
      return;
    }
    if (type === "PLANNER_RESPONSE") {
      if (rawContent) messages.push({ id, role: "assistant", kind: "text", content: rawContent, createdAt });
      return;
    }
    if (type === "ERROR_MESSAGE") {
      const errText = rawContent || (typeof record.error === "string" ? record.error.trim() : "");
      if (errText) messages.push({ id, role: "system", kind: "error", content: errText, createdAt });
      return;
    }
    if (rawContent) {
      messages.push({ id, role: "tool", kind: "tool_result", content: rawContent, createdAt });
    }
  });
  return toMessageItems(messages);
}

function mapGenericStatus(raw: unknown, fallback: NativeSubagentStatus): NativeSubagentStatus {
  if (typeof raw !== "string") return fallback;
  const lower = raw.trim().toLowerCase();
  if (!lower) return fallback;
  if (/(running|working|in_progress|active|started|streaming|busy)/.test(lower)) return "working";
  if (/(waiting|idle|paused|pending|parked)/.test(lower)) return "waiting";
  if (/(completed|complete|done|finished|succeeded|success)/.test(lower)) return "completed";
  if (/(killed|stopped|closed|cancelled|canceled|aborted|terminated)/.test(lower)) return "stopped";
  if (/(error|failed|fail|crashed)/.test(lower)) return "error";
  return fallback;
}

function sortResolved(items: ResolvedNativeSubagent[]): ResolvedNativeSubagent[] {
  const rank = (status: NativeSubagentStatus): number => {
    if (status === "working") return 0;
    if (status === "waiting") return 1;
    if (status === "error") return 2;
    if (status === "completed") return 3;
    return 4;
  };
  return [...items].sort((left, right) => {
    const statusDiff = rank(left.summary.status) - rank(right.summary.status);
    if (statusDiff !== 0) return statusDiff;
    const rightTime = Date.parse(right.summary.updatedAt ?? right.summary.startedAt ?? "") || 0;
    const leftTime = Date.parse(left.summary.updatedAt ?? left.summary.startedAt ?? "") || 0;
    return rightTime - leftTime;
  });
}

// 긴 기록을 매번 다 읽지 않게 끝부분의 JSON 레코드만 최신순으로 돌려준다.
function readTailRecords(file: string): Array<Record<string, unknown>> {
  let fd: number | undefined;
  try {
    let buffer: Buffer;
    if (isCompressedRollout(file)) buffer = readRollout(file).subarray(-TAIL_BYTES);
    else {
      fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size;
      buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
      fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    }
    return buffer.toString("utf8").split("\n").reverse().flatMap((line) => {
      // 잘린 첫 줄과 쓰는 중인 마지막 줄은 파싱되지 않으므로 건너뛴다.
      try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
    });
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Claude 기록의 마지막 대화가 도구 호출 없는 답변이면 끝난 것으로 본다.
function claudeTranscriptEnded(file: string): boolean {
  const last = readTailRecords(file).find((record) => record.type === "user" || record.type === "assistant");
  if (last?.type !== "assistant") return false;
  const message = last.message as { stop_reason?: string | null; content?: unknown } | undefined;
  const callsTool = Array.isArray(message?.content) && message.content.some((block) => (block as { type?: string } | null)?.type === "tool_use");
  return !callsTool && !!message?.stop_reason && message.stop_reason !== "tool_use";
}

// Codex 자식 기록의 마지막 턴이 끝났으면 완료로, 시작만 남았으면 작업 중으로 본다. 턴 기록이 끝부분에 없으면 null이다.
function codexRolloutStatus(chat: ChatRecord, file: string): NativeSubagentStatus | null {
  const event = readTailRecords(file).map((record) => record.type === "event_msg" ? (record.payload as { type?: string } | undefined)?.type : undefined)
    .find((type) => type === "task_started" || type === "task_complete" || type === "turn_aborted");
  if (event === "task_complete") return "completed";
  if (event === "turn_aborted") return "stopped";
  if (!isChatAlive(chat) || Date.now() - statIso(file).mtimeMs >= UNFINISHED_WINDOW_MS) return event ? "stopped" : null;
  // 자식은 긴 작업 중이라 시작 기록이 끝부분 밖으로 밀렸을 수도 있다.
  return "working";
}

// Claude Code 네이티브 서브에이전트: <sessionDir>/<sessionId>/subagents/agent-<id>.jsonl (+ .meta.json)
function collectClaudeSubagents(chat: ChatRecord): ResolvedNativeSubagent[] {
  if (!chat.history_file) return [];
  const sessionId = (chat.provider_session_id || path.basename(chat.history_file, ".jsonl")).trim();
  if (!sessionId || sessionId.includes("..") || sessionId.includes("/") || sessionId.includes("\\")) return [];
  const sessionDir = path.dirname(chat.history_file);
  const subagentsDir = path.join(sessionDir, sessionId, "subagents");
  if (!fs.existsSync(subagentsDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(subagentsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: ResolvedNativeSubagent[] = [];
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl") || !entry.name.startsWith("agent-")) continue;
    const file = safeInsideRoot(path.join(subagentsDir, entry.name), subagentsDir);
    if (!file) continue;
    const agentId = entry.name.slice("agent-".length, -".jsonl".length);
    if (!agentId) continue;
    const metaPath = path.join(subagentsDir, `agent-${agentId}.meta.json`);
    const meta = readJsonFile<{
      agentType?: string;
      description?: string;
      model?: string;
      pickedEffortModel?: string;
      spawnDepth?: number;
      requestShape?: string;
      finished?: boolean;
    }>(metaPath);
    const stat = statIso(file);

    let status: NativeSubagentStatus;
    if (meta?.finished === true) status = "completed";
    else if (meta?.finished === false) status = "working";
    else if (isChatAlive(chat) && now - stat.mtimeMs < UNFINISHED_WINDOW_MS && !claudeTranscriptEnded(file)) status = "working";
    else status = "completed";

    const role = meta?.agentType?.trim() || null;
    const title = meta?.description?.trim() || role || `Claude 에이전트 ${agentId.slice(0, 8)}`;
    const model = meta?.model?.trim() || meta?.pickedEffortModel?.trim() || null;
    const depth = typeof meta?.spawnDepth === "number" && Number.isFinite(meta.spawnDepth) ? meta.spawnDepth : 1;
    const description = meta?.requestShape ? meta.requestShape === "background" ? phrase("백그라운드 실행") : phrase("포그라운드 실행") : null;

    results.push({
      summary: {
        id: `claude:${agentId}`,
        provider: "claude",
        kind: "subagent",
        parentSessionId: sessionId,
        sessionId: agentId,
        role,
        title,
        description,
        model,
        depth,
        status,
        startedAt: stat.birthtime,
        updatedAt: stat.mtime,
        hasTranscript: true,
      },
      transcriptFile: file,
    });
  }
  return sortResolved(results);
}

// Codex state_*.sqlite에서 가장 높은 버전의 DB를 찾는다.
function latestCodexStateDb(codexHome: string): string | null {
  if (!fs.existsSync(codexHome)) return null;
  try {
    const candidates = fs.readdirSync(codexHome)
      .map((name) => {
        const match = /^state_(\d+)\.sqlite$/.exec(name);
        return match ? { name, version: Number(match[1]) } : null;
      })
      .filter((item): item is { name: string; version: number } => item !== null)
      .sort((a, b) => b.version - a.version);
    if (!candidates.length) return null;
    return path.join(codexHome, candidates[0].name);
  } catch {
    return null;
  }
}

function inferCodexHomeFromChat(chat: ChatRecord, configDir: string | null, fallbackHomeDir: string): string {
  if (configDir) return configDir;
  if (chat.history_file) {
    const parts = path.resolve(chat.history_file).split(path.sep);
    const sessionsIndex = parts.lastIndexOf("sessions");
    if (sessionsIndex > 0) return parts.slice(0, sessionsIndex).join(path.sep) || path.sep;
  }
  return defaultCodexHome(fallbackHomeDir);
}

function parseCodexSubagentSource(source: unknown): { parentThreadId: string; depth: number; nickname: string | null; role: string | null } | null {
  const parsed = typeof source === "string"
    ? (() => { try { return JSON.parse(source); } catch { return null; } })()
    : source;
  if (!parsed || typeof parsed !== "object") return null;
  const subagent = (parsed as { subagent?: unknown }).subagent;
  if (!subagent || typeof subagent !== "object") return null;
  const spawn = (subagent as { thread_spawn?: unknown }).thread_spawn;
  if (!spawn || typeof spawn !== "object") return null;
  const record = spawn as Record<string, unknown>;
  const parentThreadId = typeof record.parent_thread_id === "string" ? record.parent_thread_id.trim() : "";
  if (!parentThreadId) return null;
  return {
    parentThreadId,
    depth: typeof record.depth === "number" && Number.isFinite(record.depth) ? record.depth : 1,
    nickname: typeof record.agent_nickname === "string" && record.agent_nickname.trim() ? record.agent_nickname.trim() : null,
    role: typeof record.agent_role === "string" && record.agent_role.trim() ? record.agent_role.trim() : null,
  };
}

interface RolloutOrigin { payload: Record<string, unknown>; spawn: NonNullable<ReturnType<typeof parseCodexSubagentSource>> }

// 기록의 첫 줄은 바뀌지 않으므로 한 번 확인한 파일은 다시 열지 않는다(#230). 값이 null이면 서브에이전트가 아닌 기록이다.
const rolloutOrigins = new Map<string, RolloutOrigin | null>();
const MAX_ROLLOUT_ORIGINS = 20_000;

// Codex 기록이 어느 대화의 서브에이전트인지 첫 줄에서 읽는다. 압축돼 이름이 바뀌어도 같은 기록으로 본다.
function codexRolloutOrigin(file: string): RolloutOrigin | null {
  const key = plainRolloutPath(file);
  const known = rolloutOrigins.get(key);
  if (known !== undefined) return known;
  let first: { type?: string; payload?: Record<string, unknown> };
  // 읽을 수 없거나 쓰는 중인 기록은 기억하지 않고 다음에 다시 본다.
  try {
    const line = readRolloutFirstLine(file);
    if (!line) return null;
    first = JSON.parse(line) as typeof first;
  } catch {
    return null;
  }
  const spawn = first.type === "session_meta" && first.payload ? parseCodexSubagentSource(first.payload.source) : null;
  // 화면에 쓰는 값만 남긴다. 첫 줄에는 수십 KB짜리 기본 지침이 함께 들어 있다.
  const origin = spawn ? { payload: { id: first.payload!.id, agent_role: first.payload!.agent_role, timestamp: first.payload!.timestamp }, spawn } : null;
  if (rolloutOrigins.size >= MAX_ROLLOUT_ORIGINS) rolloutOrigins.delete(rolloutOrigins.keys().next().value!);
  rolloutOrigins.set(key, origin);
  return origin;
}

// Codex 네이티브 서브에이전트: state_*.sqlite의 thread_spawn_edges + threads 우선, 없으면 세션 디렉터리 스캔 폴백
function collectCodexSubagents(chat: ChatRecord, configDir: string | null, fallbackHomeDir: string): ResolvedNativeSubagent[] {
  const sessionId = chat.provider_session_id?.trim() || "";
  if (!sessionId) return [];
  const codexHome = inferCodexHomeFromChat(chat, configDir, fallbackHomeDir);
  const results = new Map<string, ResolvedNativeSubagent>();

  const stateDbPath = latestCodexStateDb(codexHome);
  if (stateDbPath) {
    let db: Database.Database | null = null;
    try {
      db = new Database(stateDbPath, { readonly: true, fileMustExist: true });
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name),
      );
      if (tables.has("thread_spawn_edges") && tables.has("threads")) {
        const rows = db.prepare(`
          WITH RECURSIVE subtree(child_thread_id, parent_thread_id, edge_status, depth) AS (
            SELECT child_thread_id, parent_thread_id, status, 1
            FROM thread_spawn_edges
            WHERE parent_thread_id = ?
            UNION ALL
            SELECT e.child_thread_id, e.parent_thread_id, e.status, s.depth + 1
            FROM thread_spawn_edges e
            JOIN subtree s ON e.parent_thread_id = s.child_thread_id
            WHERE s.depth < 5
          )
          SELECT s.child_thread_id, s.parent_thread_id, s.edge_status, s.depth,
                 t.title, t.rollout_path, t.source, t.created_at, t.updated_at,
                 t.agent_nickname, t.agent_role, t.agent_path
          FROM subtree s
          LEFT JOIN threads t ON t.id = s.child_thread_id
        `).all(sessionId) as Array<Record<string, unknown>>;

        for (const row of rows) {
          const childId = typeof row.child_thread_id === "string" ? row.child_thread_id : "";
          if (!childId) continue;
          const rolloutFile = typeof row.rollout_path === "string" ? safeInsideRoot(currentRolloutFile(row.rollout_path), codexHome) : null;
          const parsedSource = parseCodexSubagentSource(row.source);
          const nickname = (typeof row.agent_nickname === "string" && row.agent_nickname.trim()) || parsedSource?.nickname || null;
          const agentPath = typeof row.agent_path === "string" && row.agent_path.trim() ? row.agent_path.trim() : null;
          const role = (typeof row.agent_role === "string" && row.agent_role.trim())
            || parsedSource?.role
            || nickname
            || null;
          const title = (typeof row.title === "string" && row.title.trim())
            || (nickname && agentPath ? `${nickname} (${path.posix.basename(agentPath)})` : null)
            || role
            || `Codex 에이전트 ${childId.slice(0, 8)}`;
          // edge_status는 자식이 도는 중에도 끝난 뒤에도 `open`이라(실측) 자식 기록의 마지막 턴을 먼저 본다(#108).
          const status = (rolloutFile && codexRolloutStatus(chat, rolloutFile)) || mapGenericStatus(row.edge_status, "completed");
          const stat = rolloutFile ? statIso(rolloutFile) : { birthtime: null, mtime: null, mtimeMs: 0 };
          results.set(childId, {
            summary: {
              id: `codex:${childId}`,
              provider: "codex",
              kind: "subagent",
              parentSessionId: typeof row.parent_thread_id === "string" ? row.parent_thread_id : sessionId,
              sessionId: childId,
              role,
              title,
              description: agentPath && !title.includes(agentPath) ? agentPath : (nickname && nickname !== title ? nickname : null),
              model: null,
              depth: typeof row.depth === "number" ? row.depth : 1,
              status,
              startedAt: normalizeIsoTime(row.created_at) ?? stat.birthtime,
              updatedAt: normalizeIsoTime(row.updated_at) ?? stat.mtime,
              hasTranscript: Boolean(rolloutFile),
            },
            transcriptFile: rolloutFile,
          });
        }
      }
    } catch {
      // DB 잠김/스키마 차이는 아래 JSONL 폴백으로 넘긴다.
    } finally {
      db?.close();
    }
  }

  // SQLite에 엣지가 없고 부모 rollout 파일과 같은 날짜 폴더에 자식 rollout JSONL이 있는 경우를 보완한다.
  if (results.size === 0 && chat.history_file) {
    const parentDir = path.dirname(chat.history_file);
    try {
      const realParentDir = canonicalPath(parentDir);
      const files = fs.readdirSync(parentDir).filter((name) => name.endsWith(".jsonl") || isCompressedRollout(name));
      for (const name of files) {
        if (rolloutOrigins.get(plainRolloutPath(path.join(realParentDir, name))) === null) continue;
        const candidate = safeInsideRoot(path.join(realParentDir, name), codexHome);
        if (!candidate || candidate === canonicalPath(chat.history_file)) continue;
        const origin = codexRolloutOrigin(candidate);
        if (!origin || origin.spawn.parentThreadId !== sessionId) continue;
        const { spawn, payload } = origin;
        const childId = typeof payload.id === "string" ? payload.id : path.basename(plainRolloutPath(candidate), ".jsonl");
        const stat = statIso(candidate);
        const role = (typeof payload.agent_role === "string" && payload.agent_role.trim()) || spawn.role || spawn.nickname;
        const title = spawn.nickname || role || `Codex 에이전트 ${childId.slice(0, 8)}`;
        const status = codexRolloutStatus(chat, candidate) ?? "completed";
        results.set(childId, {
          summary: {
            id: `codex:${childId}`,
            provider: "codex",
            kind: "subagent",
            parentSessionId: sessionId,
            sessionId: childId,
            role,
            title,
            description: null,
            model: null,
            depth: spawn.depth,
            status,
            startedAt: normalizeIsoTime(payload.timestamp) ?? stat.birthtime,
            updatedAt: stat.mtime,
            hasTranscript: true,
          },
          transcriptFile: candidate,
        });
      }
    } catch {
      // 디렉터리 접근 실패 시 무시
    }
  }

  return sortResolved([...results.values()]);
}

interface AgySummaryRow {
  conversationId: string;
  title: string;
  status: string;
  notFullyIdle: boolean;
  parentConversationId: string;
  lastModifiedAt: string | null;
}

function readAgySummaries(appDataDir: string): Map<string, AgySummaryRow> {
  const rows = new Map<string, AgySummaryRow>();
  const dbPath = path.join(appDataDir, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return rows;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const records = db.prepare(`
      SELECT conversation_id, title, status, not_fully_idle, parent_conversation_id, last_modified_time
      FROM conversation_summaries
    `).all() as Array<Record<string, unknown>>;
    for (const record of records) {
      if (typeof record.conversation_id !== "string") continue;
      rows.set(record.conversation_id, {
        conversationId: record.conversation_id,
        title: typeof record.title === "string" ? record.title.trim() : "",
        status: typeof record.status === "string" ? record.status : "",
        notFullyIdle: Number(record.not_fully_idle) === 1,
        parentConversationId: typeof record.parent_conversation_id === "string" ? record.parent_conversation_id : "",
        lastModifiedAt: normalizeIsoTime(record.last_modified_time),
      });
    }
  } catch {
    return rows;
  } finally {
    db?.close();
  }
  return rows;
}

interface AgyInvokedSubagentMeta {
  conversationId: string;
  role: string | null;
  typeName: string | null;
  prompt: string | null;
  model: string | null;
  createdAt: string | null;
  logPath: string | null;
}

function unwrapAgyArgString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim() || null;
    } catch {
      // 따옴표 파싱 실패 시 원문 유지
    }
  }
  return trimmed;
}

function parseAgyParentTranscriptSubagents(transcriptFile: string): Map<string, AgyInvokedSubagentMeta> {
  const map = new Map<string, AgyInvokedSubagentMeta>();
  let content: string;
  try {
    content = fs.readFileSync(transcriptFile, "utf8");
  } catch {
    return map;
  }

  // 직전 PLANNER_RESPONSE의 invoke_subagent tool_calls에서 Role/TypeName/Prompt를 추출해 순서대로 매칭한다.
  const pendingInvocations: Array<{ role: string | null; typeName: string | null; prompt: string | null; model: string | null }> = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try { record = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (record.type === "PLANNER_RESPONSE" && Array.isArray(record.tool_calls)) {
      for (const call of record.tool_calls as Array<Record<string, unknown>>) {
        if (call.name !== "invoke_subagent") continue;
        const args = (call.args && typeof call.args === "object") ? call.args as Record<string, unknown> : {};
        pendingInvocations.push({
          role: unwrapAgyArgString(args.Role),
          typeName: unwrapAgyArgString(args.TypeName),
          prompt: unwrapAgyArgString(args.Prompt),
          model: unwrapAgyArgString(args.Model),
        });
      }
      continue;
    }
    const isInvokeResult = (record.type === "INVOKE_SUBAGENT" || record.type === "GENERIC")
      && typeof record.content === "string"
      && record.content.includes("Created the following subagent");
    if (isInvokeResult) {
      const text = record.content as string;
      const createdAt = normalizeIsoTime(record.created_at);
      const idMatches = [...text.matchAll(/"conversationId"\s*:\s*"([^"]+)"/g)];
      const uriMatches = [...text.matchAll(/"logAbsoluteUri"\s*:\s*"([^"]+)"/g)];
      idMatches.forEach((match, index) => {
        const conversationId = match[1].trim();
        if (!conversationId) return;
        const callMeta = pendingInvocations.shift();
        let logPath: string | null = null;
        const rawUri = uriMatches[index]?.[1];
        if (rawUri && rawUri.startsWith("file://")) {
          try { logPath = fileURLToPath(rawUri); } catch { logPath = null; }
        }
        map.set(conversationId, {
          conversationId,
          role: callMeta?.role || callMeta?.typeName || null,
          typeName: callMeta?.typeName || null,
          prompt: callMeta?.prompt || null,
          model: callMeta?.model && callMeta.model !== "inherit" ? callMeta.model : null,
          createdAt,
          logPath,
        });
      });
    }
  }
  return map;
}

function readAgySwarm(
  brainRoot: string,
  conversationId: string,
  summaries: Map<string, AgySummaryRow>,
): { swarm: SwarmSummary | null; workers: ResolvedNativeSubagent[] } {
  const swarmDir = path.join(brainRoot, conversationId, ".system_generated", "swarm");
  if (!fs.existsSync(swarmDir)) return { swarm: null, workers: [] };

  const membersRaw = readJsonFile<{
    title?: string;
    members?: Record<string, {
      conversation_id?: string;
      model?: string;
      role?: string;
      state?: string;
      status?: string;
      wait_since?: unknown;
      killed?: boolean;
    }>;
  }>(path.join(swarmDir, "members.json"));

  const planRaw = readJsonFile<{
    goal?: { title?: string; line?: string };
    tasks?: Record<string, string>;
    threads?: Array<{ id?: string; title?: string; goal?: string; tasks?: string[] }>;
  }>(path.join(swarmDir, "plan.json"));

  const boardMessages: SwarmBoardMessage[] = [];
  const boardPath = path.join(swarmDir, "board.jsonl");
  if (fs.existsSync(boardPath)) {
    try {
      const lines = fs.readFileSync(boardPath, "utf8").split("\n").filter((line) => line.trim());
      const recent = lines.length > MAX_BOARD_MESSAGES ? lines.slice(-MAX_BOARD_MESSAGES) : lines;
      for (const line of recent) {
        try {
          const entry = JSON.parse(line) as { seq?: unknown; agent?: unknown; text?: unknown; time?: unknown };
          if (typeof entry.agent !== "string" || typeof entry.text !== "string") continue;
          boardMessages.push({
            seq: typeof entry.seq === "number" ? entry.seq : boardMessages.length + 1,
            agent: entry.agent,
            text: entry.text,
            time: normalizeIsoTime(entry.time),
          });
        } catch {
          // 깨진 한 줄은 건너뛴다.
        }
      }
    } catch {
      // board.jsonl 읽기 실패 시 빈 피드로 둔다.
    }
  }

  if (!membersRaw && !planRaw && boardMessages.length === 0) return { swarm: null, workers: [] };

  const tasksMap: Record<string, string> = {};
  if (planRaw?.tasks && typeof planRaw.tasks === "object") {
    for (const [name, summary] of Object.entries(planRaw.tasks)) {
      if (typeof summary === "string") tasksMap[name] = summary;
    }
  }

  const threads: SwarmThreadSummary[] = Array.isArray(planRaw?.threads)
    ? planRaw.threads
      .filter((thread): thread is { id?: string; title?: string; goal?: string; tasks?: string[] } => Boolean(thread && typeof thread === "object"))
      .map((thread, index) => ({
        id: typeof thread.id === "string" && thread.id.trim() ? thread.id.trim() : `thread-${index + 1}`,
        title: typeof thread.title === "string" ? thread.title.trim() : `스레드 ${index + 1}`,
        goal: typeof thread.goal === "string" ? thread.goal.trim() : "",
        tasks: Array.isArray(thread.tasks) ? thread.tasks.filter((task): task is string => typeof task === "string") : [],
      }))
    : [];

  const workers: ResolvedNativeSubagent[] = [];
  const membersEntries = membersRaw?.members && typeof membersRaw.members === "object"
    ? Object.entries(membersRaw.members)
    : [];

  for (const [memberName, member] of membersEntries) {
    const workerConvId = typeof member.conversation_id === "string" ? member.conversation_id.trim() : "";
    if (memberName === "coordinator" || (workerConvId && workerConvId === conversationId)) continue;
    const candidateTranscript = workerConvId
      ? path.join(brainRoot, workerConvId, ".system_generated", "logs", "transcript.jsonl")
      : null;
    const transcriptFile = safeInsideRoot(candidateTranscript, brainRoot);
    const stat = transcriptFile ? statIso(transcriptFile) : { birthtime: null, mtime: null, mtimeMs: 0 };
    const summaryRow = workerConvId ? summaries.get(workerConvId) : undefined;

    let status: NativeSubagentStatus;
    if (member.killed) status = "stopped";
    else if (summaryRow?.notFullyIdle) status = "working";
    else if (member.state || member.status) status = mapGenericStatus(member.state ?? member.status, "waiting");
    else if (member.wait_since) status = "waiting";
    else status = transcriptFile ? "completed" : "unknown";

    const taskSummary = tasksMap[memberName] || summaryRow?.title || memberName;
    workers.push({
      summary: {
        id: `agy-swarm:${memberName}`,
        provider: "antigravity",
        kind: "swarm",
        parentSessionId: conversationId,
        sessionId: workerConvId || null,
        role: member.role?.trim() || memberName,
        title: taskSummary,
        description: taskSummary !== memberName ? `@${memberName}` : null,
        model: member.model?.trim() || null,
        depth: 1,
        status,
        startedAt: stat.birthtime,
        updatedAt: summaryRow?.lastModifiedAt ?? stat.mtime,
        hasTranscript: Boolean(transcriptFile),
        memberName,
      },
      transcriptFile,
    });
  }

  const workingCount = workers.filter((worker) => worker.summary.status === "working").length;
  const swarm: SwarmSummary = {
    title: membersRaw?.title?.trim() || planRaw?.goal?.title?.trim() || "Swarm",
    goalTitle: planRaw?.goal?.title?.trim() || null,
    goalLine: planRaw?.goal?.line?.trim() || null,
    tasks: tasksMap,
    threads,
    boardMessages,
    memberCount: workers.length,
    workingCount,
  };
  return { swarm, workers: sortResolved(workers) };
}

function antigravityLocationFromHistoryFile(file: string): { appDataDir: string; brainRoot: string; conversationId: string } | null {
  const logsDir = path.dirname(file);
  if (path.basename(logsDir) !== "logs") return null;
  const sysDir = path.dirname(logsDir);
  if (path.basename(sysDir) !== ".system_generated") return null;
  const convDir = path.dirname(sysDir);
  const brainRoot = path.dirname(convDir);
  if (path.basename(brainRoot) !== "brain") return null;
  return {
    appDataDir: path.dirname(brainRoot),
    brainRoot,
    conversationId: path.basename(convDir),
  };
}

function firstAgyUserPromptSnippet(file: string | null): string | null {
  if (!file) return null;
  try {
    const firstLine = fs.readFileSync(file, "utf8").split("\n", 1)[0];
    if (!firstLine) return null;
    const parsed = JSON.parse(firstLine) as { type?: unknown; content?: unknown };
    if (parsed.type !== "USER_INPUT" || typeof parsed.content !== "string") return null;
    const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(parsed.content);
    const cleaned = (match ? match[1] : parsed.content).replace(/\s+/g, " ").trim();
    return cleaned ? cleaned.slice(0, 80) : null;
  } catch {
    return null;
  }
}

// Antigravity 네이티브 서브에이전트 + 스웜 로스터/보드 수집
function collectAntigravitySubagents(chat: ChatRecord): { resolved: ResolvedNativeSubagent[]; swarm: SwarmSummary | null } {
  if (!chat.history_file) return { resolved: [], swarm: null };
  const loc = antigravityLocationFromHistoryFile(chat.history_file);
  if (!loc) return { resolved: [], swarm: null };

  const summaries = readAgySummaries(loc.appDataDir);
  const { swarm, workers } = readAgySwarm(loc.brainRoot, loc.conversationId, summaries);
  const swarmConvIds = new Set(workers.map((worker) => worker.summary.sessionId).filter((id): id is string => Boolean(id)));

  const invoked = parseAgyParentTranscriptSubagents(chat.history_file);
  const subagentMap = new Map<string, ResolvedNativeSubagent>();

  // 1) conversation_summaries.db에서 parent_conversation_id가 현재 대화인 자식 수집
  for (const row of summaries.values()) {
    if (row.parentConversationId !== loc.conversationId || swarmConvIds.has(row.conversationId)) continue;
    const candidate = path.join(loc.brainRoot, row.conversationId, ".system_generated", "logs", "transcript.jsonl");
    const transcriptFile = safeInsideRoot(candidate, loc.brainRoot);
    const stat = transcriptFile ? statIso(transcriptFile) : { birthtime: null, mtime: null, mtimeMs: 0 };
    const invokeMeta = invoked.get(row.conversationId);
    const status: NativeSubagentStatus = row.notFullyIdle
      ? "working"
      : row.status === "CASCADE_RUN_STATUS_IDLE"
        ? "completed"
        : mapGenericStatus(row.status, transcriptFile ? "completed" : "unknown");

    subagentMap.set(row.conversationId, {
      summary: {
        id: `agy:${row.conversationId}`,
        provider: "antigravity",
        kind: "subagent",
        parentSessionId: loc.conversationId,
        sessionId: row.conversationId,
        role: invokeMeta?.role || invokeMeta?.typeName || null,
        title: row.title || invokeMeta?.role || invokeMeta?.typeName || firstAgyUserPromptSnippet(transcriptFile) || `Antigravity 에이전트 ${row.conversationId.slice(0, 8)}`,
        description: invokeMeta?.prompt ? invokeMeta.prompt.slice(0, 180) : null,
        model: invokeMeta?.model || null,
        depth: 1,
        status,
        startedAt: invokeMeta?.createdAt ?? stat.birthtime,
        updatedAt: row.lastModifiedAt ?? stat.mtime,
        hasTranscript: Boolean(transcriptFile),
      },
      transcriptFile,
      promptText: invokeMeta?.prompt ?? null,
    });
  }

  // 2) 요약 DB에 아직 반영되지 않았지만 부모 transcript의 INVOKE_SUBAGENT에 기록된 자식 보강
  for (const [childId, invokeMeta] of invoked.entries()) {
    if (subagentMap.has(childId) || swarmConvIds.has(childId)) continue;
    const defaultCandidate = path.join(loc.brainRoot, childId, ".system_generated", "logs", "transcript.jsonl");
    const transcriptFile = safeInsideRoot(invokeMeta.logPath ?? defaultCandidate, loc.brainRoot)
      ?? safeInsideRoot(defaultCandidate, loc.brainRoot);
    const stat = transcriptFile ? statIso(transcriptFile) : { birthtime: null, mtime: null, mtimeMs: 0 };
    const status: NativeSubagentStatus = isChatAlive(chat) && stat.mtimeMs > 0 && Date.now() - stat.mtimeMs < RECENT_WORKING_WINDOW_MS
      ? "working"
      : (transcriptFile ? "completed" : "unknown");

    subagentMap.set(childId, {
      summary: {
        id: `agy:${childId}`,
        provider: "antigravity",
        kind: "subagent",
        parentSessionId: loc.conversationId,
        sessionId: childId,
        role: invokeMeta.role || invokeMeta.typeName || null,
        title: invokeMeta.role || invokeMeta.typeName || firstAgyUserPromptSnippet(transcriptFile) || `Antigravity 에이전트 ${childId.slice(0, 8)}`,
        description: invokeMeta.prompt ? invokeMeta.prompt.slice(0, 180) : null,
        model: invokeMeta.model,
        depth: 1,
        status,
        startedAt: invokeMeta.createdAt ?? stat.birthtime,
        updatedAt: stat.mtime,
        hasTranscript: Boolean(transcriptFile),
      },
      transcriptFile,
      promptText: invokeMeta.prompt ?? null,
    });
  }

  return {
    resolved: sortResolved([...workers, ...subagentMap.values()]),
    swarm,
  };
}

// Grok 네이티브 서브에이전트: <sessionDir>/subagents/<subagentId>/{meta.json,output.json}
function collectGrokSubagents(chat: ChatRecord): ResolvedNativeSubagent[] {
  if (!chat.history_file) return [];
  const sessionDir = path.dirname(chat.history_file);
  const projectSessionsDir = path.dirname(sessionDir);
  const subagentsDir = path.join(sessionDir, "subagents");
  if (!fs.existsSync(subagentsDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(subagentsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const sessionId = chat.provider_session_id?.trim() || path.basename(sessionDir);
  const results: ResolvedNativeSubagent[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const itemDir = safeInsideRoot(path.join(subagentsDir, entry.name), subagentsDir);
    if (!itemDir) continue;
    const meta = readJsonFile<{
      subagent_id?: string;
      parent_session_id?: string;
      child_session_id?: string;
      subagent_type?: string;
      description?: string;
      prompt?: string;
      model?: string;
      status?: string;
      created_at?: unknown;
      updated_at?: unknown;
    }>(path.join(itemDir, "meta.json"));
    const outputFile = safeInsideRoot(path.join(itemDir, "output.json"), itemDir);
    const childSessionId = meta?.child_session_id?.trim() || entry.name;
    const childTranscript = safeInsideRoot(path.join(projectSessionsDir, childSessionId, "chat_history.jsonl"), projectSessionsDir);
    const stat = statIso(outputFile ?? path.join(itemDir, "meta.json"));

    let status: NativeSubagentStatus;
    if (meta?.status) status = mapGenericStatus(meta.status, outputFile ? "completed" : "working");
    else if (outputFile) status = "completed";
    else if (isChatAlive(chat) && Date.now() - stat.mtimeMs < UNFINISHED_WINDOW_MS) status = "working";
    else status = "completed";

    const role = meta?.subagent_type?.trim() || null;
    const title = meta?.description?.trim() || role || `Grok 에이전트 ${entry.name.slice(0, 8)}`;

    results.push({
      summary: {
        id: `grok:${meta?.subagent_id?.trim() || entry.name}`,
        provider: "grok",
        kind: "subagent",
        parentSessionId: meta?.parent_session_id?.trim() || sessionId,
        sessionId: childSessionId,
        role,
        title,
        description: meta?.prompt ? meta.prompt.slice(0, 180) : null,
        model: meta?.model?.trim() || null,
        depth: 1,
        status,
        startedAt: normalizeIsoTime(meta?.created_at) ?? stat.birthtime,
        updatedAt: normalizeIsoTime(meta?.updated_at) ?? stat.mtime,
        hasTranscript: Boolean(childTranscript || outputFile || meta?.prompt),
      },
      transcriptFile: childTranscript,
      outputFile,
      promptText: meta?.prompt ?? null,
    });
  }
  return sortResolved(results);
}

export interface NativeSubagentServiceOptions {
  homeDir?: string;
  accountConfigDir?: (accountId: number | null) => string | null;
}

// 4개 공급자의 네이티브 서브에이전트·스웜 목록과 대화 내역을 읽기 전용으로 통합 조회한다.
export class NativeSubagentService {
  private readonly adapters: Map<Provider, ProviderAdapter>;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly homeDir: string;
  private readonly accountConfigDir: (accountId: number | null) => string | null;

  constructor(
    adapters: ProviderAdapter[] | Map<Provider, ProviderAdapter>,
    options: NativeSubagentServiceOptions = {},
  ) {
    this.adapters = Array.isArray(adapters)
      ? new Map(adapters.map((adapter) => [adapter.id, adapter]))
      : adapters;
    this.homeDir = options.homeDir ?? os.homedir();
    this.accountConfigDir = options.accountConfigDir ?? (() => null);
  }

  private resolveForChat(chat: ChatRecord): { resolved: ResolvedNativeSubagent[]; swarm: SwarmSummary | null } {
    const cacheKey = `${chat.id}:${chat.provider}:${chat.provider_session_id ?? ""}:${chat.history_file ?? ""}:${chat.busy}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { resolved: cached.resolved, swarm: cached.swarm };
    }

    let resolved: ResolvedNativeSubagent[] = [];
    let swarm: SwarmSummary | null = null;
    if (chat.provider === "claude") {
      resolved = collectClaudeSubagents(chat);
    } else if (chat.provider === "codex") {
      resolved = collectCodexSubagents(chat, this.accountConfigDir(chat.account_id), this.homeDir);
    } else if (chat.provider === "antigravity") {
      const agy = collectAntigravitySubagents(chat);
      resolved = agy.resolved;
      swarm = agy.swarm;
    } else if (chat.provider === "grok") {
      resolved = collectGrokSubagents(chat);
    }

    this.cache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, resolved, swarm });
    if (this.cache.size > 200) {
      for (const [key, entry] of this.cache.entries()) {
        if (entry.expiresAt <= now) this.cache.delete(key);
      }
    }
    return { resolved, swarm };
  }

  // 사용량을 합칠 자식 대화의 세션 ID와 기록 파일을 돌려준다(#238).
  transcriptsForChat(chat: ChatRecord): Array<{ sessionId: string; file: string }> {
    const files = new Map<string, string>();
    for (const { summary, transcriptFile } of this.resolveForChat(chat).resolved) {
      if (transcriptFile && summary.sessionId && summary.sessionId !== chat.provider_session_id) files.set(transcriptFile, summary.sessionId);
    }
    return [...files].map(([file, sessionId]) => ({ sessionId, file }));
  }

  listForChat(chat: ChatRecord): ChatNativeSubagentsResult {
    const { resolved, swarm } = this.resolveForChat(chat);
    return {
      subagents: resolved.map((item) => item.summary),
      swarm,
    };
  }

  workingCountsForChats(chats: ChatRecord[]): Record<number, number> {
    const counts: Record<number, number> = {};
    for (const chat of chats) {
      if (!chat.history_file && !chat.provider_session_id) continue;
      const { resolved } = this.resolveForChat(chat);
      const working = resolved.filter((item) => item.summary.status === "working").length;
      if (working > 0) counts[chat.id] = working;
    }
    return counts;
  }

  readDetail(chat: ChatRecord, subagentId: string): NativeSubagentDetail | null {
    const { resolved } = this.resolveForChat(chat);
    const matched = resolved.find((item) => item.summary.id === subagentId);
    if (!matched) return null;

    let messages: NativeSubagentMessage[] = [];
    const adapter = this.adapters.get(chat.provider);
    if (matched.transcriptFile && adapter) {
      const parsed = adapter.parseHistoryFile(matched.transcriptFile);
      if (parsed?.messages.length) {
        messages = toMessageItems(parsed.messages);
      }
    }
    if (messages.length === 0 && chat.provider === "antigravity" && matched.transcriptFile) {
      messages = parseAgyTranscriptFallback(matched.transcriptFile);
    }

    let finalOutput: string | null = null;
    if (matched.outputFile) {
      const parsedOutput = readJsonFile<{ output?: unknown }>(matched.outputFile);
      if (typeof parsedOutput?.output === "string" && parsedOutput.output.trim()) {
        finalOutput = parsedOutput.output;
      }
    }

    if (messages.length === 0 && matched.promptText) {
      messages.push({
        id: `${matched.summary.id}:prompt`,
        role: "user",
        kind: "text",
        content: matched.promptText,
        createdAt: matched.summary.startedAt ?? matched.summary.updatedAt ?? new Date().toISOString(),
      });
    }
    if (messages.length <= 1 && finalOutput) {
      messages.push({
        id: `${matched.summary.id}:output`,
        role: "assistant",
        kind: "text",
        content: finalOutput,
        createdAt: matched.summary.updatedAt ?? new Date().toISOString(),
      });
    }

    return {
      subagent: matched.summary,
      messages,
      finalOutput,
    };
  }
}
