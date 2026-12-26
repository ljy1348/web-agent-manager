import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { createAgentDelegationRouter } from "../src/server/routes/agent-delegation-routes";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { ApprovalService } from "../src/server/services/approval";
import { listOpenSourceDelegations, HistorySynchronizer } from "../src/server/services/history-sync";
import { HistoryCache } from "../src/server/services/history-cache";
import type { Notifier } from "../src/server/services/notifier";
import type { RealtimeHub } from "../src/server/services/realtime";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const PROMPT = "읽기 전용 검토입니다. 어떤 파일도 고치지 마세요. 로그인 흐름을 확인하세요.";
const at = (seconds: number): string => new Date(Date.parse("2026-12-24T10:00:00.000Z") + seconds * 1000).toISOString();

// Claude 앱과 Codex가 함께 있는 컴퓨터를 흉내 낸다.
function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-command-"))); roots.push(root);
  const claudeRoot = path.join(root, ".claude/projects"); const codexRoot = path.join(root, ".codex/sessions");
  for (const dir of ["app", "worktree", "data", "Projects"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const config = { rootDir: root, homeDir: root, dataDir: path.join(root, "data"), projectsDir: path.join(root, "Projects"), allowedRoots: [root], showExternalChats: true } as unknown as AppConfig;
  const database = openDatabase(config); const notified: string[] = [];
  const realtime = { broadcast: () => undefined } as unknown as RealtimeHub;
  const notifications: Notifier = { notify: async (id: string) => { notified.push(id); } } as unknown as Notifier;
  const claude = Object.assign(new ClaudeAdapter("", {}), { historyRoot: claudeRoot }); const codex = Object.assign(new CodexAdapter(), { historyRoot: codexRoot });
  const create = () => new HistorySynchronizer(config, database, [codex, claude], realtime, notifications, new HistoryCache(), new ApprovalService(config, database, realtime, notifications), new AgentAccountService(config, database));
  const write = (file: string, records: object[], seconds: number): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join("")); fs.utimesSync(file, new Date(at(seconds)), new Date(at(seconds)));
  };
  // Claude가 명령 하나를 실행하고 결과를 받은 대화를 쓴다.
  const claudeRuns = (id: string, command: string, called: number, finished: number, output = "끝"): void => write(path.join(claudeRoot, "p", `${id}.jsonl`), [
    { type: "user", uuid: `${id}-u`, message: { role: "user", content: `${id} 검토해줘` }, timestamp: at(0) },
    { type: "assistant", uuid: `${id}-c`, message: { id: `${id}-m`, role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: `${id}-t`, name: "Bash", input: { command } }] }, timestamp: at(called) },
    { type: "user", uuid: `${id}-r`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `${id}-t`, content: output }] }, timestamp: at(finished) },
    { type: "assistant", uuid: `${id}-a`, message: { id: `${id}-n`, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "정리했습니다" }] }, timestamp: at(finished + 5) },
  ].map((record) => ({ ...record, sessionId: id, cwd: path.join(root, "app") })), finished + 5);
  const codexRun = (id: string, started: number, source = "exec", prompt = PROMPT): void => write(path.join(codexRoot, "2026/12/24", `rollout-2026-12-24T10-00-00-${id}.jsonl`), [
    { type: "session_meta", payload: { id, cwd: path.join(root, "worktree"), timestamp: at(started), originator: "codex_exec", source } },
    { type: "response_item", payload: { type: "message", id: `${id}-u`, role: "user", content: [{ type: "input_text", text: prompt }] } },
    { type: "response_item", payload: { type: "message", id: `${id}-a`, role: "assistant", content: [{ type: "output_text", text: "문제 없음" }] } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ].map((record) => ({ timestamp: at(started + 1), ...record })), started + 20);
  // Codex 채팅별로 목록에 보이는지와 시킨 대화를 돌려준다.
  const links = (): Record<string, string> => Object.fromEntries((database.prepare(`
    SELECT c.provider_session_id AS id, c.origin, s.provider_session_id AS source FROM chats c
    LEFT JOIN delegations d ON d.target_chat_id = c.id LEFT JOIN chats s ON s.id = d.source_chat_id WHERE c.provider = 'codex' ORDER BY 1
  `).all() as Array<{ id: string; origin: string; source: string | null }>).map((row) => [row.id, `${row.origin}:${row.source ?? "없음"}`]));
  return { root, database, create, claudeRuns, codexRun, links, notified };
}

describe("에이전트가 직접 실행한 codex exec (#201)", () => {
  it("명령에 적은 문장이나 결과의 세션 번호로 시킨 채팅에 묶는다", () => {
    const { create, claudeRuns, codexRun, links } = setup();
    claudeRuns("review", `cd ../worktree && codex exec -s read-only "$(cat <<'EOF'\n${PROMPT.replace(". ", ".\n")}\nEOF\n)"`, 10, 40);
    claudeRuns("other", "codex exec --json - < /tmp/task.md", 10, 40, "session id: by-id");
    codexRun("by-prompt", 12); codexRun("by-id", 12, "exec", "파일에 적어 둔 다른 작업을 처리해 주세요");
    create().syncAll(false);
    expect(links()).toEqual({ "by-id": "delegation:other", "by-prompt": "delegation:review" });
  });

  it("문장이 명령에 없으면 실행 시각으로 찾고, 후보가 둘이면 묶지 않는다", () => {
    const one = setup();
    one.claudeRuns("only", "codex exec - < /tmp/task.md", 10, 40); one.claudeRuns("quiet", "npm test", 10, 40); one.codexRun("run", 12);
    // 명령이 끝나고 한참 뒤에 시작한 실행은 그 명령이 만든 것이 아니다.
    one.codexRun("later", 200);
    one.create().syncAll(false);
    expect(one.links()).toEqual({ later: "user:없음", run: "delegation:only" });
    const two = setup();
    two.claudeRuns("first", "codex exec - < /tmp/a.md", 10, 40); two.claudeRuns("second", "codex exec - < /tmp/b.md", 11, 40); two.codexRun("run", 12);
    two.create().syncAll(false);
    expect(two.links()).toEqual({ run: "user:없음" });
  });

  it("숨은 위임 채팅이 많아도 오래 이어지는 사용자 채팅에서 찾는다", () => {
    const { root, database, create, claudeRuns, codexRun, links } = setup();
    claudeRuns("source", `codex exec "${PROMPT}"`, 10, 4000); create().syncAll(false);
    const project = (database.prepare("SELECT project_id AS id FROM chats").get() as { id: number }).id;
    for (let index = 0; index < 120; index += 1) database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, origin, history_file, updated_at) VALUES (?, 'claude', ?, 'stopped', '위임', 'delegation', ?, ?)")
      .run(project, `hidden-${index}`, path.join(root, `none-${index}.jsonl`), at(20));
    codexRun("run", 12); create().syncAll(false);
    expect(links()).toEqual({ run: "delegation:source" });
  });

  it("Codex 앱에서 직접 쓴 대화와 사용자가 WAM에서 이어 쓴 실행은 목록에 남긴다", () => {
    const { database, create, claudeRuns, codexRun, links } = setup();
    codexRun("run", 12); codexRun("app", 13, "vscode"); create().syncAll(false);
    expect(links()).toEqual({ app: "user:없음", run: "user:없음" });
    database.prepare("UPDATE chats SET last_user_activity_at = ? WHERE provider_session_id = 'run'").run(at(100));
    claudeRuns("source", `codex exec "${PROMPT}"`, 10, 40); create().syncAll(false); create().syncAll(false);
    expect(links()).toEqual({ app: "user:없음", run: "user:source" });
  });

  it("이미 목록에 쌓인 실행도 다시 켤 때 정리하고, 서브에이전트 창에 완료로 보인다", async () => {
    const { database, create, claudeRuns, codexRun, links, notified } = setup();
    codexRun("run", 12); create().syncAll(false);
    expect(links()).toEqual({ run: "user:없음" });
    claudeRuns("source", `codex exec "${PROMPT}"`, 10, 40); create().syncAll(false);
    const again = create(); again.start(); again.stop();
    // 외부 대화를 목록에 올리는 시작 처리도 묶은 실행은 되돌리지 않는다.
    expect(links()).toEqual({ run: "delegation:source" });
    const source = database.prepare("SELECT id, project_id FROM chats WHERE provider = 'claude'").get() as { id: number; project_id: number };
    expect(listOpenSourceDelegations(database, source.id)).toEqual([]);
    expect(notified).toEqual([]);
    const app = express(); app.use((request, _response, next) => { Object.assign(request, { authUser: { id: 1, role: "admin" } }); next(); });
    app.use(createAgentDelegationRouter(database, {} as never));
    const server = app.listen(0); const { port } = server.address() as { port: number };
    const read = async () => ((await (await fetch(`http://127.0.0.1:${port}/projects/${source.project_id}/agent-delegations`)).json()) as { delegations: Array<Record<string, unknown>> }).delegations
      .map(({ source_chat_id, status, target_busy, target_provider }) => ({ source_chat_id, status, target_busy, target_provider }));
    try {
      expect(await read()).toEqual([{ source_chat_id: source.id, status: "completed", target_busy: 0, target_provider: "codex" }]);
      database.prepare("UPDATE chats SET external_busy = 1 WHERE provider = 'codex'").run();
      expect(await read()).toEqual([{ source_chat_id: source.id, status: "sent", target_busy: 1, target_provider: "codex" }]);
    } finally { server.close(); }
  });
});
