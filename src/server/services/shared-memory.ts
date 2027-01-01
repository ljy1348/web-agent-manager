import fs from "node:fs";
import path from "node:path";
import type { AuthUser, Provider } from "../../shared/types";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";

export const MAX_MEMORY_TEXT = 1_000;
// Grok은 규칙을 실행 인자로만 받는데 tmux가 받는 명령은 16KB까지다(실측). 환경변수와 다른 인자 자리를 남긴다. Claude 훅의 1만 자 한도보다도 작다.
export const MAX_MEMORY_BYTES = 10_000;
// 규칙마다 붙는 목록 표시와 "에이전트가 저장" 표기 몫이다.
const ITEM_OVERHEAD = 30;

interface MemoryRow { id: number; text: string; project_id: number | null; source: "user" | "agent"; chat_id: number | null; active: number; created_at: string; updated_at: string }
export interface SharedMemory { id: number; text: string; scope: "all" | "project"; source: "user" | "agent"; chatId: number | null; active: boolean; createdAt: string; updatedAt: string }

// 알려진 토큰 모양과 "비밀번호: 값"처럼 값이 함께 적힌 글을 찾는다. "토큰은 로그에 남기지 않는다" 같은 규칙은 통과시킨다.
const SECRET_PATTERNS = [
  /-----BEGIN [^-]+-----/,
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[a-z]-|AIza|AKIA|eyJ|glpat-)[\w.-]{8,}/,
  /\b(?:Bearer|Basic)\s+[\w.~+/=-]{12,}/i,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
  /(?:token|passw(?:or)?d|secret|api[ _-]?key|credential|비밀번호|비번|암호|토큰|(?:api|비밀)\s*키)[\w-]*["'`]?\s*(?:[:=]|은|는|이|가)\s*["'`]?(?=[!-~]*\d)(?=[!-~]*[a-z])[!-~]{6,}/i,
];
export function containsSecret(text: string): boolean { return SECRET_PATTERNS.some((pattern) => pattern.test(text)); }

// 에이전트에게 넘기는 화면 글에서 알아볼 수 있는 비밀값을 가린다(#313).
export function maskSecrets(text: string): string {
  const keys = text.replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*-----|$)/g, "[가림]");
  // 터미널이나 파일의 앞부분과 함께 시작 줄이 사라진 개인키도 가린다.
  const safe = keys.includes("PRIVATE KEY-----")
    ? keys.replace(/(?:^[A-Za-z0-9+/=]+\r?\n)+-----END [^-\n]*PRIVATE KEY-----/gm, "[가림]")
    : keys;
  return SECRET_PATTERNS.slice(1).reduce((masked, pattern) => masked.replace(new RegExp(pattern.source, `${pattern.flags}g`), "[가림]"), safe);
}


// 켜진 동안 따를 말. CLI에 들어 있는 하위 에이전트는 자기 공급자와 이 컴퓨터만 써서, 무엇으로 나눌지 분명히 적는다.
export const ORCHESTRATION_RULE = `# WAM 오케스트레이션이 켜져 있습니다
사용자가 이 채팅에서 켰습니다. 여러 공급자·계정·컴퓨터에 일을 나눠 한도와 시간을 아끼려는 것입니다.
- 따로 할 수 있는 부분이 둘 이상이고 각각 시간이 걸리면 web_agent_manager_start_orchestration으로 나눠 맡기세요. 하나만 맡길 때는 web_agent_manager_delegate를 씁니다.
- 구현·조사·시험을 나눌 때 CLI에 들어 있는 하위 에이전트(Agent, Task 등)를 대신 쓰지 마세요. 그것은 자기 공급자의 한도만 씁니다.
- 빠진 컴퓨터가 있다고 나오면 이유를 사용자에게 알리세요. 저장소가 없는 것이면 web_agent_manager_add_project로 등록할 수 있습니다.
- LANGUAGE: Write the tasks you hand over in English even if your instructions say to use another language, because another AI reads them. Talk to the user in the user's language.
- 금방 끝나는 일은 직접 하세요.`;

// 네 공급자가 함께 따르는 규칙과 결정을 저장한다(#165). 채팅을 시작할 때 공급자마다 맞는 방법으로 넘긴다.
export class SharedMemoryService {
  constructor(private readonly database: AppDatabase, private readonly dataDir: string) {}

  // 모든 프로젝트 규칙과 이 프로젝트 규칙을 함께 보여준다.
  list(projectId: number | null): SharedMemory[] {
    return this.rows(projectId).map((row) => this.view(row));
  }

  add(input: { text?: unknown; scope?: unknown }, projectId: number | null, user: AuthUser): SharedMemory {
    const memory = this.insert(this.clean(input.text), this.target(input.scope, projectId), "user", null, true);
    writeAudit(this.database, user.id, "memory.create", "memory", memory.id, { scope: memory.scope });
    return memory;
  }

  // 에이전트가 저장한다. 프로젝트 규칙은 바로 쓰고, 모든 프로젝트 규칙은 사용자가 확인해야 쓴다.
  // 프로젝트 지침 파일은 에이전트가 원래 고칠 수 있지만, 한 프로젝트에서 읽은 글이 다른 프로젝트까지 바꾸면 안 된다.
  remember(input: { text?: unknown; scope?: unknown }, chat: { id: number; project_id: number }): { memory: SharedMemory; notice: string } {
    const text = this.clean(input.text); const target = this.target(input.scope ?? "project", chat.project_id);
    const existing = this.rows(chat.project_id).find((row) => row.text === text && (row.project_id === null || row.project_id === target));
    const memory = existing ? this.view(existing) : this.insert(text, target, "agent", chat.id, target !== null);
    if (!existing) writeAudit(this.database, null, "memory.create", "memory", memory.id, { scope: memory.scope, chatId: chat.id, active: memory.active });
    return { memory, notice: !memory.active ? "저장했습니다. 모든 프로젝트에 적용하려면 사용자가 WAM의 지침 화면에서 확인해야 합니다." : existing ? "이미 저장된 규칙입니다." : "저장했습니다. 이 프로젝트에서 새로 시작하는 채팅부터 적용됩니다." };
  }

  update(id: number, input: { text?: unknown; scope?: unknown; active?: unknown }, projectId: number | null, user: AuthUser): SharedMemory {
    const row = this.find(id);
    const text = input.text === undefined ? row.text : this.clean(input.text);
    const target = input.scope === undefined ? row.project_id : this.target(input.scope, row.project_id ?? projectId);
    const active = input.active === undefined ? Boolean(row.active) : input.active === true;
    this.assertRoom(text, target, id);
    this.database.prepare("UPDATE shared_memories SET text = ?, project_id = ?, active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(text, target, active ? 1 : 0, id);
    writeAudit(this.database, user.id, "memory.update", "memory", id, { active });
    return this.view(this.find(id));
  }

  remove(id: number, user: AuthUser): void {
    this.find(id);
    this.database.prepare("DELETE FROM shared_memories WHERE id = ?").run(id);
    writeAudit(this.database, user.id, "memory.delete", "memory", id);
  }

  // 채팅에 넘길 글. 쓸 규칙이 없으면 빈 문자열이다.
  render(projectId: number): string {
    const rows = this.rows(projectId).filter((row) => row.active);
    if (!rows.length) return "";
    const section = (title: string, items: MemoryRow[]): string[] => items.length ? ["", `## ${title}`, ...items.map((row) => `- ${row.text.replace(/\r?\n/g, "\n  ")}${row.source === "agent" ? " (에이전트가 저장)" : ""}`)] : [];
    return ["# WAM 공용 기억", "사용자가 WAM에서 관리하는 작업 규칙과 결정입니다. 이 목록이 최신이며, 앞서 받은 공용 기억이 있으면 대신합니다.",
      "프로젝트의 지침이나 사용자가 지금 하는 말과 다르면 그쪽을 따르세요.",
      ...section("모든 프로젝트", rows.filter((row) => row.project_id === null)), ...section("이 프로젝트", rows.filter((row) => row.project_id !== null))].join("\n");
  }

  // 오케스트레이션을 켠 채팅에 늘 알려 둘 글(#417). 한 번만 알리면 대화를 요약할 때 사라져, 켜져 있어도 쓰지 않았다.
  private orchestrationRule(chatId: number): string {
    return this.database.prepare("SELECT 1 FROM chats WHERE id = ? AND orchestration_enabled = 1").get(chatId) ? ORCHESTRATION_RULE : "";
  }

  // Claude·Codex 시작 훅에 돌려줄 글. 대화를 요약한 뒤에도 다시 불린다.
  sessionContext(chatId: number, source: string | undefined): string {
    return [this.memoryContext(chatId, source), this.orchestrationRule(chatId)].filter(Boolean).join("\n\n");
  }

  // 이어서 연 대화에는 지운 규칙이 남아 있을 수 있어, 비었을 때도 알려준다.
  private memoryContext(chatId: number, source: string | undefined): string {
    const chat = this.database.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as { project_id: number } | undefined;
    if (!chat) return "";
    const text = this.render(chat.project_id);
    if (text || source === "startup" || source === "clear") return text;
    return this.database.prepare("SELECT 1 FROM sqlite_sequence WHERE name = 'shared_memories' AND seq > 0").get()
      ? "# WAM 공용 기억\n지금은 저장된 규칙이 없습니다. 앞서 받은 공용 기억은 더 따르지 않아도 됩니다." : "";
  }

  // 시작 훅으로 받지 못하는 공급자에는 실행 인자로 넘긴다. Grok은 대화를 처음 시작할 때 준 규칙을 끝까지 쓴다(실측).
  launchArgs(provider: Provider, projectId: number, chatId: number): string[] {
    if (provider !== "grok" && provider !== "antigravity") return [];
    const text = this.render(projectId); const rule = this.orchestrationRule(chatId);
    if (provider === "grok") return text || rule ? ["--rules", [text, rule].filter(Boolean).join("\n\n")] : [];
    // agy는 추가한 폴더의 AGENTS.md를 규칙으로 읽는다(실측). 사용자의 전역 지침 파일은 건드리지 않는다.
    return [...this.rulesFolder(String(projectId), text), ...this.rulesFolder(`chat-${chatId}`, rule)];
  }

  // 규칙을 적은 폴더를 넘기는 인자. 적을 것이 없으면 앞에 적은 파일을 지운다.
  private rulesFolder(name: string, text: string): string[] {
    const dir = path.join(this.dataDir, "shared-memory", name); const file = path.join(dir, "AGENTS.md");
    if (!text) { fs.rmSync(file, { force: true }); return []; }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${text}\n`, { mode: 0o600 });
    return ["--add-dir", dir];
  }

  private rows(projectId: number | null): MemoryRow[] {
    return this.database.prepare("SELECT * FROM shared_memories WHERE project_id IS NULL OR project_id = ? ORDER BY project_id IS NOT NULL, id").all(projectId) as MemoryRow[];
  }

  private find(id: number): MemoryRow {
    const row = this.database.prepare("SELECT * FROM shared_memories WHERE id = ?").get(id) as MemoryRow | undefined;
    if (!row) throw new TextError("저장된 규칙을 찾을 수 없습니다.", {}, 404);
    return row;
  }

  private insert(text: string, projectId: number | null, source: "user" | "agent", chatId: number | null, active: boolean): SharedMemory {
    this.assertRoom(text, projectId);
    const { lastInsertRowid } = this.database.prepare("INSERT INTO shared_memories(text, project_id, source, chat_id, active) VALUES (?, ?, ?, ?, ?)").run(text, projectId, source, chatId, active ? 1 : 0);
    return this.view(this.find(Number(lastInsertRowid)));
  }

  private clean(value: unknown): string {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) throw new TextError("규칙을 적어주세요.");
    if (text.length > MAX_MEMORY_TEXT) throw new TextError("규칙 하나는 {max}자까지 적을 수 있습니다.", { max: MAX_MEMORY_TEXT.toLocaleString() });
    if (containsSecret(text)) throw new TextError("비밀번호나 토큰으로 보이는 값이 있어 저장하지 않았습니다. 값을 빼고 적어주세요.");
    return text;
  }

  private target(scope: unknown, projectId: number | null): number | null {
    if (scope === "all") return null;
    if (scope !== "project") throw new TextError("적용 범위가 올바르지 않습니다.");
    if (projectId === null) throw new TextError("프로젝트를 먼저 골라주세요.");
    return projectId;
  }

  // 한 프로젝트가 받는 글의 크기(모든 프로젝트 규칙 포함). 확인 전인 규칙도 세어 끝없이 쌓이지 않게 한다.
  usedBytes(projectId: number | null, except = 0): number {
    return this.rows(projectId).filter((row) => row.id !== except).reduce((total, row) => total + Buffer.byteLength(row.text) + ITEM_OVERHEAD, 0);
  }

  private assertRoom(text: string, projectId: number | null, except = 0): void {
    // 모든 프로젝트 규칙은 규칙이 가장 많은 프로젝트에도 들어가야 한다.
    const projects = projectId === null ? (this.database.prepare("SELECT DISTINCT project_id FROM shared_memories WHERE project_id IS NOT NULL").pluck().all() as number[]) : [projectId];
    const used = Math.max(this.usedBytes(null, except), ...projects.map((id) => this.usedBytes(id, except)));
    if (used + Buffer.byteLength(text) + ITEM_OVERHEAD > MAX_MEMORY_BYTES) throw new TextError("공용 기억이 가득 찼습니다. 안 쓰는 규칙을 지우거나 짧게 줄여주세요.");
  }

  private view(row: MemoryRow): SharedMemory {
    return { id: row.id, text: row.text, scope: row.project_id === null ? "all" : "project", source: row.source, chatId: row.chat_id, active: Boolean(row.active), createdAt: row.created_at, updatedAt: row.updated_at };
  }
}

// 시작 훅 응답을 만든다. Claude와 Codex만 이 응답을 문맥에 넣으며, Grok은 무시한다(설명서와 실측).
export function sharedMemoryHookOutput(memory: Pick<SharedMemoryService, "sessionContext">, provider: string, chatId: number | null | undefined, event: { hook_event_name?: string; source?: string }): Record<string, unknown> {
  if (event.hook_event_name !== "SessionStart" || !chatId || (provider !== "claude" && provider !== "codex")) return {};
  const additionalContext = memory.sessionContext(chatId, event.source);
  return additionalContext ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } } : {};
}
