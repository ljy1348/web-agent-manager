import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { createOperationsRouter } from "../src/server/routes/operations-routes";

it("승인에 쓴 답은 글자 수만 남기고, 예전에 남은 답도 지운다", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-answer-")); const config = { dataDir } as unknown as AppConfig; let database = openDatabase(config);
  const details = (): unknown[] => (database.prepare("SELECT details FROM audit_logs ORDER BY id").pluck().all() as string[]).map((text) => JSON.parse(text));
  try {
    const app = express(); app.use(express.json()); app.use((request: any, _response, next) => { request.authUser = { id: null, username: "admin", role: "admin" }; next(); }); const decide = vi.fn();
    app.use(createOperationsRouter(database, { decide } as never, {} as never, {} as never, {} as never, {} as never, [], {} as never, undefined as never, {} as never)); const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const send = (body: object): Promise<Response> => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/approvals/a1/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await send({ decision: "accept", answer: " 비밀번호1234 " })).status).toBe(204); expect((await send({ decision: "decline" })).status).toBe(204); server.close();
    expect(decide).toHaveBeenCalledWith("a1", "accept", expect.anything(), "비밀번호1234"); expect(details()).toEqual([{ decision: "accept", answerLength: 8 }, { decision: "decline" }]);
    // 예전 버전이 남긴 기록
    database.prepare("DELETE FROM audit_logs").run(); const add = database.prepare("INSERT INTO audit_logs(action, target_type, target_id, details) VALUES (?, 'approval', 'a', ?)");
    add.run("approval.decide", JSON.stringify({ decision: "accept", answer: "옛 비밀" })); add.run("approval.decide", JSON.stringify({ decision: "cancel" })); add.run("other", JSON.stringify({ answer: "다른 기록" })); database.close();
    database = openDatabase(config); expect(details()).toEqual([{ decision: "accept", answerLength: 4 }, { decision: "cancel" }, { answer: "다른 기록" }]);
  } finally { database.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
