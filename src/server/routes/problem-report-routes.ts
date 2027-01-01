import os from "node:os";
import { Router } from "express";
import { buildReport, issueUrl } from "../../../electron/problem-report.cjs";
import { requireAdmin, requireNonTemporarySession } from "../core/auth";
import type { AppDatabase } from "../core/database";
import { readRecentLogs, type LogKind } from "../core/logger";
import { phrase } from "../../shared/i18n";

const LOG_TITLES: Partial<Record<LogKind, string>> = { app: phrase("앱 기록"), server: phrase("서버 기록"), client: phrase("화면 기록") };

// 형식만으로는 알아볼 수 없는 이름(사용자, 컴퓨터, 프로젝트, 채팅 제목)을 모아 신고 내용에서 가린다.
function privateNames(database: AppDatabase): string[] {
  const column = (sql: string): string[] => (database.prepare(sql).pluck().all() as unknown[]).filter((item): item is string => typeof item === "string");
  return [
    os.hostname(), os.userInfo().username,
    ...column("SELECT username FROM users"), ...column("SELECT name FROM federation_nodes"), ...column("SELECT name FROM projects"),
    ...column("SELECT title FROM chats WHERE title IS NOT NULL ORDER BY id DESC LIMIT 500"),
  ];
}

// 개인정보를 가린 문제 신고 내용을 만든다(#181). 보내지는 않고 글만 돌려준다. 메인은 연결된 컴퓨터의 내용도 같은 경로로 받는다.
export function createProblemReportRouter(database: AppDatabase, app: { version: string; installKind: string }): Router {
  const router = Router();
  router.get("/admin/problem-report", requireAdmin, requireNonTemporarySession, (_request, response, next) => {
    readRecentLogs().then((logs) => {
      response.json({ report: buildReport({ ...app, release: os.release(), logs: logs.map(({ kind, text }) => ({ title: LOG_TITLES[kind] ?? kind, text })), names: privateNames(database) }) });
    }).catch(next);
  });
  // 사용자가 고친 내용으로 채워진 GitHub 신고 화면 주소를 만든다.
  router.post("/admin/problem-report/issue-url", requireAdmin, requireNonTemporarySession, (request, response) => {
    const report = request.body?.report;
    if (typeof report !== "string" || !report.trim() || report.length > 200_000) return response.status(400).json({ error: phrase("신고 내용을 확인해 주세요.") });
    response.json({ url: issueUrl(report) });
  });
  return router;
}
