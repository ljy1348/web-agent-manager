import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import type { AppDatabase } from "../src/server/core/database";
import { createComputerManageRouter } from "../src/server/routes/computer-manage-routes";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

// 감사 기록과 자료 폴더를 가진 작은 서버를 띄운다.
async function start(role = "admin"): Promise<(name: string) => Promise<{ status: number; body: any }>> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-manage-"));
  const database = new Database(path.join(dataDir, "web-agent-manager.sqlite"));
  database.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT); INSERT INTO users VALUES (1, 'admin');
    CREATE TABLE projects(id INTEGER PRIMARY KEY, active INTEGER); INSERT INTO projects VALUES (1, 1), (2, 0), (3, 3);
    CREATE TABLE chats(id INTEGER PRIMARY KEY, project_id INTEGER); INSERT INTO chats VALUES (1, 1), (2, 1), (3, 2), (4, 3);
    CREATE TABLE audit_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT, target_type TEXT, target_id TEXT, details TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  `);
  const insert = database.prepare("INSERT INTO audit_logs(user_id, action, target_type, target_id, details) VALUES (?, ?, 'project', ?, ?)");
  for (let index = 1; index <= 60; index += 1) insert.run(index === 60 ? null : 1, index === 7 ? "file.move" : "file.write", String(index), JSON.stringify({ path: `100%_${index}` }));
  fs.mkdirSync(path.join(dataDir, "logs/deep"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "logs/a.log"), "12345");
  fs.writeFileSync(path.join(dataDir, "logs/deep/b.log"), "123");
  const app = express();
  app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "admin", role } as never; next(); });
  app.use(createComputerManageRouter(database as unknown as AppDatabase, {
    dataDir,
    terminal: (chatId) => {
      if (chatId !== 1) throw new Error("실행 중인 터미널이 없어 스냅샷을 찍을 수 없습니다.");
      return { capturedAt: "2026-12-28T00:00:00.000Z", screen: "❯ 작업 중", classification: { isBusy: true }, chat: { historyFile: "/비밀/경로" } } as never;
    },
  }));
  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => { server.close(); database.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return async (name) => { const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${name}`); return { status: response.status, body: await response.json() }; };
}

describe("컴퓨터 관리 조회 (#299)", () => {
  it("감사 기록을 최근 것부터 나눠 주고, 찾을 말의 %와 _는 글자 그대로 찾는다", async () => {
    const get = await start();
    const first = (await get("/admin/audit-logs")).body;
    expect(first.logs).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    expect(first.logs.slice(0, 2)).toMatchObject([{ id: 60, username: null }, { id: 59, username: "admin" }]);
    const second = (await get(`/admin/audit-logs?before=${first.logs.at(-1).id}`)).body;
    expect([second.hasMore, second.logs.length]).toEqual([false, 10]);
    expect((await get("/admin/audit-logs?q=file.move")).body.logs.map((log: any) => log.id)).toEqual([7]);
    expect((await get(`/admin/audit-logs?q=${encodeURIComponent("100%_12")}`)).body.logs.map((log: any) => log.id)).toEqual([12]);
    expect((await get(`/admin/audit-logs?q=${encodeURIComponent("%%")}`)).body.logs).toEqual([]);
  });

  it("터미널 화면은 글자만 주고 내부 경로는 주지 않으며, 자료의 양을 센다", async () => {
    const get = await start();
    expect((await get("/chats/1/terminal-screen")).body).toEqual({ capturedAt: "2026-12-28T00:00:00.000Z", screen: "❯ 작업 중", busy: true });
    expect((await get("/chats/2/terminal-screen")).status).toBe(400);
    // 다른 컴퓨터에 빌려준 브라우저 자리는 채팅이 아니다(#396).
    const { body } = await get("/admin/data-summary");
    expect(body.counts).toEqual({ projects: 1, chats: 3, auditLogs: 60 });
    expect(body.databaseBytes).toBeGreaterThan(0);
    expect(body.folders[0]).toEqual({ name: "logs", bytes: 8, partial: false });
  });

  it("관리자가 아니면 볼 수 없다", async () => {
    const get = await start("viewer");
    for (const name of ["/admin/audit-logs", "/admin/data-summary", "/chats/1/terminal-screen"]) expect((await get(name)).status, name).toBe(403);
  });
});
