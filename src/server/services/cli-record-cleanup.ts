import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { PROVIDER_INFO, type providersWith } from "../../shared/providers";
import { isAntigravityUsageKeepalivePrompt, isCodexUsageKeepalivePrompt } from "../../shared/usage-keepalive";
import type { AppDatabase } from "../core/database";
import { resolveExecutableCommand } from "../core/windows-command";
import { readRollout } from "../providers/codex-rollout-file";
import { findExecutable } from "./agent-integration";
import { TextError } from "../core/text-error";

const MIN_AGE_MS = 60 * 60_000;
const MAX_RECORD_BYTES = 1024 * 1024;
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// Grok을 켜기만 해도 생기는 파일. 계획·압축 기록처럼 다른 파일이 있으면 작업한 기록으로 본다.
const GROK_STARTUP_FILES = new Set(["summary.json", "chat_history.jsonl", "prompt_context.json", "events.jsonl", "system_prompt.txt", "title_refresh_idx", "updates.jsonl", "announcement_state.json"]);

export interface RecordAccount { provider: ReturnType<typeof providersWith<"automaticRecordCleanup">>[number]; root: string; env: Record<string, string> }
export type SessionDeleter = (account: RecordAccount, sessionId: string) => Promise<void>;
interface Candidate { id: string; file: string }

function parseLines(text: string): Array<Record<string, any>> | null {
  try { return text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line)); } catch { return null; }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => String(part?.text ?? "")).join("\n") : "";
}

// WAM의 세션 유지 실행만 담긴 Codex 기록이면 세션 ID를 돌려준다. 그 뒤에 이어서 쓴 글이 있으면 null이다(#186).
export function codexKeepaliveSessionId(text: string): string | null {
  const lines = parseLines(text);
  const metas = lines?.filter((line) => line.type === "session_meta") ?? [];
  const { id, cwd } = metas[0]?.payload ?? {};
  if (metas.length !== 1 || !SESSION_ID.test(String(id)) || !/(?:^|[\\/])wam-codex-keepalive-[^\\/]+$/.test(String(cwd))) return null;
  const sent = lines!.filter((line) => line.type === "response_item" && line.payload?.role === "user").map((line) => contentText(line.payload.content).trim());
  // 앞의 글은 Codex가 붙이는 안내문이고, 마지막 글이 WAM이 보낸 문구여야 한다.
  const automatic = sent.slice(0, -1).every((item) => /^<[a-z_ ]+>|^# AGENTS\.md/.test(item));
  return automatic && isCodexUsageKeepalivePrompt(sent.at(-1) ?? "") ? String(id) : null;
}

// 켜기만 하고 아무 말도 하지 않은 Grok 기록인지 본다. 모르는 파일이나 항목이 있으면 아니라고 본다(#186).
export function isEmptyGrokSession(directory: string): boolean {
  const names = fs.readdirSync(directory, { withFileTypes: true });
  if (names.some((item) => !item.isFile() || !GROK_STARTUP_FILES.has(item.name.replace(/\.lock$/, "")))) return false;
  const read = (name: string): Array<Record<string, any>> | null => parseLines(fs.readFileSync(path.join(directory, name), "utf8"));
  const chat = read("chat_history.jsonl");
  if (!chat?.length || !chat.every((line) => line.type === "system" || (line.type === "user" && line.synthetic_reason === "system_reminder" && !contentText(line.content).includes("<user_query>")))) return false;
  return read("events.jsonl")?.every((line) => String(line.type).startsWith("mcp_")) ?? false;
}

// 최근에 쓰였거나 너무 큰 파일은 볼 필요가 없다.
function isSettled(file: string, now: number): boolean {
  const { size, mtimeMs } = fs.statSync(file);
  return size <= MAX_RECORD_BYTES && now - mtimeMs >= MIN_AGE_MS;
}

function* codexCandidates(root: string, now: number): Generator<Candidate | null> {
  for (const name of fs.readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.jsonl(?:\.zst)?$/.test(name)) continue;
    const file = path.join(root, name);
    let id: string | null = null;
    try { if (isSettled(file, now)) id = codexKeepaliveSessionId(readRollout(file).toString("utf8")); } catch { /* 읽을 수 없는 기록은 남긴다. */ }
    yield id && name.includes(id) ? { id, file } : null;
  }
}

function* grokCandidates(root: string, now: number): Generator<Candidate | null> {
  // 지금 켜져 있는 Grok은 아직 말을 하지 않았을 수 있다.
  let active = "";
  try { active = fs.readFileSync(path.join(path.dirname(root), "active_sessions.json"), "utf8"); } catch { /* 없으면 켜진 것이 없다. */ }
  for (const folder of fs.readdirSync(root, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    for (const item of fs.readdirSync(path.join(root, folder.name), { withFileTypes: true })) {
      if (!item.isDirectory() || !SESSION_ID.test(item.name) || active.includes(item.name)) continue;
      const directory = path.join(root, folder.name, item.name);
      const file = path.join(directory, "chat_history.jsonl");
      let empty = false;
      try { empty = isSettled(file, now) && isEmptyGrokSession(directory); } catch { /* 읽을 수 없는 기록은 남긴다. */ }
      yield empty ? { id: item.name, file } : null;
    }
  }
}

// 세션 유지용 임시 폴더에서 실행했고 WAM이 보낸 문구 하나만 있는 agy 대화를 고른다(#229).
function* antigravityCandidates(root: string, now: number): Generator<Candidate | null> {
  const file = path.join(path.dirname(root), "conversation_summaries.db");
  if (!fs.existsSync(file)) return;
  const summaries = new Database(file, { readonly: true, fileMustExist: true });
  let rows: Array<{ id: string; preview: string; uris: string; modified: string }>;
  try {
    rows = summaries.prepare(`SELECT conversation_id AS id, preview, workspace_uris AS uris, last_modified_time AS modified
      FROM conversation_summaries WHERE step_count <= 2 AND workspace_uris LIKE '%wam-agy-keepalive-%'`).all() as typeof rows;
  } finally { summaries.close(); }
  for (const { id, preview, uris, modified } of rows) {
    const conversation = path.join(path.dirname(root), "conversations", `${id}.db`);
    const settled = now - Date.parse(modified.replace(" ", "T").replace(/(\.\d{3})\d*/, "$1")) >= MIN_AGE_MS;
    const automatic = /^\["file:\/\/[^"]*[\\/]wam-agy-keepalive-[^"\\/]+"\]$/.test(uris) && isAntigravityUsageKeepalivePrompt(preview);
    yield SESSION_ID.test(id) && settled && automatic && fs.existsSync(conversation) ? { id, file: conversation } : null;
  }
}

const CANDIDATES: Record<RecordAccount["provider"], (root: string, now: number) => Generator<Candidate | null>> = {
  codex: codexCandidates, grok: grokCandidates, antigravity: antigravityCandidates,
};
const DELETE_ARGS: Record<RecordAccount["provider"], (sessionId: string) => string[]> = {
  codex: (id) => ["delete", "--force", id], grok: (id) => ["sessions", "delete", id], antigravity: (id) => ["conversations", "clean", "--yes", id],
};

// CLI의 공식 삭제 명령을 쓴다. 파일만 지우면 CLI가 따로 가진 색인에 빈 항목이 남는다.
export const deleteCliSession: SessionDeleter = (account, sessionId) => new Promise((resolve, reject) => {
  const resolved = resolveExecutableCommand(PROVIDER_INFO[account.provider].command, DELETE_ARGS[account.provider](sessionId), findExecutable);
  const child = execFile(resolved.command, resolved.args, {
    env: { ...process.env, ...account.env }, timeout: 60_000, windowsVerbatimArguments: resolved.verbatim, windowsHide: true,
  }, (error) => error ? reject(error) : resolve());
  child.stdin?.end();
});

// 대화 없이 자동으로 생긴 기록을 하나씩 지우고 지운 수를 돌려준다. WAM 채팅에 연결된 기록은 남긴다(#186).
export async function removeAutomaticSessions(database: AppDatabase, account: RecordAccount, remove: SessionDeleter = deleteCliSession, now = Date.now()): Promise<number> {
  if (!fs.existsSync(account.root)) return 0;
  const linked = database.prepare("SELECT 1 FROM chats WHERE provider = ? AND (provider_session_id = ? OR history_file = ?) LIMIT 1");
  let removed = 0;
  let checked = 0;
  for (const candidate of CANDIDATES[account.provider](account.root, now)) {
    // 기록이 많아도 웹 요청이 밀리지 않게 틈틈이 양보한다.
    if (++checked % 10 === 0) await new Promise((resolve) => setImmediate(resolve));
    if (!candidate || linked.get(account.provider, candidate.id, candidate.file)) continue;
    await remove(account, candidate.id);
    // 삭제 명령이 없는 CLI 버전이면 남은 기록마다 되풀이하지 않는다.
    if (fs.existsSync(candidate.file)) throw new TextError("{provider} 기록이 지워지지 않았습니다.", { provider: account.provider });
    removed += 1;
  }
  return removed;
}
