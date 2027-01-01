import fs from "node:fs";
import path from "node:path";
import type { AuthUser, ChatRecord, Provider } from "../../shared/types";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import type { ProviderAdapter } from "../providers/provider";
import type { GitWorkspaceService } from "./git-workspaces";
import type { RealtimeHub } from "./realtime";
import { TextError } from "../core/text-error";

export interface ChatMoveResult { chatId: number; path: string; branch: string | null; state: "moved" | "scheduled" }

interface MoveRow { chat_id: number; from_path: string; to_path: string; by_agent: number }

export interface ChatMoveDependencies {
  database: AppDatabase;
  adapters: ProviderAdapter[];
  workspaces: Pick<GitWorkspaceService, "findWorktree" | "assignWorkspace" | "workspacePath">;
  sessions: { start(chatId: number, resume?: boolean): void; stop(chatId: number, user: AuthUser | null, keepEmpty?: boolean): Promise<void> };
  hasBackgroundWork: (chatId: number) => boolean;
  realtime: Pick<RealtimeHub, "broadcast">;
  // 에이전트가 요청한 이동을 사용자에게 묻는다. expired는 제때 답을 받지 못한 것이다(#432).
  approve: (chatId: number, folder: string) => Promise<"allowed" | "declined" | "expired">;
  // 에이전트가 스스로 옮겼을 때 하던 일을 이어가게 하는 메시지를 보낸다.
  notifyAgent: (chatId: number, text: string) => void;
}

const POLL_MS = 2_000;

// 대화를 이어 가면서 채팅의 작업 폴더를 같은 저장소의 다른 worktree로 옮긴다(#267).
// CLI는 시작할 때의 폴더에서 일하므로, 답변과 뒤에서 도는 작업이 없을 때 껐다가 새 폴더에서 다시 켠다.
export class ChatMoveService {
  private timer?: NodeJS.Timeout;
  private readonly moving = new Set<number>();
  private readonly asking = new Set<number>();
  // 사용자가 허용한 이동. 서버를 다시 시작하면 다시 묻는다.
  private readonly approved = new Map<number, string>();

  constructor(private readonly dependencies: ChatMoveDependencies) {}

  start(): void {
    this.timer = setInterval(() => void this.applyPending(), POLL_MS);
    this.timer.unref();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // 이동을 요청한다. 지금 옮길 수 있으면 바로 옮기고, 일하는 중이면 끝난 뒤에 옮긴다.
  async request(chatId: number, folder: string, user: AuthUser | null): Promise<ChatMoveResult> {
    const { database, workspaces } = this.dependencies;
    const target = await workspaces.findWorktree(this.chat(chatId).project_id, folder);
    if (!target) throw new TextError("이 프로젝트의 Git worktree가 아닙니다. 같은 저장소에서 `git worktree add`로 만든 폴더만 옮길 수 있습니다.");
    // 옮기는 중에 요청을 바꿔 적으면, 옮기던 것이 끝나면서 새 요청까지 끝난 것으로 표시된다.
    if (this.moving.has(chatId)) throw new TextError("이 채팅은 지금 작업 폴더를 옮기는 중입니다. 끝난 뒤 다시 시도하세요.");
    // 확인하는 사이에 다른 이동이 끝났을 수 있어 지금 자리를 다시 읽는다.
    const chat = this.chat(chatId);
    const from = chat.worktree_path ?? workspaces.workspacePath(chat.project_id, null);
    if (path.resolve(from) === target.path) {
      this.cancel(chatId);
      return { chatId, path: target.path, branch: target.branch, state: "moved" };
    }
    database.prepare(`INSERT INTO chat_moves(chat_id, from_path, to_path, by_agent, status, updated_at) VALUES (?, ?, ?, ?, 'pending', CURRENT_TIMESTAMP)
      ON CONFLICT(chat_id) DO UPDATE SET from_path = excluded.from_path, to_path = excluded.to_path, by_agent = excluded.by_agent, status = 'pending', error = NULL, updated_at = CURRENT_TIMESTAMP`)
      .run(chatId, from, target.path, user ? 0 : 1);
    writeAudit(database, user?.id ?? null, "chat.workspace.move_request", "chat", chatId, { path: target.path });
    // 에이전트의 요청은 답변 도중에 오므로, 상태 표시가 늦더라도 그 답변이 끝난 뒤에 옮긴다.
    const moved = user !== null && await this.apply(chatId);
    this.dependencies.realtime.broadcast("chat_workspace", { chatId });
    return { chatId, path: target.path, branch: target.branch, state: moved ? "moved" : "scheduled" };
  }

  // 아직 옮기지 않은 요청을 취소한다.
  cancel(chatId: number): void {
    if (this.moving.has(chatId)) return;
    if (this.dependencies.database.prepare("DELETE FROM chat_moves WHERE chat_id = ? AND status <> 'done'").run(chatId).changes) this.dependencies.realtime.broadcast("chat_workspace", { chatId });
  }

  // 기다리던 채팅이 쉬고 있으면 옮긴다.
  async applyPending(): Promise<void> {
    const rows = this.dependencies.database.prepare("SELECT chat_id FROM chat_moves WHERE status = 'pending'").all() as Array<{ chat_id: number }>;
    for (const row of rows) await this.apply(row.chat_id);
  }

  private chat(chatId: number): ChatRecord {
    const chat = this.dependencies.database.prepare("SELECT * FROM chats WHERE id = ?").get(chatId) as ChatRecord | undefined;
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.");
    return chat;
  }

  // 끄면 잃을 일이 남았는지 본다. 답변, 승인 대기, 한도 대기, 뒤에서 도는 작업이 있으면 기다린다.
  private canMove(chat: ChatRecord): boolean {
    if (["stopped", "error"].includes(chat.status)) return true;
    const { database } = this.dependencies;
    return chat.status === "running" && !chat.busy
      && !database.prepare("SELECT 1 FROM approvals WHERE chat_id = ? AND status = 'pending'").get(chat.id)
      && !database.prepare("SELECT 1 FROM rate_limit_waits WHERE chat_id = ?").get(chat.id)
      && !this.dependencies.hasBackgroundWork(chat.id);
  }

  private async apply(chatId: number): Promise<boolean> {
    const { database, adapters, sessions, workspaces, realtime } = this.dependencies;
    const move = database.prepare("SELECT * FROM chat_moves WHERE chat_id = ? AND status = 'pending'").get(chatId) as MoveRow | undefined;
    const chat = this.chat(chatId);
    if (!move || this.moving.has(chatId) || !this.canMove(chat)) return false;
    if (move.by_agent && this.approved.get(chatId) !== move.to_path) {
      void this.askUser(chatId, move.to_path);
      return false;
    }
    this.approved.delete(chatId);
    this.moving.add(chatId);
    const running = chat.status === "running";
    try {
      if (!fs.existsSync(move.to_path)) throw new TextError("옮길 작업 폴더가 없어졌습니다.");
      if (running) await sessions.stop(chatId, null, true);
      const adapter = adapters.find((item) => item.id === chat.provider as Provider);
      const historyFile = chat.provider_session_id && chat.history_file
        ? adapter?.relocateSession?.({ sessionId: chat.provider_session_id, historyFile: chat.history_file }, move.from_path, move.to_path) ?? null : null;
      if (historyFile) database.prepare("UPDATE chats SET history_file = ? WHERE id = ?").run(historyFile, chatId);
      this.copyAttachments(chatId, move);
      await workspaces.assignWorkspace(chat.project_id, chatId, move.to_path);
      database.prepare("UPDATE chat_moves SET status = 'done', updated_at = CURRENT_TIMESTAMP WHERE chat_id = ?").run(chatId);
      writeAudit(database, null, "chat.workspace.move", "chat", chatId, { from: move.from_path, to: move.to_path });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      database.prepare("UPDATE chat_moves SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE chat_id = ?").run(message, chatId);
      if (running) this.resume(chatId);
      realtime.broadcast("chat_workspace", { chatId, error: message });
      this.moving.delete(chatId);
      if (move.by_agent) this.dependencies.notifyAgent(chatId, `[WAM] 작업 폴더를 옮기지 못했습니다: ${message}`);
      return false;
    }
    if (running) this.resume(chatId);
    this.moving.delete(chatId);
    realtime.broadcast("chat_workspace", { chatId });
    if (move.by_agent) this.dependencies.notifyAgent(chatId, `[WAM] 이 채팅의 작업 폴더를 ${move.to_path} (으)로 옮겼습니다. 하던 작업이 남았으면 이 폴더에서 이어서 진행하세요.`);
    return true;
  }

  // 턴이 끝난 뒤 카드로 묻는다. 허용하면 다음 확인 때 옮기고, 거부하면 요청을 지우고 에이전트에게 알린다.
  private async askUser(chatId: number, folder: string): Promise<void> {
    if (this.asking.has(chatId)) return;
    this.asking.add(chatId);
    try {
      const answer = await this.dependencies.approve(chatId, folder);
      if (answer === "allowed") { this.approved.set(chatId, folder); return; }
      const removed = this.dependencies.database.prepare("DELETE FROM chat_moves WHERE chat_id = ? AND to_path = ? AND status = 'pending'").run(chatId, folder).changes;
      this.dependencies.realtime.broadcast("chat_workspace", { chatId });
      if (removed) this.dependencies.notifyAgent(chatId, answer === "expired"
        ? `[WAM] ${folder} (으)로 옮겨도 되는지 물었지만 사용자의 답이 아직 없어 옮기지 않았습니다. 거부한 것은 아닙니다. 지금 작업 폴더에서 계속하세요. 사용자가 돌아와 다시 묻기를 누르면 글이 옵니다.`
        : `[WAM] 사용자가 ${folder} (으)로 옮기는 것을 허용하지 않았습니다. 지금 작업 폴더에서 계속하고, 필요하면 사용자에게 물어보세요.`);
    } finally {
      this.asking.delete(chatId);
    }
  }

  // 켜져 있던 채팅은 다시 켠다. 켜지 못한 이유는 채팅 상태에 남는다.
  private resume(chatId: number): void {
    try { this.dependencies.sessions.start(chatId, true); } catch { /* start가 오류 상태를 저장한다. */ }
  }

  // 대화에 적힌 첨부 경로는 작업 폴더 기준이라, 옮긴 뒤에도 열리도록 이 채팅의 첨부를 함께 둔다.
  private copyAttachments(chatId: number, move: MoveRow): void {
    const [from, to] = [move.from_path, move.to_path].map((folder) => path.join(folder, ".web-agent-manager-uploads", String(chatId)));
    if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: false });
  }
}
