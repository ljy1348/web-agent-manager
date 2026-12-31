import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import { TextError } from "../core/text-error";

export type GrantKind = "computer" | "shell" | "site";
// brief는 저장하지 않아 브라우저를 끄면 없어지는 사이트 허용이다.
export interface ChatGrant { kind: GrantKind | "folder" | "attached-site"; target: string; name: string; brief?: true }

// 사용자가 채팅에 계속 허용한 컴퓨터, 터미널, 사이트(#387). 서버를 다시 켜도 남고, 사용자가 채팅 설정에서 거둔다.
// 사이트의 대상은 프로젝트의 브라우저마다 다르다. 이름과 거두는 때는 chat-browser.ts가 정한다.
export class ChatGrants {
  constructor(private readonly database: AppDatabase) {}

  // 허용의 번호를 준다. 없으면 null이다. 기다렸다가 실행하는 일은 이 번호를 적어 두고, 실행하기 바로 앞에서 그대로인지 본다.
  find(chatId: number, kind: GrantKind, target: string): number | null {
    return (this.database.prepare("SELECT id FROM chat_grants WHERE chat_id = ? AND kind = ? AND target = ?").get(chatId, kind, target) as { id: number } | undefined)?.id ?? null;
  }

  // 계속 허용한 것으로 적는다. 이미 있으면 그대로 둔다.
  add(chatId: number, kind: GrantKind, target: string): void {
    this.database.prepare("INSERT OR IGNORE INTO chat_grants(chat_id, kind, target) VALUES (?, ?, ?)").run(chatId, kind, target);
  }

  // 이 채팅에 허용한 대상
  targets(chatId: number, kind: GrantKind): string[] {
    return this.database.prepare("SELECT target FROM chat_grants WHERE chat_id = ? AND kind = ? ORDER BY id").pluck().all(chatId, kind) as string[];
  }

  // 이 채팅의 것만 거두고, 있었는지 알린다.
  remove(chatId: number, kind: GrantKind, target: string): boolean {
    return this.database.prepare("DELETE FROM chat_grants WHERE chat_id = ? AND kind = ? AND target = ?").run(chatId, kind, target).changes > 0;
  }

  // 그 글자로 시작하는 대상을 어느 채팅이 받았든 거둔다.
  dropStarting(kind: GrantKind, prefix: string): void {
    this.database.prepare("DELETE FROM chat_grants WHERE kind = ? AND substr(target, 1, ?) = ?").run(kind, prefix.length, prefix);
  }

  // 대상이 없어졌다. 어느 채팅이 받았든 거둔다.
  drop(kind: GrantKind, target: string): void {
    this.database.prepare("DELETE FROM chat_grants WHERE kind = ? AND target = ?").run(kind, target);
  }

  // 채팅 설정에 보일 목록. 이미 없는 컴퓨터와 터미널은 넣지 않는다. 사이트는 chat-browser.ts가 보탠다.
  list(chatId: number): ChatGrant[] {
    return this.database.prepare(`
      SELECT g.kind, g.target, COALESCE(n.name, CAST(s.number AS TEXT)) AS name FROM chat_grants g
        LEFT JOIN federation_nodes n ON g.kind = 'computer' AND n.id = g.target
        LEFT JOIN chat_shells s ON g.kind = 'shell' AND s.id = g.target
        WHERE g.chat_id = @chatId AND (n.id IS NOT NULL OR s.id IS NOT NULL)
      UNION ALL SELECT 'folder', path, path FROM chat_allowed_folders WHERE chat_id = @chatId
      ORDER BY 1, 3`).all({ chatId }) as ChatGrant[];
  }

  // 사용자가 허용 하나를 거둔다. 다음부터 다시 묻는다.
  revoke(chatId: number, kind: unknown, target: unknown, userId: number): void {
    if (typeof kind !== "string" || typeof target !== "string") throw new TextError("거둘 허용을 확인해 주세요.");
    const { changes } = kind === "folder" ? this.database.prepare("DELETE FROM chat_allowed_folders WHERE chat_id = ? AND path = ?").run(chatId, target)
      : this.database.prepare("DELETE FROM chat_grants WHERE chat_id = ? AND kind = ? AND target = ?").run(chatId, kind, target);
    if (changes) writeAudit(this.database, userId, "chat.grant_revoke", "chat", String(chatId), { kind });
  }
}
