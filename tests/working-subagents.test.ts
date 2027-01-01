import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { chatActivity } from "../src/client/lib/approvals";
import { remoteDelegationActivity } from "../src/client/components/SubagentManager";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { listRemoteDelegations } from "../src/server/services/remote-delegation";
import { workingSubagentCounts } from "../src/server/services/working-subagents";

let dir: string;
let database: AppDatabase;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "working-subagents-"));
  database = openDatabase({ dataDir: dir } as AppConfig);
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'shop', ?)").run(dir);
});
afterEach(() => { database.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const chat = (id: number, status: string, busy = 0): void => { database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy) VALUES (?, 1, 'claude', ?, ?, 't', ?)").run(id, `t${id}`, status, busy); };
const delegate = (id: string, source: number, target: number, status = "sent", completed: string | null = null): void => {
  database.prepare("INSERT INTO delegations(id, source_chat_id, target_chat_id, prompt, idempotency_key, status, completed_at) VALUES (?, ?, ?, '일', ?, ?, ?)").run(id, source, target, id, status, completed);
};

it("다른 컴퓨터에 맡겨 일하는 중인 작업도 세고, 끝났거나 답을 기다리거나 끊긴 것은 세지 않는다(#261)", () => {
  chat(1, "running");
  const remote = (id: string, status: string, extra: { question?: string; offline?: string; stopped?: string } = {}): void => {
    database.prepare("INSERT INTO remote_delegations(id, idempotency_key, source_chat_id, project_id, node_id, node_name, provider, prompt, request_json, status, question, offline_since, stop_requested_at, created_at, updated_at) VALUES (?, ?, 1, 1, 'n', '맥', 'antigravity', '일', '{}', ?, ?, ?, ?, 'x', 'x')")
      .run(id, id, status, extra.question ?? null, extra.offline ?? null, extra.stopped ?? null);
  };
  remote("a", "sent"); remote("b", "pending"); remote("c", "completed"); remote("d", "failed");
  remote("e", "sent", { question: "어느 쪽으로 할까요?" }); remote("f", "sent", { offline: "x" }); remote("g", "sent", { stopped: "x" });
  const rows = database.prepare("SELECT * FROM chats WHERE id = 1").all() as Array<Record<string, unknown>>;
  expect(workingSubagentCounts(database, { workingCountsForChats: () => ({ 1: 1 }) }, rows)).toEqual({ 1: 3 });
  const items = database.prepare("SELECT *, question AS open_question FROM remote_delegations").all() as Array<Record<string, unknown>>;
  expect(items.filter((item) => remoteDelegationActivity(item).className === "working").map((item) => item.id)).toEqual(["a", "b"]);
});

it("다른 프로젝트로 맡긴 원격 작업도 맡긴 채팅의 프로젝트에 보인다(#315)", () => {
  database.prepare("INSERT INTO projects(id, name, path) VALUES (2, '프로젝트 없음', ?), (3, 'other', ?)").run(`${dir}/2`, `${dir}/3`);
  chat(1, "running");
  database.prepare("INSERT INTO remote_delegations(id, idempotency_key, source_chat_id, project_id, node_id, node_name, provider, prompt, request_json, status, created_at, updated_at) VALUES ('a', 'a', 1, 2, 'n', '맥', 'codex', '일', '{}', 'sent', 'x', 'x')").run();
  const ids = (projectId: number): unknown[] => (listRemoteDelegations(database, projectId) as Array<{ id: string }>).map((item) => item.id);
  expect([ids(1), ids(2), ids(3)]).toEqual([["a"], ["a"], []]);
  // 끝난 작업이 많아도 진행 중인 것은 밀려나지 않는다.
  const done = database.prepare("INSERT INTO remote_delegations(id, idempotency_key, source_chat_id, project_id, node_id, node_name, provider, prompt, request_json, status, created_at, updated_at) VALUES (?, ?, 1, 2, 'n', '맥', 'codex', '일', '{}', 'completed', 'y', 'y')");
  for (let index = 0; index < 60; index += 1) done.run(`d${index}`, `d${index}`);
  expect(ids(1)[0]).toBe("a");
});

it("맡긴 채팅과 CLI 자체 서브 에이전트를 합쳐 세고, 어느 프로젝트에서 봐도 작업 중으로 보인다(#229)", () => {
  chat(1, "running"); chat(2, "running"); chat(3, "stopped");
  chat(11, "running", 1); chat(12, "running", 1); chat(13, "running", 0); chat(14, "running", 1);
  delegate("a", 1, 11);
  delegate("b", 1, 12, "sent", "2026-12-25 00:00:00");
  delegate("c", 1, 13);
  delegate("d", 3, 14);
  const rows = database.prepare("SELECT * FROM chats WHERE id IN (1, 2, 3)").all() as Array<Record<string, unknown>>;
  const asked: unknown[] = [];
  const counts = workingSubagentCounts(database, { workingCountsForChats: (chats) => { asked.push(...chats.map((item) => item.id)); return { 1: 2 }; } }, rows);
  expect(counts).toEqual({ 1: 3 });
  expect(asked).toEqual([1, 2]);
  expect(chatActivity({ ...rows[0], working_subagents: counts[1] }, [])).toEqual({ label: "뒤에서 작업중 3", className: "background" });
  expect(chatActivity({ ...rows[1], working_subagents: 0 }, []).className).toBe("idle");
  expect(chatActivity({ ...rows[2], working_subagents: 1 }, []).className).toBe("stopped");
});
