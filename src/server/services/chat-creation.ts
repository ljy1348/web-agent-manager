import crypto from "node:crypto";
import type { Provider } from "../../shared/types";
import type { AppDatabase } from "../core/database";
import { createProjectlessWorkspace } from "./projectless";
import type { SessionManager } from "./session-manager";

export interface NewChatInput {
  project: { id: number; path: string; projectless: number };
  provider: Provider;
  label: string;
  accountId: number;
  gitBranch?: string | null;
  preset?: { versionId: string; config: string; model: string | null } | null;
}

// 사용자가 시작하는 새 채팅을 만들고 CLI를 띄운다. 웹과 메신저(#166)가 함께 쓴다.
export function createUserChat(database: AppDatabase, sessions: Pick<SessionManager, "start">, input: NewChatInput): number {
  const placeholder = `pending_${crypto.randomUUID().replaceAll("-", "")}`;
  const result = database.prepare(`
    INSERT INTO chats(project_id, provider, account_id, tmux_name, status, title, git_branch, preset_version_id, preset_config_json, model)
    VALUES (?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?)
  `).run(
    input.project.id, input.provider, input.accountId, placeholder, `새 ${input.label} 채팅`, input.gitBranch ?? null,
    input.preset?.versionId ?? null, input.preset?.config ?? null, input.preset?.model ?? null,
  );
  const chatId = Number(result.lastInsertRowid);
  database.prepare("UPDATE chats SET tmux_name = ? WHERE id = ?").run(`web_agent_manager_chat_${chatId}`, chatId);
  if (input.project.projectless) {
    try {
      database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(createProjectlessWorkspace(input.project.path, chatId), chatId);
    } catch (error) {
      // 폴더를 못 만들면 실행할 수 없는 빈 채팅만 남으므로 되돌린다.
      database.prepare("DELETE FROM chats WHERE id = ?").run(chatId);
      throw error;
    }
  }
  sessions.start(chatId, false);
  return chatId;
}
