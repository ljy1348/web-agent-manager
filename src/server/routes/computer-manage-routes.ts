import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import { requireAdmin, requireNonTemporarySession } from "../core/auth";
import type { AppDatabase } from "../core/database";
import { SEAT_PROJECT } from "../../shared/browser-seat";
import type { TerminalDiagnosticSnapshot } from "../services/session-manager";

const AUDIT_PAGE_SIZE = 50;
const DATA_FOLDERS = ["logs", "session-backups", "full-backups", "browser-profiles", "browser-app"];
const DATABASES = ["web-agent-manager.sqlite", "history-messages.sqlite", "chat-search.sqlite"];
const MAX_COUNTED_FILES = 20_000;

// 폴더 안 파일 크기의 합. 파일이 아주 많으면 서버가 멈추지 않게 도중에 그만두고 그렇다고 알린다.
async function folderSize(folder: string): Promise<{ bytes: number; partial: boolean }> {
  let bytes = 0;
  let seen = 0;
  const waiting = [folder];
  while (waiting.length) {
    const current = waiting.pop()!;
    for (const entry of await fs.promises.readdir(current, { withFileTypes: true }).catch(() => [])) {
      if (++seen > MAX_COUNTED_FILES) return { bytes, partial: true };
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) waiting.push(target);
      else if (entry.isFile()) bytes += (await fs.promises.stat(target).catch(() => null))?.size ?? 0;
    }
  }
  return { bytes, partial: false };
}

// 메인에서 이 컴퓨터를 관리할 때 쓰는 조회 API(#299). 값을 바꾸지 않는다.
export function createComputerManageRouter(database: AppDatabase, options: { dataDir: string; terminal: (chatId: number) => TerminalDiagnosticSnapshot }): Router {
  const router = Router();
  // 채팅 터미널에 지금 보이는 화면. 터미널에 붙지 않아 크기가 바뀌거나 입력이 들어가지 않는다.
  router.get("/chats/:id/terminal-screen", requireAdmin, (request, response, next) => {
    try {
      const { capturedAt, screen, classification } = options.terminal(Number(request.params.id));
      response.json({ capturedAt, screen, busy: classification.isBusy });
    } catch (error) { next(error); }
  });
  // 누가 언제 무엇을 바꿨는지 최근 것부터 돌려준다.
  router.get("/admin/audit-logs", requireAdmin, requireNonTemporarySession, (request, response) => {
    const before = Number(request.query.before);
    const search = typeof request.query.q === "string" ? request.query.q.trim().slice(0, 100) : "";
    const like = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = database.prepare(`
      SELECT a.id, a.action, a.target_type, a.target_id, a.details, a.created_at, u.username
      FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.id < ? AND (? = '' OR a.action LIKE ? ESCAPE '\\' OR a.target_id LIKE ? ESCAPE '\\' OR a.details LIKE ? ESCAPE '\\' OR u.username LIKE ? ESCAPE '\\')
      ORDER BY a.id DESC LIMIT ?
    `).all(Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, search, like, like, like, like, AUDIT_PAGE_SIZE + 1) as Array<Record<string, unknown>>;
    response.json({ logs: rows.slice(0, AUDIT_PAGE_SIZE), hasMore: rows.length > AUDIT_PAGE_SIZE });
  });
  // 저장된 자료의 양. 내용은 담지 않는다.
  router.get("/admin/data-summary", requireAdmin, requireNonTemporarySession, async (_request, response, next) => {
    try {
      const count = (sql: string): number => (database.prepare(sql).get() as { count: number }).count;
      const databaseBytes = DATABASES.flatMap((name) => [name, `${name}-wal`]).reduce((total, name) => total + (fs.statSync(path.join(options.dataDir, name), { throwIfNoEntry: false })?.size ?? 0), 0);
      const folders = [];
      for (const name of DATA_FOLDERS) folders.push({ name, ...await folderSize(path.join(options.dataDir, name)) });
      response.json({
        counts: { projects: count("SELECT COUNT(*) AS count FROM projects WHERE active = 1"), chats: count(`SELECT COUNT(*) AS count FROM chats WHERE project_id NOT IN (SELECT id FROM projects WHERE active = ${SEAT_PROJECT})`), auditLogs: count("SELECT COUNT(*) AS count FROM audit_logs") },
        databaseBytes, folders,
      });
    } catch (error) { next(error); }
  });
  return router;
}
